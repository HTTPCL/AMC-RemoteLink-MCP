import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogRole = 'mcp' | 'daemon' | 'cli';

export interface Logger {
  readonly role: LogRole;
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  currentFile(): string;
}

export interface LoggerOptions {
  dir: string;
  role: LogRole;
  level?: LogLevel | (() => LogLevel);
  maxFiles?: number | (() => number);
  stderr?: boolean;
  now?: () => Date;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const LEVEL_SET = new Set<string>(['debug', 'info', 'warn', 'error']);
const DEFAULT_MAX_FILES = 20;
const MAX_DATA_CHARS = 4000;
const MAX_STRING_CHARS = 2000;

export function parseLogLevel(value: unknown): LogLevel | null {
  return typeof value === 'string' && LEVEL_SET.has(value) ? (value as LogLevel) : null;
}

export const nullLogger: Logger = {
  role: 'cli',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  currentFile: () => '',
};

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

export function formatLocalTime(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`,
  ].join('');
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function describeData(data: unknown): string {
  const seen = new WeakSet<object>();
  let text: string | undefined;
  try {
    text = JSON.stringify(data, (_key, value: unknown) => {
      if (value instanceof Error) {
        return { name: value.name, message: value.message, stack: value.stack };
      }
      if (typeof value === 'string' && value.length > MAX_STRING_CHARS) {
        return `${value.slice(0, MAX_STRING_CHARS)}…(${value.length})`;
      }
      if (typeof value === 'object' && value !== null) {
        if (seen.has(value)) {
          return '[Circular]';
        }
        seen.add(value);
      }
      return value;
    });
  } catch {
    text = String(data);
  }
  if (text === undefined) {
    text = String(data);
  }
  return text.length > MAX_DATA_CHARS ? `${text.slice(0, MAX_DATA_CHARS)}…` : text;
}

export function createLogger(options: LoggerOptions): Logger {
  const dir = path.join(options.dir, 'logs');
  const clock = options.now ?? (() => new Date());
  let currentDay = '';
  let currentFile = '';

  const resolveLevel = (): LogLevel => {
    const raw = typeof options.level === 'function' ? options.level() : options.level;
    return parseLogLevel(raw) ?? 'info';
  };

  const resolveMaxFiles = (): number => {
    const raw = typeof options.maxFiles === 'function' ? options.maxFiles() : options.maxFiles;
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_FILES;
  };

  const prune = (): void => {
    try {
      const keep = Math.max(0, resolveMaxFiles() - 1);
      const names = fs
        .readdirSync(dir)
        .filter((name) => name.startsWith(`${options.role}-`) && name.endsWith('.log'));
      if (names.length <= keep) {
        return;
      }
      names.sort();
      for (const name of names.slice(0, names.length - keep)) {
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch {}
      }
    } catch {}
  };

  const fileFor = (date: Date): string => path.join(dir, `${options.role}-${dayKey(date)}.log`);

  const write = (level: LogLevel, message: string, data?: unknown): void => {
    try {
      if (ORDER[level] < ORDER[resolveLevel()]) {
        return;
      }
      const date = clock();
      const day = dayKey(date);
      if (day !== currentDay) {
        currentDay = day;
        currentFile = fileFor(date);
        fs.mkdirSync(dir, { recursive: true });
        prune();
      }
      const suffix = data === undefined ? '' : ` ${describeData(data)}`;
      fs.appendFileSync(
        currentFile,
        `${formatLocalTime(date)} ${level.toUpperCase().padEnd(5)} [${process.pid}] ${message}${suffix}\n`,
        'utf8',
      );
      if (options.stderr === true && ORDER[level] >= ORDER.warn) {
        process.stderr.write(`amc-remotelink: ${message}${suffix}\n`);
      }
    } catch {}
  };

  return {
    role: options.role,
    debug: (message, data) => write('debug', message, data),
    info: (message, data) => write('info', message, data),
    warn: (message, data) => write('warn', message, data),
    error: (message, data) => write('error', message, data),
    currentFile: () => currentFile || fileFor(clock()),
  };
}

export interface LogFileInfo {
  path: string;
  mtimeMs: number;
}

export function listLogFiles(dir: string, role?: LogRole): LogFileInfo[] {
  const logsDir = path.join(dir, 'logs');
  let names: string[];
  try {
    names = fs.readdirSync(logsDir);
  } catch {
    return [];
  }
  const files: LogFileInfo[] = [];
  for (const name of names) {
    if (!name.endsWith('.log')) {
      continue;
    }
    if (role && !name.startsWith(`${role}-`)) {
      continue;
    }
    const full = path.join(logsDir, name);
    try {
      files.push({ path: full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {}
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function tailLines(file: string, lines: number): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const all = text.split(/\r?\n/);
  if (all.length > 0 && all[all.length - 1] === '') {
    all.pop();
  }
  const count = Math.max(1, Math.trunc(lines));
  return all.slice(-count);
}
