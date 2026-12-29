/**
 * 浏览器「允许外部应用完全控制此浏览器」授权的代为点击。
 *
 * Chrome / Edge 144+ 对 attach（接管日常浏览器）的每条 CDP 连接都会弹一个原生确认气泡。
 * 气泡不是网页内容，而是浏览器自己的 Views 控件，因此 CDP 点不到它；但它对 Windows
 * UI Automation 可见。本模块在 daemon 发起连接前起一个限时监听，认出「授权气泡」后
 * 用 InvokePattern 替人按下「允许」，让 attach 也做到零人工。
 *
 * 只有同时满足「文案命中授权相关词」+「按钮名恰好是允许/Allow」才会点击，
 * 避免顺手批准摄像头、通知之类的网页权限弹窗。非 Windows 平台不代为点击，
 * 由调用方在结论里提示人工点一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const CONSENT_SCRIPT_FILE_NAME = 'consent-watcher.ps1';
/** 恰好是「允许」，不匹配「暂时允许」「允许此站点」之类的长文案，宁可不点也不要误批。 */
export const CONSENT_BUTTON_PATTERN = '^\\s*(允许|Allow)\\s*$';
/** 气泡文案必须命中这些词才允许点击。 */
export const CONSENT_TEXT_PATTERN = '远程调试|调试端口|控制此浏览器|外部应用|remote debug|DevTools';
/**
 * 「允许」按钮必须离命中文案足够近才点。
 * 授权气泡是长在浏览器窗口里的，同一个窗口子树里也可能有网页自己的「允许」按钮
 * （比如某些站点的权限弹窗），只按名字挑第一个会误点网页按钮，所以再用距离筛一层。
 */
export const CONSENT_MAX_BUTTON_DISTANCE_PX = 240;

const DEFAULT_BUDGET_MS = 20_000;
const MAX_BUDGET_MS = 60_000;

export interface ConsentOutcome {
  /** 是否真的跑过监听（非 Windows、开关关闭或启动失败时为 false）。 */
  attempted: boolean;
  clicked: boolean;
  /** 给人看的一句话结论，会写进浏览器日志尾巴。 */
  detail: string;
}

export interface ConsentWatcher {
  cancel(): void;
  readonly outcome: Promise<ConsentOutcome>;
}

/** 测试注入点：只关心 stdout/stderr 数据、退出、出错和能否杀掉。 */
export interface ConsentChild {
  onData(listener: (chunk: string) => void): void;
  /** 脚本自身的报错（语法、执行策略等）走这里，用来把「静默失败」变成可读结论。 */
  onErrData?(listener: (chunk: string) => void): void;
  onClose(listener: (code: number | null) => void): void;
  onError(listener: (error: Error) => void): void;
  kill(): void;
}

export interface ConsentOptions {
  /** 数据目录；脚本落在这里，便于用户查看或自己手动运行。 */
  dir: string;
  budgetMs?: number;
  log?: (message: string) => void;
  platform?: NodeJS.Platform;
  spawnPs?: (scriptPath: string, budgetMs: number) => ConsentChild;
  /**
   * 结论后续被改写时回调。典型场景：连接先完成（cancel 结算为「未点掉」），
   * 几百毫秒后脚本才回执「已按下允许」——这时状态得跟着真实结果走，
   * 否则 browser_status 会一直显示没点到，害得人白跑一趟去手点。
   */
  onUpdate?: (outcome: ConsentOutcome) => void;
}

