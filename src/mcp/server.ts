import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { registerTools, type ToolDeps } from './tools.js';
import { selectTools, type ProfileName } from './profiles.js';

export type McpDeps = ToolDeps;

const EMPTY_SCHEMA = { type: 'object', properties: {} } as const;

const SHELL_PARAM = {
  type: 'string',
  description:
    '目标 shell：powershell | posix（Linux/macOS）。省略时读 ~/.ssh/config 里该 Host 块的 `# amc-shell: posix` 标记，都没有则按 powershell',
} as const;

const TOOLS: Tool[] = [
  {
    name: 'ping',
    description: '检查 MCP 服务是否存活，返回 pong。',
    inputSchema: { ...EMPTY_SCHEMA },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'remote_targets',
    description: '列出 ~/.ssh/config 中配置的远程目标。',
    inputSchema: { ...EMPTY_SCHEMA },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'remote_exec',
    description: '在远程目标上执行一条命令（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        command: { type: 'string', description: '要执行的命令（按目标 shell 解释：PowerShell 或 bash）' },
        expected_result: { type: 'string', description: '预期结果，用于审批' },
        cwd: { type: 'string', description: '远端工作目录（可选）' },
        elevated: { type: 'boolean', description: '是否以管理员权限执行（仅 PowerShell 目标）' },
        shell: SHELL_PARAM,
        timeout_ms: { type: 'number', description: '命令执行超时（毫秒）' },
      },
      required: ['target', 'command', 'expected_result'],
    },
  },
  {
    name: 'remote_exec_batch',
    description: '批量执行多条命令，整批一次性审批。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        steps: {
          type: 'array',
          description: '命令列表，每项含 command 与 expected_result',
          items: {
            type: 'object',
            properties: {
              command: { type: 'string' },
              expected_result: { type: 'string' },
            },
            required: ['command', 'expected_result'],
          },
        },
        cwd: { type: 'string', description: '远端工作目录（可选）' },
        elevated: { type: 'boolean', description: '是否以管理员权限执行（仅 PowerShell 目标）' },
        shell: SHELL_PARAM,
        timeout_ms: { type: 'number', description: '整批执行超时（毫秒）' },
      },
      required: ['target', 'steps'],
    },
  },
  {
    name: 'remote_upload',
    description: '把本地文件上传到远程目标（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        local_path: { type: 'string' },
        remote_path: { type: 'string' },
      },
      required: ['target', 'local_path', 'remote_path'],
    },
  },
  {
    name: 'remote_download',
    description: '从远程目标下载文件到本地（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        remote_path: { type: 'string' },
        local_path: { type: 'string' },
      },
      required: ['target', 'remote_path', 'local_path'],
    },
  },
  {
    name: 'remote_read',
    description: '读取远程目标上的文本文件（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        remote_path: { type: 'string' },
        shell: SHELL_PARAM,
      },
      required: ['target', 'remote_path'],
    },
  },
  {
    name: 'remote_write',
    description: '把文本写入远程目标上的文件（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '远程目标名' },
        remote_path: { type: 'string' },
        content: { type: 'string', description: '要写入的文本（≤1 MiB）' },
        shell: SHELL_PARAM,
      },
      required: ['target', 'remote_path', 'content'],
    },
  },
];

const PAGE_ID = {
  type: 'number',
  description: '标签页编号（见 browser_pages 返回的 [N]）；省略则用最近一次操作的页面',
} as const;

interface BrowserToolSpec {
  name: string;
  description: string;
  readOnly?: boolean;
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
}

