import {
  deleteCustomAudio,
  playSound,
  saveCustomAudio,
} from './notify.js';

const HOT_FIELDS = [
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
  { key: 'sound.volume', label: '音量', control: 'range', min: 0, max: 100 },
  { key: 'sound.times', label: '重复次数', control: 'number', min: 1, max: 20 },
  { key: 'sound.intervalMs', label: '重复间隔（毫秒）', control: 'number', min: 0, max: 10000 },
  { key: 'sound.loop', label: '循环播放直到处理', control: 'toggle' },
  { key: 'window.desktopNotification', label: '桌面通知', control: 'toggle' },
  { key: 'window.focusWindow', label: '聚焦审批台窗口', control: 'toggle' },
  { key: 'window.blinkTitle', label: '标题闪烁', control: 'toggle' },
  { key: 'window.openTab', label: '在新标签打开审批台', control: 'toggle' },
  { key: 'timeout.timeoutSeconds', label: '审批等待超时（秒，0 = 一直等）', control: 'number', min: 0 },
  {
    key: 'timeout.timeoutAction',
    label: '超时行为',
    control: 'select',
    options: [
      { value: 'auto-deny', label: '自动拒绝' },
      { value: 'auto-allow', label: '自动同意' },
    ],
  },
  { key: 'timeout.timeoutWarnSeconds', label: '超时预警（秒）', control: 'number', min: 0 },
  { key: 'agent.agentWaitSeconds', label: 'Agent 等待时间（秒，最小 60）', control: 'number', min: 60 },
  { key: 'agent.extendSeconds', label: '每次延长（秒）', control: 'number', min: 1 },
  { key: 'agent.extendMax', label: '最大延长次数', control: 'number', min: 0 },
  { key: 'exec.commandTimeoutSeconds', label: '命令执行超时（秒）', control: 'number', min: 1 },
  { key: 'exec.outputLimitBytes', label: '输出上限（字节）', control: 'number', min: 1 },
  { key: 'exec.batchContinueOnFailure', label: '批量执行失败后继续', control: 'toggle' },
  {
    key: 'appearance.theme',
    label: '主题',
    control: 'select',
    options: [
      { value: 'dark', label: '深色' },
      { value: 'light', label: '浅色' },
    ],
  },
  { key: 'history.maxItems', label: '历史保留条数', control: 'number', min: 1 },
  { key: 'history.dropOutput', label: '历史不保存输出', control: 'toggle' },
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
  { key: 'browser.userDataDir', label: '接管模式的浏览器用户数据目录（留空 = 自动探测 Edge→Chrome）', control: 'text' },
  { key: 'opencode.binary', label: 'opencode 可执行文件（留空 = 自动探测）', control: 'text' },
  { key: 'opencode.defaultModel', label: '子代理默认模型（provider/model）', control: 'text' },
  { key: 'opencode.defaultAgent', label: '子代理默认 agent（build / plan）', control: 'text' },
  { key: 'opencode.timeoutSeconds', label: '子代理默认超时（秒）', control: 'number', min: 10, max: 86400 },
  { key: 'opencode.outputLimitBytes', label: '子代理输出上限（字节）', control: 'number', min: 1024 },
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
  { key: 'aiReview.enabled', label: '启用 AI 自动审核', control: 'toggle' },
  {
    key: 'aiReview.baseUrl',
    label: 'AI API Base URL（OpenAI 兼容）',
    control: 'text',
    placeholder: 'https://api.example.com/v1',
  },
  {
    key: 'aiReview.apiKey',
    label: 'AI API Key',
    control: 'password',
    placeholder: 'sk-...',
  },
  {
    key: 'aiReview.model',
    label: 'AI 审核模型',
    control: 'text',
    placeholder: '例如 gpt-4o-mini',
  },
  {
    key: 'aiReview.timeoutSeconds',
    label: 'AI 审核超时（秒）',
    control: 'number',
    min: 1,
    max: 300,
  },
  {
    key: 'aiReview.rules',
    label: '自定义审核规则（可选，追加到系统提示词，最多 4000 字）',
    control: 'textarea',
    rows: 4,
    placeholder: '例如：任何涉及生产数据库的操作都必须人工确认',
  },
];

