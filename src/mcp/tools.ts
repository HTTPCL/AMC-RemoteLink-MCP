import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { IpcClient } from '../daemon/ipc.js';
import type { ApprovalRequest, DecisionResult } from '../daemon/queue.js';
import type { ApprovalLine } from '../model/approval.js';
import {
  buildBatchLines,
  buildFileLines,
  readFileRemote,
  transfer,
  writeFileRemote,
  type ScpRunner,
  type StdinRunner,
} from '../remote/files.js';
import { runRemote, truncateOutput, fitForIpc, type Runner } from '../remote/exec.js';
import { posixQuote, type TargetShell } from '../remote/ssh.js';
import {
  browserApprovalInfo,
  browserTargetLabel,
  isBrowserTool,
  isReadOnlyTool,
  normalizeBrowserAction,
} from '../browser/contract.js';
import type { BrowserAction, BrowserCallResult } from '../browser/contract.js';
import type { BridgeAction } from '../daemon/bridge_gate.js';
import { resolveAgent } from './client.js';
import type { SettingsStore } from '../settings/store.js';
import { listTargets, type RemoteTarget } from '../targets.js';
import {
  listJobs,
  listModels,
  listRemoteModels,
  readJob,
  runAgent,
  runRemoteAgent,
  saveJob,
  type AgentJobRecord,
} from '../agent/opencode.js';
import { dataDir } from '../config/paths.js';
import { nullLogger, type Logger } from '../log/logger.js';

export { fitForIpc } from '../remote/exec.js';

export interface ToolDeps {
  client: IpcClient;
  settings: SettingsStore;
  run?: Runner;
  scpRun?: ScpRunner;
  stdinRun?: StdinRunner;
  agent?: string;
  now?: () => number;
  newId?: () => string;
  log?: Logger;
}

export interface BatchStepResult {
  index: number;
  status: 'succeeded' | 'failed' | 'skipped';
  exitCode: number | null;
}

export interface ToolOutcome {
  status: DecisionResult['status'];
  reason?: string | null;
  exitCode?: number;
  stdout?: string;
  truncated?: boolean;
  steps?: BatchStepResult[];
  error?: string | null;
}

type Args = Record<string, unknown>;

const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const REPORT_OUTPUT_LIMIT = 700 * 1024;
const REPORT_ERROR_LIMIT = 100 * 1024;

function assertSafePath(value: string, label: string): void {
  if (/[\r\n\u0000]/.test(value)) {
    throw new Error(`${label}不得包含换行或 NUL`);
  }
}

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`缺少参数 ${key}`);
  }
  return value;
}

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`参数 ${key} 必须是字符串`);
  }
  return value;
}

function optionalBoolean(args: Args, key: string): boolean {
  const value = args[key];
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw new Error(`参数 ${key} 必须是布尔值`);
  }
  return value;
}

function optionalPositiveNumber(args: Args, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`参数 ${key} 必须是正数`);
  }
  return value;
}

function optionalTimeout(args: Args): number | undefined {
  const value = optionalPositiveNumber(args, 'timeout_ms');
  if (value !== undefined && value > MAX_TIMEOUT_MS) {
    throw new Error(`参数 timeout_ms 不得超过 ${MAX_TIMEOUT_MS}`);
  }
  return value;
}

function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function wrapCwd(command: string, cwd: string | undefined, shell: TargetShell): string {
  if (!cwd) {
    return command;
  }
  if (/[\r\n\u0000]/.test(cwd)) {
    throw new Error('工作目录不得包含换行或 NUL');
  }
  if (shell === 'posix') {
    return `cd -- ${posixQuote(cwd)} && ${command}`;
  }
  return `Set-Location -LiteralPath ${psQuote(cwd)}; ${command}`;
}

function targetOf(name: string, shell: TargetShell = 'powershell'): RemoteTarget {
  return { name, host: '', shell };
}

/**
 * 目标用哪种 shell：显式参数 > ~/.ssh/config 的 `# amc-shell` 标记 > PowerShell。
 * 不传 shell 又没标记时保持旧行为，避免影响已有的 Windows 目标。
 */
async function resolveTarget(name: string, override?: string): Promise<RemoteTarget> {
  if (override !== undefined && override !== 'posix' && override !== 'powershell') {
    throw new Error('参数 shell 只能是 posix 或 powershell');
  }
  const targets = await listTargets();
  const found = targets.find((target) => target.name === name);
  const shell = (override as TargetShell | undefined) ?? found?.shell ?? 'powershell';
  return { name, host: found?.host ?? '', shell };
}

function shellLines(shell: TargetShell): ApprovalLine[] {
  return shell === 'posix'
    ? [{ label: '目标 shell', text: 'POSIX（bash/sh）' }]
    : [];
}

