import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function dataDir(): string {
  const base =
    process.env.LOCALAPPDATA?.trim() ||
    path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.resolve(base, 'AMC-RemoteLink-MCP');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