const RESTART_FIELDS = [
  { key: 'service.port', label: '服务端口' },
  { key: 'service.autostart', label: '开机自启' },
];

export function groupSettings(_settings) {
  return {
    hot: HOT_FIELDS.map((field) => ({ ...field })),
    restart: RESTART_FIELDS.map((field) => ({ ...field })),
  };
}

export function isDisabled(fieldKey, settings) {
  return fieldKey === 'timeout.timeoutWarnSeconds' && settings?.timeout?.timeoutSeconds === 0;
}

export function policyOf(settings) {
  const out = {};
  for (const key of ['sound', 'window', 'timeout', 'agent', 'exec', 'appearance', 'history', 'browser', 'opencode', 'log']) {
    if (settings?.[key] !== undefined) {
      out[key] = settings[key];
    }
  }
  return out;
}

export function getValue(settings, key) {
  const parts = key.split('.');
  return parts.reduce((value, part) => (value == null ? undefined : value[part]), settings);
}

export function patchFor(key, value) {
  const [section, field] = key.split('.');
  return { [section]: { [field]: value } };
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function fieldHtml(field, settings) {
  const value = getValue(settings, field.key);
  const id = `f-${field.key.replace(/\./g, '-')}`;
  const disabled = isDisabled(field.key, settings);
  const note = disabled
    ? '<span class="hint">一直等时不预警（此项忽略）</span>'
    : '';
  const controlType =
    field.control ??
    (typeof value === 'boolean' ? 'toggle' : typeof value === 'number' ? 'number' : 'text');
  let control = '';

  const placeholder =
    field.placeholder === undefined ? '' : ` placeholder="${escapeHtml(field.placeholder)}"`;

  if (controlType === 'toggle') {
    control = `<input id="${id}" type="checkbox" data-key="${escapeHtml(field.key)}"${
      value ? ' checked' : ''
    } />`;
  } else if (controlType === 'select') {
    control =
      `<select id="${id}" data-key="${escapeHtml(field.key)}">` +
      (field.options ?? [])
        .map(
          (option) =>
            `<option value="${escapeHtml(option.value)}"${
              option.value === value ? ' selected' : ''
            }>${escapeHtml(option.label)}</option>`,
        )
        .join('') +
      '</select>';
  } else if (controlType === 'textarea') {
    control =
      `<textarea id="${id}" data-key="${escapeHtml(field.key)}" rows="${field.rows ?? 4}"` +
      `${placeholder}${disabled ? ' disabled' : ''}>${escapeHtml(value)}</textarea>`;
  } else {
    const max =
      field.key === 'timeout.timeoutWarnSeconds'
        ? settings.timeout.timeoutSeconds
        : field.max;
    const attrs = [
      `id="${id}"`,
      `type="${controlType === 'text' ? 'text' : controlType}"`,
      `data-key="${escapeHtml(field.key)}"`,
      `value="${escapeHtml(value)}"`,
      field.min === undefined ? '' : `min="${field.min}"`,
      max === undefined ? '' : `max="${max}"`,
      placeholder,
      controlType === 'password' ? 'autocomplete="off"' : '',
      disabled ? 'disabled' : '',
    ]
      .filter(Boolean)
      .join(' ');
    control = `<input ${attrs} />`;
    if (controlType === 'range') {
      control += `<output class="value" for="${id}" aria-live="polite">${escapeHtml(
        value,
      )}</output>`;
    }
  }

  return (
    `<div class="field${disabled ? ' disabled' : ''}">` +
    `<label for="${id}"><span>${escapeHtml(field.label)}</span>${note}</label>` +
    control +
    '</div>'
  );
}

function readField(input) {
  if (input.type === 'checkbox') {
    return input.checked;
  }
  if (input.type === 'number' || input.type === 'range') {
    if (input.value === '') {
      return undefined;
    }
    return Number(input.value);
  }
  return input.value;
}

class SettingsPage {
  constructor() {
    this.settings = null;
    this.presets = [];
    this.defaultPreset = undefined;
    this.saveSeq = 0;
    this.aiModels = [];
    this.aiFetchSeq = 0;
    this.aiTestSeq = 0;
    this.form = document.getElementById('settings-form');
    this.status = document.getElementById('status');
    this.presetList = document.getElementById('preset-list');
  }

  say(message, kind = 'ok') {
    this.status.textContent = message;
    this.status.className = `status ${kind}`;
    this.status.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  }

  async load() {
    const data = await this.request('/api/settings');
    this.settings = data.settings;
    this.presets = data.presets ?? [];
    this.defaultPreset = data.defaultPreset;
    this.aiModels = [];
    this.render();
  }

  render() {
    const groups = groupSettings();
    const aiFields = groups.hot.filter((field) => field.key.startsWith('aiReview.'));
    const hotFields = groups.hot.filter((field) => !field.key.startsWith('aiReview.'));
    this.form.innerHTML =
      '<section class="group"><h2>提醒与等待（即时生效）</h2>' +
      hotFields.map((field) => fieldHtml(field, this.settings)).join('') +
      this.customAudioHtml() +
      '</section>' +
      this.aiReviewHtml(aiFields) +
      '<section class="group"><h2>服务（需重启 daemon 生效）</h2>' +
      groups.restart.map((field) => fieldHtml(field, this.settings)).join('') +
      '</section>';
    if (this.aiModels.length > 0) {
      this.populateModelSelect(this.aiModels);
    }
    this.renderPresets();
  }

  aiReviewHtml(fields) {
    if (fields.length === 0) {
      return '';
    }
    return (
      '<section class="group"><h2>AI 自动审核（即时生效）</h2>' +
      '<p class="hint">开启后，进入审批队列的请求会先交给 AI 审核：AI 认为低风险的操作自动放行，' +
      'AI 标记有问题或审核失败时才提醒你人工确认（不会自动放行）。' +
      '审批明细（命令、路径、参数等）会发送到下方配置的 AI 接口；API Key 明文保存在本机 settings.json。' +
      '接口需兼容 OpenAI GET {Base URL}/models 与 POST {Base URL}/chat/completions。</p>' +
      fields
        .map((field) => {
          if (field.key === 'aiReview.apiKey') {
            return this.aiApiKeyFieldHtml(field);
          }
          if (field.key === 'aiReview.model') {
            return this.aiModelFieldHtml(field);
          }
          return fieldHtml(field, this.settings);
        })
        .join('') +
      '<div class="ai-actions">' +
      '<button type="button" class="btn" data-ai-action="test">测试 AI 审核</button>' +
      '<span class="hint">用示例审批请求验证地址、密钥、模型和结构化输出，不会创建真实审批</span>' +
      '</div>' +
      '<div id="ai-test-result" class="ai-test-result" role="status" hidden></div>' +
      '</section>'
    );
  }

  aiApiKeyFieldHtml(field) {
    const value = getValue(this.settings, field.key);
    const id = `f-${field.key.replace(/\./g, '-')}`;
    const placeholder =
      field.placeholder === undefined ? '' : ` placeholder="${escapeHtml(field.placeholder)}"`;
    return (
      '<div class="field ai-key-field">' +
      `<label for="${id}"><span>${escapeHtml(field.label)}</span></label>` +
      '<div class="ai-field-controls">' +
      '<div class="ai-input-row">' +
      `<input id="${id}" type="password" data-key="${escapeHtml(field.key)}" value="${escapeHtml(
        value,
      )}"${placeholder} autocomplete="off" />` +
      '<button type="button" class="btn btn-small" data-ai-action="toggle-key">显示</button>' +
      '</div>' +
      '</div>' +
      '</div>'
    );
  }

  aiModelFieldHtml(field) {
    const value = getValue(this.settings, field.key);
    const id = `f-${field.key.replace(/\./g, '-')}`;
    const placeholder =
      field.placeholder === undefined ? '' : ` placeholder="${escapeHtml(field.placeholder)}"`;
    return (
      '<div class="field ai-model-field">' +
      `<label for="${id}"><span>${escapeHtml(field.label)}</span>` +
      '<span class="hint">可手动输入，也可获取模型列表后选择</span></label>' +
      '<div class="ai-field-controls">' +
      '<div class="ai-input-row">' +
      `<input id="${id}" type="text" data-key="${escapeHtml(field.key)}" value="${escapeHtml(
        value,
      )}"${placeholder} />` +
      '<button type="button" class="btn btn-small" data-ai-action="fetch-models">获取模型</button>' +
      '</div>' +
      '<select id="ai-model-select" class="ai-model-select" aria-label="选择已获取的模型" hidden></select>' +
      '<p id="ai-model-status" class="hint ai-inline-status" role="status"></p>' +
      '</div>' +
      '</div>'
    );
  }

  collectAiConfig() {
    const fallback = this.settings?.aiReview ?? {};
    const read = (key, fallbackValue = '') => {
      const input = this.form.querySelector(`[data-key="${key}"]`);
      return input ? input.value : fallbackValue;
    };
    const timeoutRaw = read(
      'aiReview.timeoutSeconds',
      String(fallback.timeoutSeconds ?? 30),
    );
    const timeoutSeconds = Number(timeoutRaw);
    return {
      baseUrl: read('aiReview.baseUrl', fallback.baseUrl ?? ''),
      apiKey: read('aiReview.apiKey', fallback.apiKey ?? ''),
      model: read('aiReview.model', fallback.model ?? ''),
      timeoutSeconds:
        timeoutRaw !== '' && Number.isFinite(timeoutSeconds)
          ? timeoutSeconds
          : (fallback.timeoutSeconds ?? 30),
      rules: read('aiReview.rules', fallback.rules ?? ''),
    };
  }

  setAiModelStatus(message, kind = '') {
    const element = document.getElementById('ai-model-status');
    if (!element) {
      return;
    }
    element.textContent = message;
    element.className = `hint ai-inline-status${kind ? ` ${kind}` : ''}`;
  }

  syncModelSelect() {
    const select = document.getElementById('ai-model-select');
    const input = this.form.querySelector('[data-key="aiReview.model"]');
    if (!select || !input) {
      return;
    }
    const value = input.value.trim();
    select.value = this.aiModels.includes(value) ? value : '';
  }

  populateModelSelect(models) {
    this.aiModels = models;
    const select = document.getElementById('ai-model-select');
    if (!select) {
      return;
    }
    select.innerHTML =
      `<option value="">请选择模型（共 ${models.length} 个）</option>` +
      models
        .map((id) => `<option value="${escapeHtml(id)}">${escapeHtml(id)}</option>`)
        .join('');
    select.hidden = models.length === 0;
    this.syncModelSelect();
  }

  resetAiModels() {
    this.aiModels = [];
    const select = document.getElementById('ai-model-select');
    if (select) {
      select.hidden = true;
      select.innerHTML = '';
    }
  }

  showAiTestResult(kind, message) {
    const element = document.getElementById('ai-test-result');
    if (!element) {
      return;
    }
    element.hidden = false;
    element.className = `ai-test-result ${kind}`;
    element.textContent = message;
  }

  async fetchAiModels() {
    const button = this.form.querySelector('[data-ai-action="fetch-models"]');
    if (!button || button.disabled) {
      return;
    }
    const cfg = this.collectAiConfig();
    if (!cfg.baseUrl.trim()) {
      this.setAiModelStatus('请先填写 AI API Base URL', 'error');
      return;
    }
    if (!cfg.apiKey.trim()) {
      this.setAiModelStatus('请先填写 AI API Key', 'error');
      return;
    }
    const seq = ++this.aiFetchSeq;
    button.disabled = true;
    button.textContent = '获取中…';
    this.setAiModelStatus('正在获取模型列表…');
    try {
      const result = await this.post('/api/ai-review/models', {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        timeoutSeconds: cfg.timeoutSeconds,
      });
      if (seq !== this.aiFetchSeq) {
        return;
      }
      if (!result.ok) {
        this.resetAiModels();
        this.setAiModelStatus(result.error ?? '获取模型失败', 'error');
        return;
      }
      const models = Array.isArray(result.models) ? result.models : [];
      this.populateModelSelect(models);
      if (models.length === 0) {
        this.setAiModelStatus('接口返回了空的模型列表', 'error');
        return;
      }
      this.setAiModelStatus(`已获取 ${models.length} 个模型，可在下拉列表中选择`, 'ok');
    } catch (error) {
      if (seq === this.aiFetchSeq) {
        this.resetAiModels();
        this.setAiModelStatus(error instanceof Error ? error.message : String(error), 'error');
      }
    } finally {
      if (seq === this.aiFetchSeq && button.isConnected) {
        button.disabled = false;
        button.textContent = '获取模型';
      }
    }
  }

  async testAiConfig() {
    const button = this.form.querySelector('[data-ai-action="test"]');
    if (!button || button.disabled) {
      return;
    }
    const cfg = this.collectAiConfig();
    if (!cfg.baseUrl.trim()) {
      this.showAiTestResult('error', '请先填写 AI API Base URL');
      return;
    }
    if (!cfg.apiKey.trim()) {
      this.showAiTestResult('error', '请先填写 AI API Key');
      return;
    }
    if (!cfg.model.trim()) {
      this.showAiTestResult('error', '请先填写或选择 AI 审核模型');
      return;
    }
    const seq = ++this.aiTestSeq;
    button.disabled = true;
    button.textContent = '测试中…';
    this.showAiTestResult('pending', '正在发送示例审核请求…');
    try {
      const result = await this.post('/api/ai-review/test', cfg);
      if (seq !== this.aiTestSeq) {
        return;
      }
      if (!result.ok) {
        this.showAiTestResult('error', result.error ?? '测试失败');
        return;
      }
      const seconds = (Math.max(0, Number(result.durationMs) || 0) / 1000).toFixed(2);
      const parts = [
        `连接成功 · 耗时 ${seconds}s`,
        `模型 ${result.model}`,
        `审核结果 ${result.decision} / 风险 ${result.risk}`,
      ];
      if (result.reason) {
        parts.push(`理由：${result.reason}`);
      }
      this.showAiTestResult('ok', parts.join(' · '));
    } catch (error) {
      if (seq === this.aiTestSeq) {
        this.showAiTestResult('error', error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (seq === this.aiTestSeq && button.isConnected) {
        button.disabled = false;
        button.textContent = '测试 AI 审核';
      }
    }
  }

  customAudioHtml() {
    const custom = this.settings?.sound?.customAudio;
    return (
      '<div class="field custom-audio"><label for="custom-audio">自定义音频</label>' +
      '<input id="custom-audio" type="file" accept="audio/*" />' +
      (custom
        ? `<span class="hint">当前：${escapeHtml(custom.name)}</span>` +
          '<button type="button" class="btn" data-action="clear-audio">清除</button>'
        : '<span class="hint">音频文件保存在本浏览器（IndexedDB），仅本机生效</span>') +
      '</div>'
    );
  }

  async uploadAudio(file) {
    if (!file) {
      return;
    }
    try {
      const info = await saveCustomAudio(file);
      const result = await this.save({
        sound: { customAudio: info, tone: 'custom' },
      });
      if (result) {
        this.say('自定义音频已保存（仅本浏览器可用）', 'ok');
      } else {
        await deleteCustomAudio(info.id).catch(() => {});
      }
    } catch (error) {
      this.say(error instanceof Error ? error.message : String(error), 'error');
      this.render();
    }
  }

  async clearAudio() {
    const id = this.settings?.sound?.customAudio?.id;
    if (id) {
      await deleteCustomAudio(id).catch(() => {});
    }
    const result = await this.save({ sound: { customAudio: null, tone: 'default' } });
    if (result) {
      this.say('已清除自定义音频', 'ok');
    }
  }

  renderPresets() {
    this.presetList.innerHTML =
      (this.presets.length === 0
        ? '<p class="empty">暂无预设</p>'
        : `<ul class="presets">${this.presets
            .map(
              (preset) =>
                `<li data-name="${escapeHtml(preset.name)}">` +
                `<span>${escapeHtml(preset.name)}</span>` +
                (preset.name === this.defaultPreset
                  ? '<span class="badge ok">默认</span>'
                  : '') +
                '<button type="button" class="btn" data-preset-action="apply">应用</button>' +
                '<button type="button" class="btn" data-preset-action="default">设为默认</button>' +
                '<button type="button" class="btn" data-preset-action="delete">删除</button>' +
                '</li>',
            )
            .join('')}</ul>`) +
      '<div class="preset-actions">' +
      '<input id="preset-name" aria-label="预设名称" placeholder="预设名称" />' +
      '<button type="button" class="btn" id="preset-save">保存当前设置为预设</button>' +
      '</div>';
  }

  async request(path, options = {}) {
    const response = await fetch(path, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error ?? `HTTP ${response.status}`);
    }
    return data;
  }

  async post(path, body) {
    return this.request(path, {
      method: 'POST',
      headers: { 'X-AMC': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  refreshDependents() {
    const timeout = this.form.querySelector('[data-key="timeout.timeoutSeconds"]');
    const warn = this.form.querySelector('[data-key="timeout.timeoutWarnSeconds"]');
    if (!timeout || !warn) {
      return;
    }
    const seconds = Number(timeout.value);
    const disabled = !Number.isFinite(seconds) || seconds === 0;
    warn.disabled = disabled;
    warn.closest('.field')?.classList.toggle('disabled', disabled);
    if (!disabled) {
      warn.max = String(seconds);
    }
  }

  async save(patch) {
    this.saveSeq += 1;
    const seq = this.saveSeq;
    try {
      const result = await this.post('/api/settings', patch);
      if (seq !== this.saveSeq) {
        return result;
      }
      this.settings = result.settings;
      this.say(result.applied === 'restart' ? '已保存，需重启 daemon 生效' : '已保存', 'ok');
      this.refreshDependents();
      return result;
    } catch (error) {
      if (seq !== this.saveSeq) {
        return null;
      }
      this.say(error instanceof Error ? error.message : String(error), 'error');
      this.render();
      return null;
    }
  }

  bind() {
    this.form.addEventListener('change', async (event) => {
      if (event.target.id === 'custom-audio') {
        await this.uploadAudio(event.target.files?.[0]);
        return;
      }
      if (event.target.id === 'ai-model-select') {
        const value = event.target.value;
        if (!value) {
          return;
        }
        const modelInput = this.form.querySelector('[data-key="aiReview.model"]');
        if (modelInput) {
          modelInput.value = value;
        }
        await this.save(patchFor('aiReview.model', value));
        this.syncModelSelect();
        return;
      }
      const input = event.target.closest('[data-key]');
      if (!input) {
        return;
      }
      const value = readField(input);
      if (value === undefined) {
        this.render();
        this.say('请输入有效数值', 'error');
        return;
      }
      if (
        input.dataset.key === 'sound.tone' &&
        value === 'custom' &&
        !this.settings?.sound?.customAudio
      ) {
        this.render();
        this.say('请先上传自定义音频文件', 'error');
        return;
      }
      const key = input.dataset.key;
      if (key === 'aiReview.baseUrl' || key === 'aiReview.apiKey') {
        this.resetAiModels();
        this.setAiModelStatus('');
      }
      await this.save(patchFor(key, value));
      if (key === 'aiReview.model') {
        this.syncModelSelect();
      }
    });

    this.form.addEventListener('input', (event) => {
      const input = event.target;
      if (input.type === 'range') {
        const output = input.nextElementSibling;
        if (output?.tagName === 'OUTPUT') {
          output.textContent = input.value;
        }
      }
    });

    this.form.addEventListener('click', async (event) => {
      const aiButton = event.target.closest('[data-ai-action]');
      if (aiButton) {
        const action = aiButton.dataset.aiAction;
        if (action === 'toggle-key') {
          const input = this.form.querySelector('[data-key="aiReview.apiKey"]');
          if (input) {
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            aiButton.textContent = show ? '隐藏' : '显示';
          }
        } else if (action === 'fetch-models') {
          await this.fetchAiModels();
        } else if (action === 'test') {
          await this.testAiConfig();
        }
        return;
      }
      if (!event.target.closest('[data-action="clear-audio"]')) {
        return;
      }
      await this.clearAudio();
    });

    this.presetList.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-preset-action]');
      if (button) {
        const item = button.closest('[data-name]');
        const name = item?.dataset.name;
        if (!name) {
          return;
        }
        try {
          const action = button.dataset.presetAction;
          const result = await this.post('/api/presets', { action, name });
          this.presets = result.presets;
          if (action === 'apply') {
            await this.load();
          } else {
            if (action === 'default') {
              this.defaultPreset = name;
            } else if (action === 'delete' && this.defaultPreset === name) {
              this.defaultPreset = undefined;
            }
            this.renderPresets();
          }
          this.say('预设已更新', 'ok');
        } catch (error) {
          this.say(error instanceof Error ? error.message : String(error), 'error');
        }
        return;
      }
      if (event.target.id === 'preset-save') {
        const input = document.getElementById('preset-name');
        const name = input.value.trim();
        if (!name) {
          this.say('请先填写预设名称', 'error');
          return;
        }
        try {
          const result = await this.post('/api/presets', {
            action: 'save',
            name,
            policy: policyOf(this.settings),
          });
          this.presets = result.presets;
          input.value = '';
          this.renderPresets();
          this.say('预设已保存', 'ok');
        } catch (error) {
          this.say(error instanceof Error ? error.message : String(error), 'error');
        }
      }
    });

    document.getElementById('test-sound').addEventListener('click', () => {
      if (!this.settings) {
        this.say('设置尚未加载', 'error');
        return;
      }
      const played = playSound(this.settings.sound, {
        timeoutSeconds:
          this.settings.timeout.timeoutSeconds > 0
            ? this.settings.timeout.timeoutSeconds
            : 60,
        onCustomMissing: () =>
          this.say('自定义音频已丢失，已回退内置音', 'error'),
      });
      this.say(
        played ? '已播放测试音' : '当前浏览器不支持 WebAudio',
        played ? 'ok' : 'error',
      );
    });

    document.getElementById('rotate-key').addEventListener('click', async () => {
      if (!window.confirm('重新生成访问 key？已打开的页面会立即失效。')) {
        return;
      }
      try {
        await this.post('/api/key/rotate', {});
        this.say('已重新生成 key，请刷新页面并重新获取 ticket。', 'ok');
      } catch (error) {
        this.say(error instanceof Error ? error.message : String(error), 'error');
      }
    });

    document.getElementById('stop-daemon').addEventListener('click', async () => {
      if (!window.confirm('停止 daemon？存在待审批条目时会被拒绝。')) {
        return;
      }
      try {
        await this.post('/api/daemon/stop', {});
        this.say('daemon 已停止，可关闭此页面。', 'ok');
      } catch (error) {
        this.say(error instanceof Error ? error.message : String(error), 'error');
      }
    });
  }
}

if (typeof document !== 'undefined') {
  const page = new SettingsPage();
  page.bind();
  page.load().catch((error) => page.say(String(error), 'error'));
}
