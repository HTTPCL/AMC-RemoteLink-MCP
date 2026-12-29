import type { Tool } from '@modelcontextprotocol/sdk/types.js';

/**
 * 一个 daemon 管审批，多个 MCP 服务分工具组：
 * 每个 MCP 进程用 `--profile` 只注册自己那一组工具，但都连同一个 daemon，
 * 所以审批台、历史、设置、浏览器/文件桥状态仍然是一份。
 */

export type ProfileName = 'remote' | 'browser' | 'agent' | 'bridge';

export const PROFILE_NAMES: readonly ProfileName[] = ['remote', 'browser', 'agent', 'bridge'];

export const PROFILE_LABELS: Record<ProfileName, string> = {
  remote: '远程执行',
  browser: '浏览器',
  agent: '子代理',
  bridge: '文件桥',
};

/** 工具名 → profile。新增工具必须能落到某一组，否则测试会失败。 */
export function profileOfTool(name: string): ProfileName {
  if (name === 'ping' || name.startsWith('remote_')) {
    return 'remote';
  }
  if (name.startsWith('browser_')) {
    return 'browser';
  }
  if (name.startsWith('agent_')) {
    return 'agent';
  }
  if (name.startsWith('bridge_')) {
    return 'bridge';
  }
  throw new Error(`工具 ${name} 没有对应的 profile`);
}

export function isProfileName(value: string): value is ProfileName {
  return (PROFILE_NAMES as readonly string[]).includes(value);
}

/**
 * 解析 `--profile remote,browser`（可重复）。不传或传 all 返回 null（=全部工具），
 * 未知取值直接抛错，避免手滑把所有工具都开出来。
 */
export function parseProfileSelection(argv: string[]): ProfileName[] | null {
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== '--profile') {
      continue;
    }
    const raw = argv[index + 1];
    if (raw === undefined || raw.startsWith('--')) {
      throw new Error('--profile 需要一个取值，例如 --profile browser');
    }
    values.push(...raw.split(','));
    index += 1;
  }
  if (values.length === 0) {
    return null;
  }
  const names: ProfileName[] = [];
  for (const value of values) {
    const name = value.trim();
    if (name.length === 0) {
      throw new Error('--profile 的取值不能为空');
    }
    if (name === 'all') {
      return null;
    }
    if (!isProfileName(name)) {
      throw new Error(`未知的 profile「${name}」，可选：${PROFILE_NAMES.join('|')}|all`);
    }
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

export function selectTools(tools: Tool[], profiles: ProfileName[] | null): Tool[] {
  if (profiles === null) {
    return tools;
  }
  return tools.filter((tool) => profiles.includes(profileOfTool(tool.name)));
}
