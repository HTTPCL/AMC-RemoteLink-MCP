/**
 * 设置表单的机器可读描述，供手机 App 等客户端动态渲染，
 * 字段与校验规则与 web/settings.js 及 SettingsStore 保持一致。
 */

export type SettingsFieldControl = 'toggle' | 'select' | 'number' | 'text' | 'password' | 'textarea';

export interface SettingsFieldOption {
  value: string;
  label: string;
}

export interface SettingsFieldSchema {
  key: string;
  label: string;
  control: SettingsFieldControl;
  options?: SettingsFieldOption[];
  min?: number;
  max?: number;
  placeholder?: string;
  hint?: string;
}

export interface SettingsGroupSchema {
  id: string;
  title: string;
  description?: string;
  restartRequired?: boolean;
  fields: SettingsFieldSchema[];
}

export function settingsFormSchema(): SettingsGroupSchema[] {
  return [
    {
      id: 'reminders',
      title: '提醒与窗口（即时生效）',
      description: '声音提醒、桌面窗口提醒、审批等待超时与 Agent 等待策略。',
      fields: [
        { key: 'sound.enabled', label: '启用声音提醒', control: 'toggle' },
        {
          key: 'sound.tone',
          label: '提示音',
          control: 'select',
          options: [
            { value: 'default', label: '默认' },
            { value: 'chime', label: '清脆' },
            { value: 'alarm', label: '警报' },
            { value: 'custom', label: '自定义（使用已上传文件）' },
          ],
        },
        { key: 'sound.volume', label: '音量', control: 'number', min: 0, max: 100 },
        { key: 'sound.times', label: '重复次数', control: 'number', min: 1, max: 20 },
        { key: 'sound.intervalMs', label: '重复间隔（毫秒）', control: 'number', min: 0, max: 10000 },
        { key: 'sound.loop', label: '循环播放直到处理', control: 'toggle' },
        { key: 'window.desktopNotification', label: '桌面通知', control: 'toggle' },
        { key: 'window.focusWindow', label: '聚焦审批台窗口', control: 'toggle' },
        { key: 'window.blinkTitle', label: '标题闪烁', control: 'toggle' },
        { key: 'window.openTab', label: '在新标签打开审批台', control: 'toggle' },
        {
          key: 'timeout.timeoutSeconds',
          label: '审批等待超时（秒，0 = 一直等）',
          control: 'number',
          min: 0,
        },
        {
          key: 'timeout.timeoutAction',
          label: '超时行为',
          control: 'select',
          options: [
            { value: 'auto-deny', label: '自动拒绝' },
            { value: 'auto-allow', label: '自动同意' },
          ],
        },
        {
          key: 'timeout.timeoutWarnSeconds',
          label: '超时预警（秒）',
          control: 'number',
          min: 0,
          hint: '审批等待超时为 0（一直等）时忽略此项',
        },
        {
          key: 'agent.agentWaitSeconds',
          label: 'Agent 等待时间（秒，最小 60）',
          control: 'number',
          min: 60,
        },
        { key: 'agent.extendSeconds', label: '每次延长（秒）', control: 'number', min: 0 },
        { key: 'agent.extendMax', label: '最大延长次数', control: 'number', min: 0 },
      ],
    },
    {
      id: 'exec',
      title: '执行与历史',
      fields: [
        { key: 'exec.commandTimeoutSeconds', label: '命令执行超时（秒）', control: 'number', min: 1 },
        { key: 'exec.outputLimitBytes', label: '输出上限（字节）', control: 'number', min: 1 },
        { key: 'exec.batchContinueOnFailure', label: '批量执行失败后继续', control: 'toggle' },
        { key: 'history.maxItems', label: '历史保留条数', control: 'number', min: 1 },
        { key: 'history.dropOutput', label: '历史不保存输出', control: 'toggle' },
      ],
    },
    {
      id: 'browser',
      title: '浏览器控制',
      fields: [
        { key: 'browser.enabled', label: '启用浏览器控制（本机 Edge/Chrome）', control: 'toggle' },
        {
          key: 'browser.mode',
          label: '浏览器连接模式',
          control: 'select',
          options: [
            { value: 'managed', label: '托管（daemon 自拉起独立浏览器，不弹授权框）' },
            { value: 'attach', label: '接管（复用日常浏览器登录态；授权框由 daemon 代点）' },
          ],
        },
        {
          key: 'browser.autoAcceptConsent',
          label: '接管模式下自动按下浏览器的「允许」授权框（仅 Windows，用系统 UI Automation）',
          control: 'toggle',
        },
        {
          key: 'browser.managedExecutable',
          label: '托管浏览器程序（留空 = 自动探测 Edge→Chrome，仅托管模式用）',
          control: 'text',
        },
        {
          key: 'browser.readRequiresApproval',
          label: '浏览器只读操作（列标签/读结构/截图）也要审批',
          control: 'toggle',
        },
        { key: 'browser.actionTimeoutSeconds', label: '单条浏览器动作超时（秒）', control: 'number', min: 1 },
        {
          key: 'browser.userDataDir',
          label: '接管模式的浏览器用户数据目录（留空 = 自动探测 Edge→Chrome）',
          control: 'text',
        },
      ],
    },
    {
      id: 'subagent',
      title: '子代理 / 外观 / 日志',
      fields: [
        { key: 'opencode.binary', label: 'opencode 可执行文件（留空 = 自动探测）', control: 'text' },
        { key: 'opencode.defaultModel', label: '子代理默认模型（provider/model）', control: 'text' },
        { key: 'opencode.defaultAgent', label: '子代理默认 agent（build / plan）', control: 'text' },
        {
          key: 'opencode.timeoutSeconds',
          label: '子代理默认超时（秒）',
          control: 'number',
          min: 10,
          max: 86400,
        },
        {
          key: 'opencode.outputLimitBytes',
          label: '子代理输出上限（字节）',
          control: 'number',
          min: 1024,
          max: 16 * 1024 * 1024,
        },
        {
          key: 'appearance.theme',
          label: '主题',
          control: 'select',
          options: [
            { value: 'dark', label: '深色' },
            { value: 'light', label: '浅色' },
          ],
        },
        {
          key: 'log.level',
          label: '日志级别',
          control: 'select',
          options: [
            { value: 'debug', label: 'debug（最详细）' },
            { value: 'info', label: 'info（默认）' },
            { value: 'warn', label: 'warn' },
            { value: 'error', label: 'error' },
          ],
        },
        { key: 'log.maxFiles', label: '日志保留文件数（按天轮转）', control: 'number', min: 2, max: 200 },
      ],
    },
    {
      id: 'service',
      title: '服务（需重启 daemon 生效）',
      restartRequired: true,
      fields: [
        { key: 'service.port', label: '服务端口', control: 'number', min: 1, max: 65535 },
        { key: 'service.autostart', label: '开机自启', control: 'toggle' },
      ],
    },
    {
      id: 'aiReview',
      title: 'AI 自动审核（即时生效）',
      description:
        '开启后，进入审批队列的请求会先交给 AI 审核：AI 认为低风险的操作自动放行，AI 标记有问题或审核失败时才提醒你人工确认（不会自动放行）。审批明细会发送到下方配置的 AI 接口；API Key 明文保存在电脑的 settings.json。接口需兼容 OpenAI GET {Base URL}/models 与 POST {Base URL}/chat/completions。',
      fields: [
        { key: 'aiReview.enabled', label: '启用 AI 自动审核', control: 'toggle' },
        {
          key: 'aiReview.baseUrl',
          label: 'AI API Base URL（OpenAI 兼容）',
          control: 'text',
          placeholder: 'https://api.example.com/v1',
        },
        { key: 'aiReview.apiKey', label: 'AI API Key', control: 'password', placeholder: 'sk-...' },
        {
          key: 'aiReview.model',
          label: 'AI 审核模型',
          control: 'text',
          placeholder: '例如 gpt-4o-mini',
          hint: '可手动输入，也可获取模型列表后选择',
        },
        { key: 'aiReview.timeoutSeconds', label: 'AI 审核超时（秒）', control: 'number', min: 1, max: 300 },
        {
          key: 'aiReview.rules',
          label: '自定义审核规则（可选，追加到系统提示词，最多 4000 字）',
          control: 'textarea',
          placeholder: '例如：任何涉及生产数据库的操作都必须人工确认',
        },
      ],
    },
  ];
}