const BROWSER_SPECS: BrowserToolSpec[] = [
  {
    name: 'browser_status',
    readOnly: true,
    description:
      '查看 daemon 与本机浏览器（Edge/Chrome）的 CDP 连接状态、目录配置与只读审批策略。免审批。',
    properties: {},
  },
  {
    name: 'browser_pages',
    readOnly: true,
    description: '列出浏览器标签页及其编号（→ 标记默认页）。免审批。',
    properties: {},
  },
  {
    name: 'browser_open',
    description: '新建标签页并打开指定 URL（需人工审批）。',
    properties: { url: { type: 'string', description: '要打开的 http/https/file URL' } },
    required: ['url'],
  },
  {
    name: 'browser_navigate',
    description: '在已有标签页里导航：url / back / forward / reload（需人工审批）。',
    properties: {
      url: { type: 'string', description: 'mode=url 时必填' },
      mode: { type: 'string', description: 'url | back | forward | reload，默认 url' },
      page_id: PAGE_ID,
    },
  },
  {
    name: 'browser_snapshot',
    readOnly: true,
    description:
      '读取页面结构：标题、可交互元素清单（带可直接使用的选择器）与正文文本。默认免审批。',
    properties: {
      page_id: PAGE_ID,
      max_chars: { type: 'number', description: '正文最多返回多少字符，默认 4000' },
    },
  },
  {
    name: 'browser_screenshot',
    readOnly: true,
    description: '给页面截图，文件保存在审批台数据目录的 screenshots/ 下并返回路径。默认免审批。',
    properties: {
      page_id: PAGE_ID,
      format: { type: 'string', description: 'png | jpeg | webp，默认 png' },
      full_page: { type: 'boolean', description: '是否整页（含滚动区域），默认只看视口' },
    },
  },
  {
    name: 'browser_click',
    description: '点击页面元素（需人工审批）。选择器支持 CSS、text=可见文本、xpath= 三种写法。',
    properties: {
      selector: { type: 'string', description: '如 #submit、button.primary、text=登录、xpath=//a[1]' },
      page_id: PAGE_ID,
    },
    required: ['selector'],
  },
  {
    name: 'browser_type',
    description: '向输入框写入文本并派发 input/change 事件（兼容 Vue/React 绑定，需人工审批）。',
    properties: {
      selector: { type: 'string', description: '输入框选择器' },
      text: { type: 'string', description: '要输入的文本，空字符串表示清空' },
      submit: { type: 'boolean', description: '输入后是否回车' },
      page_id: PAGE_ID,
    },
    required: ['selector', 'text'],
  },
  {
    name: 'browser_press',
    description:
      '按一个键：enter/tab/escape/backspace/delete/space/up/down/left/right/home/end/pageup/pagedown、单个字符，或 Ctrl+A、Shift+Tab 这类组合键，需人工审批。',
    properties: {
      key: { type: 'string', description: '按键名或组合键，如 Enter、Ctrl+A、a' },
      page_id: PAGE_ID,
    },
    required: ['key'],
  },
  {
    name: 'browser_evaluate',
    description: '在页面上下文执行 JS 表达式并返回序列化结果（等于完全控制页面，需人工审批）。',
    properties: {
      expression: { type: 'string', description: 'JS 表达式，不是函数声明；返回值需可 JSON 序列化' },
      page_id: PAGE_ID,
    },
    required: ['expression'],
  },
  {
    name: 'browser_wait',
    readOnly: true,
    description: '等待某个选择器或文本出现（纯观察，默认免审批），用于点击后等页面稳定再读。',
    properties: {
      selector: { type: 'string', description: '等待出现的元素选择器（可用 text=）' },
      text: { type: 'string', description: '等待出现的页面文本' },
      timeout_ms: { type: 'number', description: '最长等待毫秒，默认 10000，上限 120000' },
      page_id: PAGE_ID,
    },
  },
  {
    name: 'browser_close',
    description: '关闭指定编号的标签页（必须显式给 page_id，需人工审批）。',
    properties: { page_id: { ...PAGE_ID, description: '要关闭的标签页编号，必填' } },
    required: ['page_id'],
  },
];

const BRIDGE_TOOLS: Tool[] = [
  {
    name: 'bridge_status',
    description:
      '查看本地文件桥：是否运行、开放的根目录、反向隧道目标、访问统计与最近访问。免审批。',
    inputSchema: { ...EMPTY_SCHEMA },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'bridge_start',
    description:
      '在本机开放一个目录给远程目标：本地起 127.0.0.1:8765 文件服务，并用 ssh -R 把它映射到该目标的 127.0.0.1:8765，使目标上的 opencode（agent-files MCP）能读写这个目录（需人工审批）。同一根目录 + 同一目标重复调用不会重复弹审批。',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: '要开放的本地目录绝对路径' },
        target: { type: 'string', description: '~/.ssh/config 中的远程目标名，如 agent' },
        expected_result: { type: 'string', description: '预期用途，显示在审批卡上' },
      },
      required: ['root', 'target', 'expected_result'],
    },
  },
  {
    name: 'bridge_stop',
    description: '停止本地文件桥并断开反向隧道（需人工审批）。',
    inputSchema: {
      type: 'object',
      properties: {
        expected_result: { type: 'string', description: '为什么要停，显示在审批卡上' },
      },
      required: ['expected_result'],
    },
  },
];