function titleFor(name: string, value: string): string {
  const suffix = value.length > 60 ? `${value.slice(0, 60)}…` : value;
  return `${name}：${suffix}`;
}

function execLines(
  command: string,
  expected: string,
  cwd: string | undefined,
  elevated: boolean,
  shell: TargetShell,
): ApprovalLine[] {
  const lines: ApprovalLine[] = [
    { label: '命令', text: command },
    { label: '预期结果', text: expected },
  ];
  if (shell === 'posix') {
    lines.push({ label: '目标 shell', text: 'POSIX（bash/sh）' });
  }
  if (cwd !== undefined) {
    lines.push({ label: '工作目录', text: cwd });
  }
  if (elevated) {
    lines.push({ label: '提权', text: '是（管理员）' });
  }
  return lines;
}

async function decide(
  deps: ToolDeps,
  req: Omit<ApprovalRequest, 'clientId' | 'agent'>,
): Promise<{ clientId: string; decision: DecisionResult }> {
  assertSafePath(req.target, '目标');
  const clientId = deps.newId?.() ?? randomUUID();
  const agent = deps.agent ?? resolveAgent();
  const decision = await deps.client.submit({
    ...req,
    clientId,
    agent,
    context: {
      location: '本机',
      host: os.hostname(),
      agent,
      ...req.context,
    },
  });
  return { clientId, decision };
}

function approved(decision: DecisionResult): boolean {
  return (
    decision.status === 'approved' ||
    decision.status === 'ai_approved' ||
    decision.status === 'timeout_auto_allow'
  );
}

async function report(
  deps: ToolDeps,
  clientId: string,
  status: 'running' | 'succeeded' | 'failed',
  execution: {
    startedAt: number;
    finishedAt: number | null;
    exitCode: number | null;
    output: string | null;
    outputTruncated: boolean;
    error: string | null;
  },
): Promise<void> {
  await deps.client.reportExecution(clientId, {
    executionStatus: status,
    execution,
  });
}

interface ExecutionOutcome {
  exitCode: number;
  stdout: string;
  truncated: boolean;
  error: string | null;
  steps?: BatchStepResult[];
}