function psQuote(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

/** PowerShell 源码（Windows PowerShell 5.1 原生可用，不依赖第三方模块）。 */
export function consentScriptSource(): string {
  const lines: string[] = [
    '# 由 AMC RemoteLink MCP 自动生成，请勿手工编辑（内容变了会自动覆盖回最新版）。',
    '# 目的：在 attach 连接期间，替人按下 Edge/Chrome 的「允许外部应用完全控制此浏览器」。',
    'param([int]$BudgetMs = 20000)',
    '',
    "$ErrorActionPreference = 'Stop'",
    '$ButtonPattern = ' + psQuote(CONSENT_BUTTON_PATTERN),
    '$TextPattern = ' + psQuote(CONSENT_TEXT_PATTERN),
    'Add-Type -AssemblyName UIAutomationClient',
    'Add-Type -AssemblyName UIAutomationTypes',
    '$auto = [System.Windows.Automation.AutomationElement]',
    '$root = $auto::RootElement',
    '$children = [System.Windows.Automation.TreeScope]::Children',
    '$subtree = [System.Windows.Automation.TreeScope]::Subtree',
    '$trueCond = [System.Windows.Automation.Condition]::TrueCondition',
    '$btnCond = New-Object System.Windows.Automation.PropertyCondition($auto::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
    '$textCond = New-Object System.Windows.Automation.PropertyCondition($auto::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)',
    '$btnRe = [regex]$ButtonPattern',
    '$textRe = [regex]$TextPattern',
    `$MaxDistancePx = ${CONSENT_MAX_BUTTON_DISTANCE_PX}`,
    '$deadline = (Get-Date).AddMilliseconds($BudgetMs)',
    '$procs = @{}',
    'foreach ($p in @(Get-Process -Name msedge, chrome -ErrorAction SilentlyContinue)) { $procs[[int]$p.Id] = $p.ProcessName }',
    'function Emit($obj) { ($obj | ConvertTo-Json -Compress -Depth 4) | Write-Output }',
    'while ((Get-Date) -lt $deadline) {',
    '  try { $wins = $root.FindAll($children, $trueCond) }',
    "  catch { Emit @{ ev = 'root-error'; msg = $_.Exception.Message }; break }",
    '  foreach ($w in $wins) {',
    '    $wpid = 0',
    '    try { $wpid = [int]$w.Current.ProcessId } catch { continue }',
    '    if (-not $procs.ContainsKey($wpid)) { continue }',
    '    $title = ""',
    '    try { $title = $w.Current.Name } catch {}',
    '    $hits = @()',
    '    $anchor = $null',
    '    try {',
    '      foreach ($t in $w.FindAll($subtree, $textCond)) {',
    '        $tn = ""',
    '        try { $tn = $t.Current.Name } catch {}',
    '        if (-not $tn -or -not $textRe.IsMatch($tn)) { continue }',
    '        $hits += ($tn -replace "\\s+", " ")',
    '        if ($null -eq $anchor) {',
    '          try { $tr = $t.Current.BoundingRectangle; if ($tr.Width -gt 0) { $anchor = $tr } } catch {}',
    '        }',
    '      }',
    '    } catch {}',
    '    if ($hits.Count -eq 0) { continue }',
    "    if ($null -eq $anchor) { Emit @{ ev = 'no-anchor'; proc = $procs[$wpid]; pid = $wpid; title = $title; text = $hits[0] }; continue }",
    '    $ax = [double]($anchor.X + $anchor.Width / 2)',
    '    $ay = [double]($anchor.Y + $anchor.Height / 2)',
    '    $best = $null',
    '    $bestName = ""',
    '    $bestDist = [double]::MaxValue',
    '    try {',
    '      foreach ($b in $w.FindAll($subtree, $btnCond)) {',
    '        $bn = ""',
    '        try { $bn = $b.Current.Name } catch {}',
    '        if (-not $bn -or -not $btnRe.IsMatch($bn)) { continue }',
    '        try {',
    '          $br = $b.Current.BoundingRectangle',
    '          if ($br.Width -le 0) { continue }',
    '          $dx = [double](($br.X + $br.Width / 2) - $ax)',
    '          $dy = [double](($br.Y + $br.Height / 2) - $ay)',
    '          $d = [double][math]::Sqrt($dx * $dx + $dy * $dy)',
    '          if ($d -lt $bestDist) { $bestDist = $d; $best = $b; $bestName = $bn }',
    '        } catch {}',
    '      }',
    '    } catch {}',
    "    if ($null -eq $best) { Emit @{ ev = 'dialog-seen'; proc = $procs[$wpid]; pid = $wpid; title = $title; text = $hits[0] }; continue }",
    "    if ($bestDist -gt $MaxDistancePx) { Emit @{ ev = 'too-far'; proc = $procs[$wpid]; pid = $wpid; text = $hits[0]; button = $bestName; distance = [int]$bestDist }; continue }",
    '    try {',
    '      $inv = $best.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)',
    '      $inv.Invoke()',
    "      Emit @{ ev = 'CLICKED'; proc = $procs[$wpid]; pid = $wpid; title = $title; button = $bestName; text = $hits[0]; distance = [int]$bestDist }",
    '      return',
    '    } catch {',
    "      Emit @{ ev = 'click-error'; button = $bestName; msg = $_.Exception.Message }",
    '    }',
    '  }',
    '  Start-Sleep -Milliseconds 350',
    '}',
    "Emit @{ ev = 'none' }",
    '',
  ];
  return lines.join('\r\n');
}

/**
 * Windows PowerShell 5.1 读无 BOM 的文件时按本地代码页（简体中文机器是 GBK）解码，
 * 脚本里的中文注释和中文正则会变成乱码，甚至把引号吃掉导致整脚本解析失败。
 * 所以落盘必须带 UTF-8 BOM。
 */
const UTF8_BOM = '\uFEFF';

/** 把脚本写到数据目录（内容变了、或缺 BOM 时才覆盖），返回绝对路径。 */
export function ensureConsentScript(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, CONSENT_SCRIPT_FILE_NAME);
  const source = consentScriptSource();
  let current: string | null = null;
  let hasBom = false;
  try {
    const raw = fs.readFileSync(file);
    hasBom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    current = raw.toString('utf8');
    if (hasBom) {
      current = current.slice(UTF8_BOM.length);
    }
  } catch {
    current = null;
  }
  if (current !== source || !hasBom) {
    fs.writeFileSync(file, UTF8_BOM + source, 'utf8');
  }
  return file;
}