const AGENT_TOOLS: Tool[] = [
  {
    name: 'agent_models',
    description:
      '列出 opencode 可用模型（形如 provider/model）。免审批，用于在 agent_run 前挑选模型。传 target 时列的是该远端目标上的模型。',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: '远端目标名（可选）；只支持 POSIX 目标，如 agent',
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agent_run',
    description:
      '把一段任务交给 opencode 子代理执行（需人工审批）。审批台会显示模型、工作目录、超时和完整 prompt，人工允许后才启动。返回子代理的最终回答、会话 ID、token 用量。opencode 冷启动通常要数秒、模型响应常需 1~3 分钟，timeout_ms 建议 180000 以上；超时后可用返回的 session_id 继续同一会话。传 target 时在远端目标上跑 ssh + opencode（模型是远端那份 opencode 的，先用 agent_models(target) 查）；远端目标要能被远端 agent 读写本地文件，先调 bridge_start。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '交给子代理的完整任务描述' },
        expected_result: { type: 'string', description: '预期产出，显示在审批卡片上帮助人工判断' },
        target: {
          type: 'string',
          description: '远端目标名（可选，如 agent）；要求 ~/.ssh/config 标了 # amc-shell: posix',
        },
        cwd: { type: 'string', description: '子代理的工作目录（本地绝对路径，或远端目录；可选）' },
        model: {
          type: 'string',
          description: 'provider/model，如 oc/deepseek-flash；不传则用本机设置里的默认模型（远端则用远端默认），不能凭空编造，先用 agent_models 查可用值',
        },
        agent: { type: 'string', description: 'opencode 的 agent 名，默认 build；只读分析可用 plan' },
        session_id: { type: 'string', description: '继续某个已有会话（可选）' },
        timeout_ms: {
          type: 'number',
          description: '最长执行毫秒（≥10000），默认取设置里的值；建议 180000 以上',
        },
      },
      required: ['prompt', 'expected_result'],
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'agent_job',
    description:
      '查询子代理任务：给 job_id 返回该任务的详情与输出；不给则列出最近的任务。免审批，用于 agent_run 超时或中断后取回结果。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '任务 ID（可选）' },
        limit: { type: 'number', description: '列表条数，默认 10，上限 50' },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

const READ_ONLY_BROWSER_TOOLS = new Set([
  'browser_status',
  'browser_pages',
  'browser_snapshot',
  'browser_wait',
]);

const BROWSER_TOOLS: Tool[] = BROWSER_SPECS.map((spec) => {
  const properties: Record<string, Record<string, unknown>> = { ...spec.properties };
  properties.expected_result = {
    type: 'string',
    description: spec.readOnly
      ? '（可选）这次调用想看什么，只作为审批记录备查'
      : '这次操作预期达成的结果，会显示在审批卡片上帮助人工判断',
  };
  const required = [...(spec.required ?? [])];
  if (!spec.readOnly) {
    required.push('expected_result');
  }
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, required },
    ...(READ_ONLY_BROWSER_TOOLS.has(spec.name) ? { annotations: { readOnlyHint: true } } : {}),
  } satisfies Tool;
});

export const ALL_TOOLS: Tool[] = [
  ...TOOLS,
  ...AGENT_TOOLS,
  ...BROWSER_TOOLS,
  ...BRIDGE_TOOLS,
];

export interface McpServerOptions {
  /** null / 省略 = 全部工具；否则只注册这几组（见 profiles.ts）。 */
  profiles?: ProfileName[] | null;
}

export function buildMcpServer(deps: McpDeps, options: McpServerOptions = {}): Server {
  const server = new Server(
    { name: 'amc-remotelink', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  const tools = selectTools(ALL_TOOLS, options.profiles ?? null);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  registerTools(server, deps, { allowed: new Set(tools.map((tool) => tool.name)) });

  return server;
}
