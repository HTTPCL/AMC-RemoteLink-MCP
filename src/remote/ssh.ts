export type TargetShell = 'powershell' | 'posix';

export const PS_PREAMBLE =
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; ';

export interface SshOptions {
  target: string;
  command: string;
  shell?: TargetShell;
}

export function buildSshArgs(options: SshOptions): string[] {
  const command =
    options.shell === 'posix' ? options.command : `${PS_PREAMBLE}${options.command}`;
  return ['-o', 'BatchMode=yes', '--', options.target, command];
}

export function posixQuote(value: string): string {
  if (value.includes('\u0000')) {
    throw new Error('参数不得包含 NUL 字符');
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