/**
 * 脚本输出优先按 UTF-8 解（我们用 -Command 强制过 [Console]::OutputEncoding），
 * 万一没生效，Windows PowerShell 5.1 会退回系统代码页（简体中文机器是 GBK），
 * 这时候按 GBK 再解一次，免得「允许」在日志里变成乱码。
 */
export function decodeConsoleBytes(chunk: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(chunk);
  } catch {
    try {
      return new TextDecoder('gbk').decode(chunk);
    } catch {
      return chunk.toString('utf8');
    }
  }
}

/** 强制 PowerShell 用 UTF-8 往外写，顺带跑脚本。 */
export function consentCommand(scriptPath: string, budgetMs: number): string {
  return (
    'try { [Console]::OutputEncoding=[Text.UTF8Encoding]::new() } catch {}; ' +
    `& ${psQuote(scriptPath)} -BudgetMs ${Math.trunc(budgetMs)}`
  );
}

function defaultSpawnPs(scriptPath: string, budgetMs: number): ConsentChild {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      consentCommand(scriptPath, budgetMs),
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return {
    onData: (listener) => {
      if (!child.stdout) {
        return;
      }
      child.stdout.on('data', (chunk: Buffer | string) => {
        listener(typeof chunk === 'string' ? chunk : decodeConsoleBytes(chunk));
      });
    },
    onErrData: (listener) => {
      if (!child.stderr) {
        return;
      }
      child.stderr.on('data', (chunk: Buffer | string) => {
        listener(typeof chunk === 'string' ? chunk : decodeConsoleBytes(chunk));
      });
    },
    onClose: (listener) => {
      child.on('close', (code: number | null) => listener(code));
    },
    onError: (listener) => {
      child.on('error', (error: Error) => listener(error));
    },
    kill: () => {
      try {
        child.kill();
      } catch {
        // 忽略：进程可能已经退出
      }
    },
  };
}

/**
 * 起授权监听。调用方不需要 await：连接成功后 cancel()，结果自己会写进浏览器日志。
 */
