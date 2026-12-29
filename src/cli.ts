#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from './config/paths.js';
import { openWorkbench, printTicket } from './mcp/client.js';
import { listLogFiles, tailLines, type LogRole } from './log/logger.js';
import {
  disableRelayConfig,
  GatewayClient,
  maskCredential,
  readRelayConfig,
  writeRelayConfig,
} from './relay/connector.js';

const USAGE = `用法: amc-remotelink <open|ticket|logs|relay>

命令:
  open    拉起 daemon 并在浏览器中打开审批台
  ticket  拉起 daemon 并输出一枚一次性访问 ticket
  logs    查看日志（默认最新一份，-f 实时跟踪）
  relay   手机中继：配置网关、生成配对码、管理已配对手机

logs 选项:
  --role <mcp|daemon|cli|all>  只看某个角色的日志（默认 all）
  --lines <N>                 显示末尾 N 行（默认 100）
  --list                      列出日志文件
  -f, --follow                持续跟踪文件尾部输出

relay 子命令:
  config --url <网关地址> --credential <设备凭据>  保存中继配置（重启 daemon 后生效）
  disable                                         停用中继（重启 daemon 后生效）
  pair                                            生成一次性手机配对码（默认 5 分钟有效）
  phones                                          列出已配对手机
  revoke <手机ID>                                 吊销已配对手机
  status                                          查看中继配置、daemon 与网关状态
`;

const ROLES = new Set<string>(['mcp', 'daemon', 'cli', 'all']);

interface LogsOptions {
  role: LogRole | 'all';
  lines: number;
  list: boolean;
  follow: boolean;
}

function parseLogsOptions(argv: string[]): LogsOptions {
  const opts: LogsOptions = { role: 'all', lines: 100, list: false, follow: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--role') {
      const role = argv[i + 1] ?? '';
      if (!ROLES.has(role)) {
        throw new Error(`--role 只接受 mcp|daemon|cli|all，收到「${role}」`);
      }
      opts.role = role as LogRole | 'all';
      i += 1;
    } else if (arg === '--lines') {
      const lines = Number(argv[i + 1]);
      if (!Number.isInteger(lines) || lines < 1) {
        throw new Error(`--lines 只接受正整数，收到「${argv[i + 1] ?? ''}」`);
      }
      opts.lines = lines;
      i += 1;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '-f' || arg === '--follow') {
      opts.follow = true;
    } else {
      throw new Error(`未知的 logs 选项「${arg}」`);
    }
  }
  return opts;
}

function printLogList(role: LogRole | 'all'): void {
  const files = listLogFiles(dataDir(), role === 'all' ? undefined : role);
  if (files.length === 0) {
    process.stdout.write('暂无日志文件\n');
    return;
  }
  for (const file of files) {
    process.stdout.write(`${new Date(file.mtimeMs).toLocaleString()}\t${file.path}\n`);
  }
}

async function runLogs(argv: string[]): Promise<number> {
  let opts: LogsOptions;
  try {
    opts = parseLogsOptions(argv);
  } catch (error) {
    process.stderr.write(`amc-remotelink: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  if (opts.list) {
    printLogList(opts.role);
    return 0;
  }
  const [latest] = listLogFiles(dataDir(), opts.role === 'all' ? undefined : opts.role);
  if (!latest) {
    process.stderr.write('暂无日志文件；先启动过 daemon 或 MCP 再查看\n');
    return 1;
  }
  for (const line of tailLines(latest.path, opts.lines)) {
    process.stdout.write(`${line}\n`);
  }
  if (!opts.follow) {
    return 0;
  }
  process.stderr.write(`amc-remotelink: 跟踪 ${latest.path}（Ctrl+C 退出）\n`);
  let offset = 0;
  try {
    offset = fs.statSync(latest.path).size;
  } catch (error) {
    process.stderr.write(`amc-remotelink: 无法跟踪日志：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  fs.watchFile(latest.path, { interval: 500 }, () => {
    try {
      const size = fs.statSync(latest.path).size;
      if (size < offset) {
        offset = 0;
      }
      if (size === offset) {
        return;
      }
      const fd = fs.openSync(latest.path, 'r');
      try {
        const buffer = Buffer.alloc(size - offset);
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        process.stdout.write(buffer.toString('utf8'));
        offset = size;
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  });
  return await new Promise<number>(() => {});
}

function formatRelayTime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return '—';
  }
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function readDaemonLockInfo(dir: string): { pid: number; port: number; alive: boolean } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'daemon.lock'), 'utf8')) as {
      pid?: unknown;
      port?: unknown;
    };
    if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number') {
      return null;
    }
    let alive = false;
    try {
      process.kill(parsed.pid, 0);
      alive = true;
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'EPERM';
    }
    return { pid: parsed.pid, port: parsed.port, alive };
  } catch {
    return null;
  }
}