async function executeWithGate(
  deps: ToolDeps,
  request: Omit<ApprovalRequest, 'clientId' | 'agent'>,
  execute: () => Promise<ExecutionOutcome>,
): Promise<ToolOutcome> {
  const log = deps.log ?? nullLogger;
  const requestedAt = (deps.now ?? Date.now)();
  const { clientId, decision } = await decide(deps, request);
  log.info('审批已提交', {
    id: clientId,
    kind: request.kind,
    target: request.target,
    agent: deps.agent ?? 'unknown',
    title: request.title,
    waitedMs: (deps.now ?? Date.now)() - requestedAt,
  });
  if (!approved(decision)) {
    log.warn('审批未通过，未执行', {
      id: clientId,
      status: decision.status,
      reason: decision.status === 'denied' ? decision.reason : null,
    });
    const outcome: ToolOutcome = { status: decision.status };
    if (decision.status === 'denied') {
      outcome.reason = decision.reason;
    }
    return outcome;
  }

  const startedAt = (deps.now ?? Date.now)();
  await report(deps, clientId, 'running', {
    startedAt,
    finishedAt: null,
    exitCode: null,
    output: null,
    outputTruncated: false,
    error: null,
  });
  log.info('执行开始', { id: clientId, kind: request.kind, target: request.target });

  let result: ExecutionOutcome;
  try {
    result = await execute();
  } catch (error) {
    result = {
      exitCode: -1,
      stdout: '',
      truncated: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const outputFit = fitForIpc(
    result.stdout,
    Math.min(outputLimit(deps), REPORT_OUTPUT_LIMIT),
  );
  const errorFit =
    result.error === null
      ? { text: null, truncated: false }
      : fitForIpc(result.error, REPORT_ERROR_LIMIT);
  const outputTruncated = result.truncated || outputFit.truncated;
  try {
    await report(deps, clientId, result.exitCode === 0 ? 'succeeded' : 'failed', {
      startedAt,
      finishedAt: (deps.now ?? Date.now)(),
      exitCode: result.exitCode,
      output: outputFit.text,
      outputTruncated,
      error: errorFit.text,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`amc-remotelink: 执行结果回写失败：${message}\n`);
    log.error('执行结果回写失败', { id: clientId, error });
  }

  const finishedAt = (deps.now ?? Date.now)();
  const summary = {
    id: clientId,
    kind: request.kind,
    exitCode: result.exitCode,
    durationMs: finishedAt - startedAt,
    outputBytes: Buffer.byteLength(result.stdout, 'utf8'),
    truncated: outputTruncated,
    error: result.error === null ? null : result.error.slice(0, 300),
  };
  if (result.exitCode === 0 && result.error === null) {
    log.info('执行完成', summary);
  } else {
    log.warn('执行失败', summary);
  }

  const outcome: ToolOutcome = {
    status: decision.status,
    exitCode: result.exitCode,
    stdout: result.stdout,
    truncated: result.truncated,
    error: result.error,
  };
  if (result.steps !== undefined) {
    outcome.steps = result.steps;
  }
  return outcome;
}

function commandTimeoutMs(deps: ToolDeps, override?: number): number {
  if (override !== undefined) {
    return override;
  }
  return deps.settings.get().exec.commandTimeoutSeconds * 1000;
}

function outputLimit(deps: ToolDeps): number {
  return deps.settings.get().exec.outputLimitBytes;
}

async function remoteExec(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  const command = requireString(args, 'command');
  const expected = requireString(args, 'expected_result');
  const cwd = optionalString(args, 'cwd');
  const elevated = optionalBoolean(args, 'elevated');
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  const shell = (await resolveTarget(target, optionalString(args, 'shell'))).shell ?? 'powershell';

  if (cwd !== undefined) {
    assertSafePath(cwd, '工作目录');
  }
  if (elevated && shell === 'posix') {
    throw new Error('POSIX 目标不支持 elevated（提权只适用于 Windows）');
  }

  return executeWithGate(
    deps,
    {
      kind: 'exec',
      target,
      elevated,
      title: titleFor(target, command),
      lines: execLines(command, expected, cwd, elevated, shell),
    },
    async () => {
      const result = await runRemote({
        target,
        command: wrapCwd(command, cwd, shell),
        timeoutMs,
        elevated,
        run: deps.run,
        outputLimit: outputLimit(deps),
        shell,
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        truncated: result.truncated,
        error: result.error,
      };
    },
  );
}

async function remoteExecBatch(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  if (!Array.isArray(args.steps)) {
    throw new Error('缺少参数 steps');
  }
  if (args.steps.length === 0) {
    throw new Error('参数 steps 不得为空');
  }
  const steps = args.steps.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null) {
      throw new Error(`steps[${index}] 必须是对象`);
    }
    const step = raw as Args;
    return {
      command: requireString(step, 'command'),
      expect: requireString(step, 'expected_result'),
    };
  });
  const cwd = optionalString(args, 'cwd');
  const elevated = optionalBoolean(args, 'elevated');
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  const shell = (await resolveTarget(target, optionalString(args, 'shell'))).shell ?? 'powershell';
  const continueOnFailure = deps.settings.get().exec.batchContinueOnFailure;

  if (cwd !== undefined) {
    assertSafePath(cwd, '工作目录');
  }
  if (elevated && shell === 'posix') {
    throw new Error('POSIX 目标不支持 elevated（提权只适用于 Windows）');
  }
  const lines = buildBatchLines(steps);
  if (shell === 'posix') {
    lines.unshift({ label: '目标 shell', text: 'POSIX（bash/sh）' });
  }
  if (cwd !== undefined) {
    lines.push({ label: '工作目录', text: cwd });
  }
  if (elevated) {
    lines.push({ label: '提权', text: '是（管理员）' });
  }

  return executeWithGate(
    deps,
    {
      kind: 'exec_batch',
      target,
      elevated,
      title: titleFor(target, `${steps.length} 条命令`),
      lines,
    },
    async () => {
      const results: BatchStepResult[] = [];
      const outputs: string[] = [];
      let firstFailureExit: number | null = null;
      let firstFailureError: string | null = null;
      let truncated = false;
      const clock = deps.now ?? Date.now;
      const deadline = clock() + timeoutMs;

      for (let index = 0; index < steps.length; index += 1) {
        if (firstFailureExit !== null && !continueOnFailure) {
          results.push({ index, status: 'skipped', exitCode: null });
          continue;
        }
        const remaining = deadline - clock();
        if (remaining <= 0) {
          results.push({ index, status: 'failed', exitCode: -1 });
          if (firstFailureExit === null) {
            firstFailureExit = -1;
            firstFailureError = '整批执行超时';
          }
          continue;
        }
        const result = await runRemote({
          target,
          command: wrapCwd(steps[index].command, cwd, shell),
          timeoutMs: remaining,
          elevated,
          run: deps.run,
          outputLimit: outputLimit(deps),
          shell,
        });
        const status = result.exitCode === 0 ? 'succeeded' : 'failed';
        results.push({ index, status, exitCode: result.exitCode });
        outputs.push(
          `步骤 ${index + 1}（${status}）：\n${result.stdout}${
            result.stderr ? `\n${result.stderr}` : ''
          }`,
        );
        truncated = truncated || result.truncated;
        if (result.exitCode !== 0 && firstFailureExit === null) {
          firstFailureExit = result.exitCode;
          firstFailureError = result.error;
        }
      }

      const combined = truncateOutput(outputs.join('\n'), outputLimit(deps));
      return {
        exitCode: firstFailureExit ?? 0,
        stdout: combined.text,
        truncated: truncated || combined.truncated,
        error: firstFailureError,
        steps: results,
      };
    },
  );
}

async function remoteUpload(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  const localPath = requireString(args, 'local_path');
  const remotePath = requireString(args, 'remote_path');
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  assertSafePath(localPath, '本地路径');
  assertSafePath(remotePath, '远端路径');

  let sizeBytes: number | undefined;
  try {
    sizeBytes = fs.statSync(localPath).size;
  } catch {
    sizeBytes = undefined;
  }

  return executeWithGate(
    deps,
    {
      kind: 'upload',
      target,
      elevated: false,
      title: titleFor(target, `上传 ${remotePath}`),
      lines: buildFileLines({ kind: 'upload', src: localPath, dst: remotePath, sizeBytes }),
    },
    async () => {
      const result = await transfer(targetOf(target), localPath, remotePath, 'up', {
        timeoutMs,
        run: deps.scpRun,
      });
      return {
        exitCode: result.code,
        stdout: result.stdout,
        truncated: false,
        error: result.code === 0 ? null : result.stderr.trim() || `退出码 ${result.code}`,
      };
    },
  );
}

async function remoteDownload(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  const remotePath = requireString(args, 'remote_path');
  const localPath = requireString(args, 'local_path');
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  assertSafePath(remotePath, '远端路径');
  assertSafePath(localPath, '本地路径');

  return executeWithGate(
    deps,
    {
      kind: 'download',
      target,
      elevated: false,
      title: titleFor(target, `下载 ${remotePath}`),
      lines: buildFileLines({
        kind: 'download',
        src: remotePath,
        dst: localPath,
        overwrite: fs.existsSync(localPath),
      }),
    },
    async () => {
      const result = await transfer(targetOf(target), localPath, remotePath, 'down', {
        timeoutMs,
        run: deps.scpRun,
      });
      return {
        exitCode: result.code,
        stdout: result.stdout,
        truncated: false,
        error: result.code === 0 ? null : result.stderr.trim() || `退出码 ${result.code}`,
      };
    },
  );
}

async function remoteRead(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  const remotePath = requireString(args, 'remote_path');
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  assertSafePath(remotePath, '远端路径');
  const shell = (await resolveTarget(target, optionalString(args, 'shell'))).shell ?? 'powershell';

  return executeWithGate(
    deps,
    {
      kind: 'read',
      target,
      elevated: false,
      title: titleFor(target, `读取 ${remotePath}`),
      lines: [...shellLines(shell), ...buildFileLines({ kind: 'read', dst: remotePath })],
    },
    async () => {
      const text = await readFileRemote(targetOf(target, shell), remotePath, {
        timeoutMs,
        run: deps.run,
        shell,
      });
      return { exitCode: 0, stdout: text, truncated: false, error: null };
    },
  );
}

async function remoteWrite(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const target = requireString(args, 'target');
  const remotePath = requireString(args, 'remote_path');
  const content = args.content;
  if (typeof content !== 'string') {
    throw new Error('缺少参数 content');
  }
  const timeoutMs = commandTimeoutMs(deps, optionalTimeout(args));
  assertSafePath(remotePath, '远端路径');
  const shell = (await resolveTarget(target, optionalString(args, 'shell'))).shell ?? 'powershell';

  return executeWithGate(
    deps,
    {
      kind: 'write',
      target,
      elevated: false,
      title: titleFor(target, `写入 ${remotePath}`),
      lines: [
        ...shellLines(shell),
        ...buildFileLines({
          kind: 'write',
          dst: remotePath,
          sizeBytes: Buffer.byteLength(content, 'utf8'),
          preview: content,
        }),
      ],
    },
    async () => {
      await writeFileRemote(targetOf(target, shell), remotePath, content, {
        timeoutMs,
        run: deps.stdinRun,
        shell,
      });
      return { exitCode: 0, stdout: '', truncated: false, error: null };
    },
  );
}

function browserOutcome(result: BrowserCallResult): ToolOutcome {
  const outcome: ToolOutcome = { status: result.status };
  if (result.reason !== undefined) {
    outcome.reason = result.reason;
  }
  if (result.exitCode !== undefined) {
    outcome.exitCode = result.exitCode;
  }
  if (result.stdout !== undefined) {
    outcome.stdout = result.stdout;
  }
  if (result.truncated !== undefined) {
    outcome.truncated = result.truncated;
  }
  if (result.error !== undefined) {
    outcome.error = result.error;
  }
  return outcome;
}

async function browserTool(deps: ToolDeps, name: string, args: Args): Promise<ToolOutcome> {
  const action: BrowserAction = normalizeBrowserAction(name, args);
  const readOnly = isReadOnlyTool(name);
  const expected = readOnly
    ? optionalString(args, 'expected_result')
    : requireString(args, 'expected_result');
  const info = browserApprovalInfo(action);
  const lines: ApprovalLine[] = [...info.lines];
  lines.push({ label: '预期结果', text: expected ?? '（只读操作，无需预期）' });

  const clientId = deps.newId?.() ?? randomUUID();
  const req: ApprovalRequest = {
    clientId,
    kind: 'browser',
    agent: deps.agent ?? resolveAgent(),
    context: { location: '本机', host: os.hostname(), agent: deps.agent ?? resolveAgent() },
    target: browserTargetLabel(),
    title: info.title,
    lines,
    elevated: false,
  };
  return browserOutcome(await deps.client.browserCall(req, action));
}

function bridgeLines(action: BridgeAction, expected: string | undefined): ApprovalLine[] {
  if (action.type === 'status') {
    return [{ label: '预期结果', text: expected ?? '（只读操作，无需预期）' }];
  }
  if (action.type === 'start') {
    return [
      { label: '动作', text: '开放本机目录并建立反向隧道' },
      { label: '根目录', text: action.root },
      { label: '远端目标', text: action.target },
      { label: '隧道', text: `127.0.0.1:8765 → ${action.target}:127.0.0.1:8765` },
      { label: '风险', text: '该目标上的进程（含 opencode）可读写根目录下所有文件' },
      { label: '预期结果', text: expected ?? '' },
    ];
  }
  return [
    { label: '动作', text: '停止文件桥并断开反向隧道' },
    { label: '预期结果', text: expected ?? '' },
  ];
}

async function bridgeTool(deps: ToolDeps, name: string, args: Args): Promise<ToolOutcome> {
  let action: BridgeAction;
  if (name === 'bridge_status') {
    action = { type: 'status' };
  } else if (name === 'bridge_start') {
    const root = requireString(args, 'root');
    const target = requireString(args, 'target');
    assertSafePath(root, '根目录');
    assertSafePath(target, '目标');
    action = { type: 'start', root, target };
  } else {
    action = { type: 'stop' };
  }
  const readOnly = action.type === 'status';
  const expected = readOnly
    ? optionalString(args, 'expected_result')
    : requireString(args, 'expected_result');
  const title =
    action.type === 'start'
      ? titleFor('文件桥', `${action.target} ← ${action.root}`)
      : action.type === 'stop'
        ? '文件桥：停止'
        : '文件桥：状态';

  const clientId = deps.newId?.() ?? randomUUID();
  const req: ApprovalRequest = {
    clientId,
    kind: 'bridge',
    agent: deps.agent ?? resolveAgent(),
    context: { location: '本机', host: os.hostname(), agent: deps.agent ?? resolveAgent() },
    target: action.type === 'start' ? action.target : '本机文件桥',
    title,
    lines: bridgeLines(action, expected),
    elevated: false,
  };
  return browserOutcome(await deps.client.bridgeCall(req, action));
}

const AGENT_MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const AGENT_MIN_TIMEOUT_MS = 10_000;

function resolveOpencodeBinary(deps: ToolDeps): string {
  const configured = deps.settings.get().opencode.binary.trim();
  if (configured) {
    return configured;
  }
  return 'opencode';
}

function agentTimeoutMs(deps: ToolDeps, override?: number): number {
  const fallback = deps.settings.get().opencode.timeoutSeconds * 1000;
  if (override === undefined) {
    return fallback;
  }
  if (override > AGENT_MAX_TIMEOUT_MS) {
    throw new Error(`参数 timeout_ms 不得超过 ${AGENT_MAX_TIMEOUT_MS}`);
  }
  if (override < AGENT_MIN_TIMEOUT_MS) {
    throw new Error(
      `参数 timeout_ms 不能小于 ${AGENT_MIN_TIMEOUT_MS}（当前 ${override}，单位是毫秒）；opencode 冷启动就要数秒，建议 180000 以上`,
    );
  }
  return override;
}

function agentLines(
  model: string,
  agentName: string,
  cwd: string,
  timeoutMs: number,
  expected: string,
  prompt: string,
  sessionId?: string,
  target?: string,
): ApprovalLine[] {
  const lines: ApprovalLine[] = [
    { label: '执行位置', text: target === undefined ? '本机' : `远端服务器 ${target}` },
    { label: '模型', text: model },
    { label: '子代理角色', text: agentName },
    { label: '工作目录', text: cwd.length > 0 ? cwd : target === undefined ? '' : '（远端家目录）' },
    { label: '超时', text: `${Math.round(timeoutMs / 1000)} 秒` },
    { label: '预期', text: expected },
    { label: '任务', text: prompt.length > 1200 ? `${prompt.slice(0, 1200)}…` : prompt },
  ];
  if (sessionId) {
    lines.push({ label: '会话', text: sessionId });
  }
  return lines;
}

async function requirePosixTarget(name: string): Promise<void> {
  const targets = await listTargets();
  const found = targets.find((target) => target.name === name);
  if (!found) {
    throw new Error(`~/.ssh/config 里没有目标 ${name}`);
  }
  if (found.shell !== 'posix') {
    throw new Error(
      `目标 ${name} 不是 POSIX：远端 agent 走 ssh + bash，需要在它的 Host 块里加一行 "# amc-shell: posix"`,
    );
  }
}

async function agentModels(deps: ToolDeps, args: Args): Promise<string> {
  const target = optionalString(args, 'target');
  if (target !== undefined) {
    await requirePosixTarget(target);
    const models = await listRemoteModels(target);
    return `远端目标：${target}（远端默认模型以服务器 opencode.json 为准）\n\n${models.join('\n')}`;
  }
  const models = await listModels(resolveOpencodeBinary(deps));
  const current = deps.settings.get().opencode.defaultModel;
  const rendered = models.map((name) => (name === current ? `${name}    ← 当前默认` : name));
  return `默认模型：${current}\n\n${rendered.join('\n')}`;
}

function agentSummary(job: AgentJobRecord, durationMs: number): string {
  const head = [
    `job_id: ${job.id}`,
    `状态: ${job.status}`,
    `模型: ${job.model}`,
    `会话: ${job.sessionId ?? '（未返回）'}`,
    `耗时: ${Math.round(durationMs / 1000)}s`,
  ];
  if (job.target) {
    head.splice(1, 0, `远端目标: ${job.target}`);
  }
  if (typeof job.timeoutMs === 'number') {
    head.push(`超时: ${Math.round(job.timeoutMs / 1000)}s`);
  }
  if (job.exitCode !== null) {
    head.push(`退出码: ${job.exitCode}`);
  }
  if (job.tokens && typeof job.tokens === 'object') {
    const total = (job.tokens as Record<string, unknown>).total;
    if (typeof total === 'number') {
      head.push(`tokens: ${total}`);
    }
  }
  if (typeof job.cost === 'number' && job.cost > 0) {
    head.push(`成本: ${job.cost}`);
  }
  if (job.outputTruncated) {
    head.push('注意: 输出已截断，完整内容见 agent_job');
  }
  const parts = [head.join('\n'), '', '--- 子代理输出 ---', job.output || '（空）'];
  if (job.error) {
    parts.push('', '--- 错误 ---', job.error);
  }
  if (job.status === 'timeout') {
    const resume = job.sessionId
      ? `可用同一个 session_id=${job.sessionId} 并调大 timeout_ms 继续任务`
      : '未拿到 session_id，请调大 timeout_ms 重试';
    parts.push('', `--- 提示 ---`, resume);
  }
  return parts.join('\n');
}

async function agentRun(deps: ToolDeps, args: Args): Promise<ToolOutcome> {
  const prompt = requireString(args, 'prompt');
  const expected = requireString(args, 'expected_result');
  const settings = deps.settings.get();
  const target = optionalString(args, 'target');
  if (target !== undefined) {
    await requirePosixTarget(target);
  }
  const model = optionalString(args, 'model') ?? (target === undefined ? settings.opencode.defaultModel : '');
  const agentName = optionalString(args, 'agent') ?? settings.opencode.defaultAgent;
  const sessionId = optionalString(args, 'session_id');
  const cwd = optionalString(args, 'cwd') ?? (target === undefined ? process.cwd() : '');
  if (cwd.length > 0) {
    assertSafePath(cwd, '工作目录');
  }
  const timeoutMs = agentTimeoutMs(deps, optionalPositiveNumber(args, 'timeout_ms'));
  const binary = resolveOpencodeBinary(deps);
  const limit = settings.opencode.outputLimitBytes;
  const dir = dataDir();
  const modelLabel = model.length > 0 ? model : '（远端默认）';

  return executeWithGate(
    deps,
    {
      kind: 'agent',
      context: {
        location: target === undefined ? '本机' : `远端服务器 ${target}`,
        subagentModel: modelLabel,
        role: agentName,
      },
      target: target ?? cwd,
      elevated: false,
      title: titleFor(
        `${target === undefined ? '本机' : `远端 ${target}`} opencode · ${modelLabel}`,
        prompt,
      ),
      lines: agentLines(
        modelLabel,
        agentName,
        cwd,
        timeoutMs,
        expected,
        prompt,
        sessionId,
        target,
      ),
    },
    async () => {
      const log = deps.log ?? nullLogger;
      const jobId = `job_${(deps.newId ?? randomUUID)().replace(/-/g, '').slice(0, 16)}`;
      const createdAt = (deps.now ?? Date.now)();
      const base: AgentJobRecord = {
        id: jobId,
        createdAt,
        finishedAt: null,
        status: 'running',
        model: modelLabel,
        agent: agentName,
        cwd,
        prompt,
        sessionId: sessionId ?? null,
        exitCode: null,
        output: '',
        outputTruncated: false,
        tokens: null,
        cost: null,
        error: null,
        timeoutMs,
        target: target ?? null,
      };
      saveJob(dir, base);
      log.info('子代理启动', {
        jobId,
        binary: target === undefined ? binary : 'ssh',
        target: target ?? null,
        model,
        agent: agentName,
        cwd,
        timeoutMs,
        promptChars: prompt.length,
        session: sessionId ?? null,
      });

      const result =
        target === undefined
          ? await runAgent({
              binary,
              model,
              agent: agentName,
              cwd,
              prompt,
              timeoutMs,
              sessionId,
              auto: true,
              outputLimit: limit,
            })
          : await runRemoteAgent({
              target,
              model,
              agent: agentName,
              cwd,
              prompt,
              timeoutMs,
              sessionId,
              auto: true,
              outputLimit: limit,
            });

      const finishedAt = (deps.now ?? Date.now)();
      const status: AgentJobRecord['status'] = result.timedOut
        ? 'timeout'
        : result.exitCode === 0
          ? 'succeeded'
          : 'failed';
      const detail = result.timedOut
        ? `执行超时（${Math.round(timeoutMs / 1000)}s），进程已终止`
        : result.errors.length > 0
          ? result.errors.join('；')
          : result.stderr ||
            (result.exitCode === 0 ? null : `opencode 退出码 ${result.exitCode}，且未返回错误详情`);
      const job: AgentJobRecord = {
        ...base,
        finishedAt,
        status,
        sessionId: result.sessionId ?? sessionId ?? null,
        exitCode: result.exitCode,
        output: result.text,
        outputTruncated: result.truncated,
        tokens: result.tokens,
        cost: result.cost,
        error: detail,
      };
      saveJob(dir, job);
      const fields = {
        jobId,
        status,
        exitCode: result.exitCode,
        sessionId: job.sessionId,
        tokens: result.tokens,
        cost: result.cost,
        outputBytes: Buffer.byteLength(result.text, 'utf8'),
        truncated: result.truncated,
        ms: finishedAt - createdAt,
        error: detail === null ? null : detail.slice(0, 300),
      };
      if (status === 'succeeded') {
        log.info('子代理结束', fields);
      } else {
        log.warn('子代理结束（未成功）', fields);
      }

      return {
        exitCode: result.exitCode ?? -1,
        stdout: agentSummary(job, finishedAt - createdAt),
        truncated: result.truncated,
        error: detail,
      };
    },
  );
}

function finalizeStaleJob(deps: ToolDeps, job: AgentJobRecord): AgentJobRecord {
  if (job.status !== 'running' || job.finishedAt !== null) {
    return job;
  }
  const now = (deps.now ?? Date.now)();
  const limit = (job.timeoutMs ?? deps.settings.get().opencode.timeoutSeconds * 1000) + 60_000;
  if (now - job.createdAt <= limit) {
    return job;
  }
  const updated: AgentJobRecord = {
    ...job,
    status: 'timeout',
    finishedAt: job.createdAt + limit,
    error: job.error ?? '任务被中断：MCP 进程在运行期间退出，子代理可能已被终止',
  };
  try {
    saveJob(dataDir(), updated);
  } catch {}
  (deps.log ?? nullLogger).warn('回收僵尸子代理任务', { jobId: job.id, createdAt: job.createdAt });
  return updated;
}

function agentJob(deps: ToolDeps, args: Args): string {
  const dir = dataDir();
  const id = optionalString(args, 'job_id');
  (deps.log ?? nullLogger).debug('读取子代理任务', { jobId: id ?? null, args });
  if (id) {
    const job = readJob(dir, id);
    if (!job) {
      return `未找到任务 ${id}`;
    }
    return JSON.stringify(finalizeStaleJob(deps, job), null, 2);
  }
  const limitRaw = optionalPositiveNumber(args, 'limit') ?? 10;
  const limit = Math.min(Math.max(Math.trunc(limitRaw), 1), 50);
  const jobs = listJobs(dir, limit);
  if (jobs.length === 0) {
    return '（还没有子代理任务）';
  }
  return jobs
    .map((job) => {
      const current = finalizeStaleJob(deps, job);
      const when = new Date(current.createdAt).toLocaleString('zh-CN');
      const brief = current.prompt.replace(/\s+/g, ' ').slice(0, 50);
      return `${current.id}\t${when}\t${current.status}\t${current.model}\t${brief}`;
    })
    .join('\n');
}

export async function callTool(deps: ToolDeps, name: string, args: Args): Promise<ToolOutcome | string> {
  if (name === 'ping') {
    return 'pong';
  }
  if (name === 'remote_targets') {
    const targets = await listTargets();
    if (targets.length === 0) {
      return '（未配置远程目标）';
    }
    return targets
      .map(
        (target) =>
          `${target.name}\t${target.host}${target.shell === 'posix' ? '\tposix' : ''}`,
      )
      .join('\n');
  }
  if (name === 'remote_exec') {
    return remoteExec(deps, args);
  }
  if (name === 'remote_exec_batch') {
    return remoteExecBatch(deps, args);
  }
  if (name === 'remote_upload') {
    return remoteUpload(deps, args);
  }
  if (name === 'remote_download') {
    return remoteDownload(deps, args);
  }
  if (name === 'remote_read') {
    return remoteRead(deps, args);
  }
  if (name === 'remote_write') {
    return remoteWrite(deps, args);
  }
  if (name === 'agent_models') {
    return agentModels(deps, args);
  }
  if (name === 'agent_run') {
    return agentRun(deps, args);
  }
  if (name === 'agent_job') {
    return agentJob(deps, args);
  }
  if (isBrowserTool(name)) {
    return browserTool(deps, name, args);
  }
  if (name === 'bridge_status' || name === 'bridge_start' || name === 'bridge_stop') {
    return bridgeTool(deps, name, args);
  }
  throw new Error(`未知工具：${name}`);
}

function summariseArgs(args: Args): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'content') {
      out.contentBytes = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
      continue;
    }
    if (typeof value === 'string' && value.length > 300) {
      out[key] = `${value.slice(0, 300)}…(${value.length})`;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function summariseOutcome(value: ToolOutcome | string): Record<string, unknown> {
  if (typeof value === 'string') {
    return { resultChars: value.length };
  }
  return {
    status: value.status,
    exitCode: value.exitCode ?? null,
    outputBytes: value.stdout === undefined ? 0 : Buffer.byteLength(value.stdout, 'utf8'),
    truncated: value.truncated ?? false,
    steps: value.steps?.length ?? 0,
    error: typeof value.error === 'string' ? value.error.slice(0, 300) : null,
  };
}

function outcomeFailed(value: ToolOutcome | string): boolean {
  if (typeof value === 'string') {
    return false;
  }
  if (value.status === 'denied' || value.status === 'not_processed' || value.status === 'timeout_auto_deny') {
    return true;
  }
  if (typeof value.error === 'string' && value.error.length > 0) {
    return true;
  }
  return typeof value.exitCode === 'number' && value.exitCode !== 0;
}

function toResult(value: ToolOutcome | string, failed: boolean): CallToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return failed
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

export interface RegisterToolsOptions {
  /** 当前 MCP 进程允许调用的工具（profile 过滤后的集合）。 */
  allowed?: ReadonlySet<string>;
}

export function registerTools(
  server: Server,
  deps: ToolDeps,
  options: RegisterToolsOptions = {},
): void {
  const allowed = options.allowed ?? null;
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Args;
    const log = deps.log ?? nullLogger;
    const started = Date.now();
    log.debug('工具调用', { tool: name, agent: deps.agent ?? 'unknown', args: summariseArgs(args) });
    if (allowed !== null && !allowed.has(name)) {
      log.warn('工具不属于当前 profile', { tool: name });
      return {
        content: [
          {
            type: 'text',
            text: `错误：当前 MCP 服务不提供 ${name}（未知工具或属于其它 profile），请改调用对应的 MCP 服务`,
          },
        ],
        isError: true,
      };
    }
    try {
      const value = await callTool(deps, name, args);
      const failed = outcomeFailed(value);
      const fields = { tool: name, ms: Date.now() - started, ...summariseOutcome(value) };
      if (failed) {
        log.warn('工具返回失败', fields);
      } else {
        log.info('工具完成', fields);
      }
      return toResult(value, failed);
    } catch (error) {
      log.error('工具异常', { tool: name, ms: Date.now() - started, error });
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: `错误：${message}` }],
        isError: true,
      };
    }
  });
}