export function startConsentWatcher(options: ConsentOptions): ConsentWatcher {
  const log = options.log ?? (() => {});
  const platform = options.platform ?? process.platform;
  const budgetMs = Math.min(
    Math.max(1_000, Math.trunc(options.budgetMs ?? DEFAULT_BUDGET_MS)),
    MAX_BUDGET_MS,
  );

  if (platform !== 'win32') {
    return {
      cancel: () => {},
      outcome: Promise.resolve({
        attempted: false,
        clicked: false,
        detail: '当前系统不是 Windows，无法代为点击授权气泡，请手动点一次「允许」',
      }),
    };
  }

  let resolveOutcome: (outcome: ConsentOutcome) => void = () => {};
  const outcome = new Promise<ConsentOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  let finished = false;
  const finish = (value: ConsentOutcome): void => {
    if (finished) {
      return;
    }
    finished = true;
    log(`授权自动同意：${value.detail}`);
    resolveOutcome(value);
  };

  const failFast = (detail: string): ConsentWatcher => {
    finish({ attempted: false, clicked: false, detail });
    return { cancel: () => {}, outcome };
  };

  let scriptPath: string;
  try {
    scriptPath = ensureConsentScript(options.dir);
  } catch (error) {
    return failFast(`写入授权监听脚本失败：${error instanceof Error ? error.message : String(error)}`);
  }

  let child: ConsentChild;
  try {
    child = (options.spawnPs ?? defaultSpawnPs)(scriptPath, budgetMs);
  } catch (error) {
    return failFast(`启动授权监听失败：${error instanceof Error ? error.message : String(error)}`);
  }

  let buffer = '';
  let stderrText = '';
  let sawDialog = false;
  let lateLogged = false;
  const events: string[] = [];
  child.onErrData?.((chunk: string) => {
    stderrText += chunk;
  });
  const handleLine = (raw: string): void => {
    let line = raw.trim();
    if (line.startsWith(UTF8_BOM)) {
      line = line.slice(UTF8_BOM.length);
    }
    if (line.length === 0) {
      return;
    }
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      log(`授权监听输出了不认识的一行：${line.slice(0, 120)}`);
      return;
    }
    const event = String(message.ev ?? '');
    events.push(event);
    const distance = typeof message.distance === 'number' ? Math.round(message.distance) : null;
    const clickedDetail = (button: string, hitText: string, late: boolean): string =>
      `已自动按下「${button}」（命中文案：${hitText}${distance === null ? '' : `，距离 ${distance} 像素`}${
        late ? '，回执晚于连接结果' : ''
      }）`;
    if (event === 'CLICKED') {
      const button = String(message.button ?? '允许');
      const hitText = String(message.text ?? '');
      if (finished) {
        // 连接已经先有结果（多数是真点掉了、回执晚到几百毫秒），补一行而不是丢掉证据
        if (!lateLogged) {
          lateLogged = true;
          log(`授权自动同意（补记）：连接先完成，仍确认${clickedDetail(button, hitText, false)}`);
          // 状态里那行「上次授权监听」要跟着升级，否则看的人以为还得手点一次
          options.onUpdate?.({ attempted: true, clicked: true, detail: clickedDetail(button, hitText, true) });
          child.kill();
        }
        return;
      }
      finish({ attempted: true, clicked: true, detail: clickedDetail(button, hitText, false) });
      child.kill();
      return;
    }
    if (event === 'dialog-seen') {
      sawDialog = true;
      return;
    }
    if (event === 'no-anchor') {
      finish({
        attempted: true,
        clicked: false,
        detail: `发现授权气泡（${String(message.text ?? '')}），但拿不到它的位置，不代为点击，请手动点一次「允许」`,
      });
      child.kill();
      return;
    }
    if (event === 'too-far') {
      finish({
        attempted: true,
        clicked: false,
        detail:
          `发现授权气泡（${String(message.text ?? '')}），但最近的「${String(message.button ?? '允许')}」` +
          `离文案 ${distance ?? '?'} 像素，超过 ${CONSENT_MAX_BUTTON_DISTANCE_PX} 像素的安全距离，不敢点，请手动点一次`,
      });
      child.kill();
      return;
    }
    if (event === 'root-error') {
      finish({
        attempted: true,
        clicked: false,
        detail: `UI Automation 查询失败：${String(message.msg ?? '未知错误')}`,
      });
      child.kill();
      return;
    }
  };

  child.onData((chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r\n|\r|\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      handleLine(line);
    }
  });
  child.onClose((code: number | null) => {
    // 脚本退出时最后一行常常不带换行符，先补处理掉再下结论，别把「已按下」丢掉
    if (buffer.trim().length > 0) {
      handleLine(buffer);
      buffer = '';
    }
    const summary = stderrText.replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!events.includes('CLICKED')) {
      // 没点到就要留下现场：退出码、收到过什么事件、脚本报了什么，否则永远猜是浏览器没弹还是脚本没跑
      log(
        `授权监听退出（退出码 ${code ?? '未知'}，收到事件：${events.length > 0 ? events.join('/') : '无'}）` +
          (summary.length > 0 ? `，stderr：${summary}` : ''),
      );
    }
    if (!sawDialog && code !== 0) {
      finish({
        attempted: false,
        clicked: false,
        detail: `授权监听脚本没跑完（退出码 ${code ?? '未知'}）${summary.length > 0 ? `：${summary}` : ''}`,
      });
      return;
    }
    finish({
      attempted: true,
      clicked: false,
      detail: sawDialog
        ? '看到了授权气泡，但没能按下「允许」，请手动点一次'
        : `${Math.round(budgetMs / 1000)} 秒内没发现授权气泡（浏览器可能没弹，或 edge://inspect 的调试开关未开）`,
    });
  });
  child.onError((error: Error) => {
    finish({ attempted: false, clicked: false, detail: `授权监听进程启动失败：${error.message}` });
  });

  return {
    cancel: () => {
      if (finished) {
        return;
      }
      finish({ attempted: true, clicked: false, detail: '连接已有结果，停止授权监听' });
      // 故意不立刻杀进程：脚本按下「允许」后自己会退出，晚几百毫秒的回执还能补进日志
    },
    outcome,
  };
}
