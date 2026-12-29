import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { dataDir } from './config/paths.js';
import { startDaemonInstance } from './daemon/lifecycle.js';
import { createResilientClient, resolveAgent } from './mcp/client.js';
import { buildMcpServer } from './mcp/server.js';
import { PROFILE_NAMES, parseProfileSelection } from './mcp/profiles.js';
import { SettingsStore } from './settings/store.js';
import { createLogger, type Logger } from './log/logger.js';

const USAGE = `用法: amc-remotelink [--help] [--daemon] [--profile <列表>]

选项:
  --help             显示本帮助并退出
  --daemon           以守护进程方式启动
  --profile <列表>   只启用指定工具组（逗号分隔，可重复）：${PROFILE_NAMES.join('|')}|all
                     不传 = all。多个 profile 可共用一个 daemon 的审批台。
`;

let lastLogger: Logger | null = null;

function readPortOverride(name: string): number | null {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 65534 ? value : null;
}

export async function main(argv: string[]): Promise<number> {
  if (argv.includes('--help')) {
    process.stderr.write(USAGE);
    return 0;
  }

  const dir = dataDir();
  const settings = new SettingsStore(dir);
  await settings.load();
  const isDaemon = argv.includes('--daemon');
  // daemon 不吃 --profile：一个 daemon 服务所有 profile。
  const profiles = isDaemon ? null : parseProfileSelection(argv);
  const log = createLogger({
    dir,
    role: isDaemon ? 'daemon' : 'mcp',
    level: () => settings.get().log.level,
    maxFiles: () => settings.get().log.maxFiles,
    stderr: true,
  });
  lastLogger = log;
  const agent = isDaemon ? undefined : resolveAgent();
  log.info(isDaemon ? 'daemon 启动' : 'MCP 启动', {
    pid: process.pid,
    node: process.version,
    agent: agent ?? null,
    profile: profiles === null ? 'all' : profiles.join(','),
    file: log.currentFile(),
  });

  if (isDaemon) {
    const port = readPortOverride('AMC_REMOTELINK_PORT') ?? settings.get().service.port;
    const ipcPort = readPortOverride('AMC_REMOTELINK_IPC_PORT') ?? port + 1;
    const instance = await startDaemonInstance({ dir, port, ipcPort, log });
    process.stderr.write(
      `AMC RemoteLink MCP 审批台：http://127.0.0.1:${instance.port}/?ticket=${instance.ticket}\n`,
    );
    log.info('daemon 就绪', { port: instance.port, ipcPort: instance.ipcPort });
    const shutdown = (): void => {
      log.info('daemon 收到退出信号');
      void instance.close?.().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return await new Promise<never>(() => {});
  }

  const client = createResilientClient({ dir, settings, log });
  await client.ensure();
  const server = buildMcpServer({ client, settings, log, agent }, { profiles });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info('MCP 已就绪', {
    agent: agent ?? 'unknown',
    profile: profiles === null ? 'all' : profiles.join(','),
  });
  const exitOnClose = (): void => {
    log.info('MCP 通道关闭，退出');
    client.close();
    process.exit(0);
  };
  process.stdin.once('end', exitOnClose);
  process.stdin.once('close', exitOnClose);
  return await new Promise<never>(() => {});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on('uncaughtException', (error: unknown) => {
    lastLogger?.error('未捕获异常', error);
    process.exit(1);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    lastLogger?.error('未处理的 Promise 拒绝', reason);
  });
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      lastLogger?.error('启动失败', error);
      process.stderr.write(`amc-remotelink: ${message}\n`);
      process.exit(1);
    });
}
