import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TargetShell } from './remote/ssh.js';

export interface RemoteTarget {
  name: string;
  host: string;
  shell?: TargetShell;
}

/** Host 块内写 `# amc-shell: posix`（或 powershell）标记该目标用哪种 shell，缺省 powershell。 */
const SHELL_MARKER = /^#\s*amc-shell\s*[:=]\s*(posix|powershell)\b/i;

function sshConfigPath(): string {
  return path.join(os.homedir(), '.ssh', 'config');
}

function stripComment(value: string): string {
  const index = value.search(/\s#/);
  return (index >= 0 ? value.slice(0, index) : value).trim();
}

const MAX_INCLUDE_DEPTH = 3;

function resolveIncludePath(entry: string): string {
  if (entry === '~' || entry.startsWith('~/') || entry.startsWith('~\\')) {
    return path.join(os.homedir(), entry.slice(1));
  }
  if (path.isAbsolute(entry)) {
    return entry;
  }
  return path.resolve(path.join(os.homedir(), '.ssh'), entry);
}

async function expandInclude(entry: string): Promise<string[]> {
  const resolved = resolveIncludePath(entry);
  if (!/[*?]/.test(resolved)) {
    return [resolved];
  }
  const matches: string[] = [];
  for await (const file of fs.promises.glob(resolved)) {
    matches.push(file);
  }
  return matches;
}

async function parseFile(
  file: string,
  targets: RemoteTarget[],
  seen: Set<string>,
  visited: Set<string>,
  depth: number,
): Promise<void> {
  if (depth > MAX_INCLUDE_DEPTH) {
    return;
  }
  const resolved = path.resolve(file);
  if (visited.has(resolved)) {
    return;
  }
  visited.add(resolved);

  let text: string;
  try {
    text = await fs.promises.readFile(resolved, 'utf8');
  } catch {
    return;
  }

  let current: RemoteTarget[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('#')) {
      const marker = SHELL_MARKER.exec(line);
      if (marker) {
        const shell = marker[1].toLowerCase() as TargetShell;
        for (const target of current) {
          target.shell = shell;
        }
      }
      continue;
    }
    if (line.length === 0) {
      continue;
    }
    const match = /^([^\s=]+)\s*(?:=\s*|\s+)(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1].toLowerCase();
    const value = stripComment(match[2]);
    if (value.length === 0) {
      continue;
    }
    if (key === 'host') {
      current = [];
      for (const alias of value.split(/\s+/)) {
        if (alias.length === 0 || /[*?!]/.test(alias) || seen.has(alias)) {
          continue;
        }
        seen.add(alias);
        const target: RemoteTarget = { name: alias, host: alias };
        targets.push(target);
        current.push(target);
      }
    } else if (key === 'match') {
      current = [];
    } else if (key === 'hostname') {
      for (const target of current) {
        target.host = value;
      }
    } else if (key === 'include') {
      for (const entry of value.split(/\s+/)) {
        if (entry.length === 0) {
          continue;
        }
        for (const included of await expandInclude(entry)) {
          await parseFile(included, targets, seen, visited, depth + 1);
        }
      }
    }
  }
}

export async function listTargets(file: string = sshConfigPath()): Promise<RemoteTarget[]> {
  const targets: RemoteTarget[] = [];
  await parseFile(file, targets, new Set(), new Set(), 0);
  return targets;
}