async function runRelay(argv: string[]): Promise<number> {
  const dir = dataDir();
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stderr.write(USAGE);
    return sub ? 0 : 1;
  }
  const requireConfig = () => {
    const config = readRelayConfig(dir);
    if (!config) {
      process.stderr.write(
        'amc-remotelink: 尚未配置手机中继，请先执行 amc-remotelink relay config --url <地址> --credential <凭据>\n',
      );
      return null;
    }
    if (config.enabled === false) {
      process.stderr.write('amc-remotelink: 手机中继已停用，请先执行 amc-remotelink relay config 重新启用\n');
      return null;
    }
    return config;
  };

  if (sub === 'config') {
    let url = '';
    let credential = '';
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--url') {
        url = rest[i + 1] ?? '';
        i += 1;
      } else if (arg === '--credential') {
        credential = rest[i + 1] ?? '';
        i += 1;
      } else {
        throw new Error(`未知的 relay config 参数「${arg}」`);
      }
    }
    if (!url || !credential) {
      throw new Error('用法：amc-remotelink relay config --url <网关地址> --credential <设备凭据>');
    }
    const saved = writeRelayConfig(dir, { url, credential, enabled: true });
    process.stdout.write(`已保存中继配置：${saved.url}（设备 ${maskCredential(saved.credential)}）\n`);
    process.stdout.write('配置变更需重启 daemon 后生效。\n');
    return 0;
  }
  if (sub === 'disable') {
    const ok = disableRelayConfig(dir);
    process.stdout.write(ok ? '已停用手机中继（重启 daemon 后生效）\n' : '尚未配置手机中继\n');
    return 0;
  }
  if (sub === 'status') {
    const config = readRelayConfig(dir);
    if (!config) {
      process.stdout.write('尚未配置手机中继\n');
      return 1;
    }
    const lock = readDaemonLockInfo(dir);
    process.stdout.write(`网关：${config.url}\n`);
    process.stdout.write(`设备：${maskCredential(config.credential)}\n`);
    process.stdout.write(`状态：${config.enabled === false ? '已停用' : '已启用'}\n`);
    if (lock) {
      process.stdout.write(
        `daemon：${lock.alive ? `运行中（pid ${lock.pid}，端口 ${lock.port}）` : '未运行（残留锁文件）'}\n`,
      );
    } else {
      process.stdout.write('daemon：未运行\n');
    }
    if (config.enabled === false) {
      return 0;
    }
    const client = new GatewayClient(config);
    try {
      const result = await client.heartbeat();
      process.stdout.write(
        `网关连通：正常（网关时间 ${formatRelayTime(result.time)}，排队请求 ${result.queued}）\n`,
      );
      return 0;
    } catch (error) {
      process.stderr.write(
        `amc-remotelink: 网关连接失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }
  if (sub === 'pair') {
    const config = requireConfig();
    if (!config) {
      return 1;
    }
    const client = new GatewayClient(config);
    try {
      const result = await client.createPairCode();
      process.stdout.write(`中继网关：${result.url}\n`);
      process.stdout.write(`配对码：${result.code}\n`);
      process.stdout.write(`有效期至：${formatRelayTime(result.expiresAt)}（仅可使用一次）\n\n`);
      process.stdout.write('在手机 App 中填入网关地址和配对码完成配对。\n');
      return 0;
    } catch (error) {
      process.stderr.write(
        `amc-remotelink: 生成配对码失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }
  if (sub === 'phones') {
    const config = requireConfig();
    if (!config) {
      return 1;
    }
    const client = new GatewayClient(config);
    try {
      const phones = await client.listPhones();
      if (phones.length === 0) {
        process.stdout.write('暂无已配对手机\n');
        return 0;
      }
      for (const phone of phones) {
        const revoked = phone.revokedAt ? '已吊销' : '有效';
        process.stdout.write(
          `${String(phone.id)}\t${String(phone.name)}\t${revoked}\t配对 ${formatRelayTime(phone.createdAt)}\t最近 ${formatRelayTime(phone.lastSeenAt)}\n`,
        );
      }
      return 0;
    } catch (error) {
      process.stderr.write(
        `amc-remotelink: 查询已配对手机失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }
  if (sub === 'revoke') {
    const phoneId = rest[0] ?? '';
    if (!phoneId) {
      throw new Error('用法：amc-remotelink relay revoke <手机ID>');
    }
    const config = requireConfig();
    if (!config) {
      return 1;
    }
    const client = new GatewayClient(config);
    try {
      await client.revokePhone(phoneId);
      process.stdout.write(`已吊销手机 ${phoneId}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(
        `amc-remotelink: 吊销手机失败：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    }
  }
  process.stderr.write(`未知的 relay 子命令：${sub}\n${USAGE}`);
  return 1;
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') {
    process.stderr.write(USAGE);
    return command ? 0 : 1;
  }
  if (command === 'open') {
    return await openWorkbench(dataDir());
  }
  if (command === 'ticket') {
    return await printTicket(dataDir());
  }
  if (command === 'logs') {
    return await runLogs(rest);
  }
  if (command === 'relay') {
    return await runRelay(rest);
  }
  process.stderr.write(`未知命令：${command}\n${USAGE}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`amc-remotelink: ${message}\n`);
      process.exit(1);
    });
}
