import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULTS,
  type DeepPartial,
  type PolicySettings,
  type Preset,
  type Settings,
} from './schema.js';

interface SettingsFile extends Settings {
  key: string;
  presets: Preset[];
  defaultPreset?: string;
}

const POLICY_KEYS = [
  'sound',
  'window',
  'timeout',
  'agent',
  'exec',
  'appearance',
  'history',
  'browser',
  'opencode',
  'log',
] as const;

const SECTIONS: Record<string, readonly string[]> = {
  sound: ['enabled', 'tone', 'customAudio', 'volume', 'times', 'intervalMs', 'loop'],
  window: ['desktopNotification', 'focusWindow', 'blinkTitle', 'openTab'],
  timeout: ['timeoutSeconds', 'timeoutAction', 'timeoutWarnSeconds'],
  agent: ['agentWaitSeconds', 'extendSeconds', 'extendMax'],
  exec: ['commandTimeoutSeconds', 'outputLimitBytes', 'batchContinueOnFailure'],
  appearance: ['theme'],
  history: ['maxItems', 'dropOutput'],
  browser: [
    'enabled',
    'mode',
    'userDataDir',
    'managedExecutable',
    'readRequiresApproval',
    'autoAcceptConsent',
    'actionTimeoutSeconds',
  ],
  opencode: ['binary', 'defaultModel', 'defaultAgent', 'timeoutSeconds', 'outputLimitBytes'],
  log: ['level', 'maxFiles'],
  service: ['port', 'autostart'],
  aiReview: ['enabled', 'baseUrl', 'apiKey', 'model', 'timeoutSeconds', 'rules'],
};

const NUMBER_RULES: Record<string, { min?: number; max?: number; exclusiveMin?: boolean; integer?: boolean }> = {
  'sound.volume': { min: 0, max: 100 },
  'sound.times': { min: 1 },
  'sound.intervalMs': { min: 0 },
  'timeout.timeoutSeconds': { min: 0 },
  'timeout.timeoutWarnSeconds': {},
  'agent.agentWaitSeconds': { min: 60 },
  'agent.extendSeconds': { min: 0 },
  'agent.extendMax': { min: 0 },
  'exec.commandTimeoutSeconds': { min: 0, exclusiveMin: true },
  'exec.outputLimitBytes': { min: 0, exclusiveMin: true },
  'service.port': { min: 1, max: 65535, integer: true },
  'history.maxItems': { min: 1 },
  'browser.actionTimeoutSeconds': { min: 1, max: 3600, integer: true },
  'opencode.timeoutSeconds': { min: 10, max: 86400, integer: true },
  'opencode.outputLimitBytes': { min: 1024, max: 16 * 1024 * 1024, integer: true },
  'log.maxFiles': { min: 2, max: 200, integer: true },
  'aiReview.timeoutSeconds': { min: 1, max: 300, integer: true },
};

const BOOLEAN_FIELDS = new Set([
  'sound.enabled',
  'sound.loop',
  'window.desktopNotification',
  'window.focusWindow',
  'window.blinkTitle',
  'window.openTab',
  'exec.batchContinueOnFailure',
  'history.dropOutput',
  'service.autostart',
  'browser.enabled',
  'browser.readRequiresApproval',
  'browser.autoAcceptConsent',
  'aiReview.enabled',
]);

const ENUM_FIELDS: Record<string, readonly string[]> = {
  'timeout.timeoutAction': ['auto-allow', 'auto-deny'],
  'appearance.theme': ['dark', 'light'],
  'browser.mode': ['attach', 'managed'],
  'log.level': ['debug', 'info', 'warn', 'error'],
};

const KNOWN_TOP_KEYS = new Set<string>([...POLICY_KEYS, 'service', 'aiReview', 'key', 'presets', 'defaultPreset']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(detail: string): Error {
  return new Error(`invalid settings: ${detail}`);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function warnInvalid(key: string, detail: string): void {
  process.stderr.write(`amc-remotelink: settings.json 中 ${key} 非法（${detail}），已回退默认值\n`);
}

function validateField(key: string, value: unknown): void {
  if (key === 'sound.customAudio') {
    if (value === null) {
      return;
    }
    if (isPlainObject(value) && typeof value.id === 'string' && typeof value.name === 'string') {
      return;
    }
    throw invalid(`${key} must be null or {id,name}`);
  }
  if (key === 'browser.userDataDir' || key === 'browser.managedExecutable') {
    if (typeof value !== 'string') {
      throw invalid(`${key} must be a string`);
    }
    if (/[\r\n\u0000]/.test(value)) {
      throw invalid(`${key} must not contain newline`);
    }
    if (value.length > 500) {
      throw invalid(`${key} must be <= 500 characters`);
    }
    return;
  }
  if (
    key === 'aiReview.baseUrl' ||
    key === 'aiReview.apiKey' ||
    key === 'aiReview.model' ||
    key === 'aiReview.rules'
  ) {
    if (typeof value !== 'string') {
      throw invalid(`${key} must be a string`);
    }
    if (key === 'aiReview.rules') {
      if (/[\u0000]/.test(value)) {
        throw invalid(`${key} must not contain NUL`);
      }
      if (value.length > 4000) {
        throw invalid(`${key} must be <= 4000 characters`);
      }
      return;
    }
    if (/[\r\n\u0000]/.test(value)) {
      throw invalid(`${key} must not contain newline`);
    }
    const limit = key === 'aiReview.model' ? 200 : 500;
    if (value.length > limit) {
      throw invalid(`${key} must be <= ${limit} characters`);
    }
    if (key === 'aiReview.baseUrl' && value.length > 0 && !/^https?:\/\//i.test(value)) {
      throw invalid('aiReview.baseUrl must start with http:// or https://');
    }
    return;
  }
  if (value === null || value === undefined) {
    throw invalid(`${key} must not be null`);
  }
  const rule = NUMBER_RULES[key];
  if (rule) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalid(`${key} must be a number`);
    }
    if (rule.exclusiveMin ? value <= rule.min! : rule.min !== undefined && value < rule.min) {
      throw invalid(`${key} must be ${rule.exclusiveMin ? '>' : '>='} ${rule.min}`);
    }
    if (rule.max !== undefined && value > rule.max) {
      throw invalid(`${key} must be <= ${rule.max}`);
    }
    if (rule.integer && !Number.isInteger(value)) {
      throw invalid(`${key} must be an integer`);
    }
    return;
  }
  if (BOOLEAN_FIELDS.has(key)) {
    if (typeof value !== 'boolean') {
      throw invalid(`${key} must be a boolean`);
    }
    return;
  }
  const allowed = ENUM_FIELDS[key];
  if (allowed) {
    if (typeof value !== 'string' || !allowed.includes(value)) {
      throw invalid(`${key} must be one of ${allowed.join('|')}`);
    }
    return;
  }
  if (key === 'sound.tone') {
    if (typeof value !== 'string') {
      throw invalid(`${key} must be a string`);
    }
  }
}

function validatePatch(patch: unknown): void {
  if (!isPlainObject(patch)) {
    throw invalid('patch must be an object');
  }
  for (const [section, value] of Object.entries(patch)) {
    const fields = SECTIONS[section];
    if (!fields) {
      throw invalid(`unknown key "${section}"`);
    }
    if (value === undefined) {
      continue;
    }
    if (!isPlainObject(value)) {
      throw invalid(`"${section}" must be an object`);
    }
    for (const [field, fieldValue] of Object.entries(value)) {
      if (!fields.includes(field)) {
        throw invalid(`unknown key "${section}.${field}"`);
      }
      if (fieldValue === undefined) {
        continue;
      }
      validateField(`${section}.${field}`, fieldValue);
    }
  }
}

function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(patch)) {
    return clone(base);
  }
  const out = clone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      continue;
    }
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out as T;
}

function pickSettings(raw: unknown): DeepPartial<Settings> {
  if (!isPlainObject(raw)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const key of [...POLICY_KEYS, 'service', 'aiReview']) {
    if (key in raw) {
      out[key] = raw[key];
    }
  }
  return out as DeepPartial<Settings>;
}

function pickExtras(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_TOP_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function toPolicy(raw: unknown): PolicySettings {
  const src = isPlainObject(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  for (const key of POLICY_KEYS) {
    out[key] = deepMerge((DEFAULTS as Record<string, unknown>)[key], src[key]);
  }
  return out as unknown as PolicySettings;
}

function sanitizePolicy(raw: unknown): PolicySettings {
  const out = toPolicy(raw);
  const target = out as unknown as Record<string, Record<string, unknown>>;
  for (const section of POLICY_KEYS) {
    const defaults = (DEFAULTS as unknown as Record<string, Record<string, unknown>>)[section];
    const value = target[section] ?? {};
    for (const field of Object.keys(value)) {
      if (!(field in defaults)) {
        delete value[field];
      }
    }
    for (const field of Object.keys(defaults)) {
      if (!(field in value)) {
        value[field] = clone(defaults[field]);
        continue;
      }
      try {
        validateField(`${section}.${field}`, value[field]);
      } catch (error) {
        warnInvalid(`${section}.${field}`, (error as Error).message);
        value[field] = clone(defaults[field]);
      }
    }
    target[section] = value;
  }
  return out;
}

function normalizePolicy<T extends PolicySettings>(policy: T): T {
  policy.sound.volume = Math.round(Math.max(0, Math.min(100, policy.sound.volume)));
  if (policy.timeout.timeoutSeconds > 0) {
    policy.timeout.timeoutWarnSeconds = Math.max(
      0,
      Math.min(policy.timeout.timeoutWarnSeconds, policy.timeout.timeoutSeconds),
    );
  }
  return policy;
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.promises.open(tmp, 'w');
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await fs.promises.rename(tmp, file);
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export class SettingsStore {
  private readonly file: string;
  private settings: Settings = clone(DEFAULTS);
  private key = '';
  private presets: Preset[] = [];
  private defaultPreset?: string;
  private extras: Record<string, unknown> = {};
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {
    this.file = path.join(dir, 'settings.json');
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async load(): Promise<void> {
    return this.enqueue(async () => {
      fs.mkdirSync(this.dir, { recursive: true });
      let raw: Partial<SettingsFile> | null = null;
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        try {
          const parsed: unknown = JSON.parse(text);
          raw = isPlainObject(parsed) ? (parsed as Partial<SettingsFile>) : null;
        } catch {
          const backup = `${this.file}.corrupt-${Date.now()}`;
          fs.writeFileSync(backup, text, 'utf8');
          process.stderr.write(
            `amc-remotelink: settings.json 损坏，已备份为 ${path.basename(backup)}，使用默认设置重建\n`,
          );
          raw = null;
        }
      }
      const picked = pickSettings(raw) as Record<string, unknown>;
      const settings = normalizePolicy(sanitizePolicy(picked) as unknown as Settings);
      const serviceSrc = isPlainObject(picked.service) ? picked.service : {};
      const service: Record<string, unknown> = {};
      for (const field of Object.keys(DEFAULTS.service)) {
        const fallback = (DEFAULTS.service as unknown as Record<string, unknown>)[field];
        const value = field in serviceSrc ? serviceSrc[field] : clone(fallback);
        try {
          validateField(`service.${field}`, value);
          service[field] = value;
        } catch (error) {
          warnInvalid(`service.${field}`, (error as Error).message);
          service[field] = clone(fallback);
        }
      }
      (settings as unknown as Record<string, unknown>).service = service;
      const aiSrc = isPlainObject(picked.aiReview) ? picked.aiReview : {};
      const aiReview: Record<string, unknown> = {};
      for (const field of Object.keys(DEFAULTS.aiReview)) {
        const fallback = (DEFAULTS.aiReview as unknown as Record<string, unknown>)[field];
        const value = field in aiSrc ? aiSrc[field] : clone(fallback);
        try {
          validateField(`aiReview.${field}`, value);
          aiReview[field] = value;
        } catch (error) {
          warnInvalid(`aiReview.${field}`, (error as Error).message);
          aiReview[field] = clone(fallback);
        }
      }
      (settings as unknown as Record<string, unknown>).aiReview = aiReview;
      if (settings.timeout.timeoutSeconds > settings.agent.agentWaitSeconds) {
        warnInvalid('timeout.timeoutSeconds', '大于 agent.agentWaitSeconds');
        settings.timeout.timeoutSeconds = Math.min(
          DEFAULTS.timeout.timeoutSeconds,
          settings.agent.agentWaitSeconds,
        );
        settings.timeout.timeoutWarnSeconds = Math.min(
          settings.timeout.timeoutWarnSeconds,
          settings.timeout.timeoutSeconds,
        );
      }
      normalizePolicy(settings);
      const key =
        typeof raw?.key === 'string' && raw.key.length > 0
          ? raw.key
          : crypto.randomBytes(32).toString('hex');
      const presets: Preset[] = [];
      const seen = new Set<string>();
      for (const entry of Array.isArray(raw?.presets) ? raw.presets : []) {
        if (!isPlainObject(entry) || typeof entry.name !== 'string') {
          continue;
        }
        const name = entry.name.trim();
        if (name.length === 0 || name.length > 100 || seen.has(name)) {
          continue;
        }
        seen.add(name);
        presets.push({ name, policy: sanitizePolicy(entry.policy) });
      }
      const defaultPreset =
        typeof raw?.defaultPreset === 'string' && seen.has(raw.defaultPreset)
          ? raw.defaultPreset
          : undefined;
      this.extras = pickExtras(raw);
      await this.write({ settings, key, presets, defaultPreset: defaultPreset ?? null });
      this.settings = settings;
      this.key = key;
      this.presets = presets;
      this.defaultPreset = defaultPreset;
    });
  }

  get(): Settings {
    return clone(this.settings);
  }

  getKey(): string {
    return this.key;
  }

  async rotateKey(): Promise<string> {
    return this.enqueue(async () => {
      const key = crypto.randomBytes(32).toString('hex');
      await this.write({ key });
      this.key = key;
      return key;
    });
  }

  listPresets(): Preset[] {
    return clone(this.presets);
  }

  getDefaultPreset(): string | undefined {
    return this.defaultPreset;
  }

  async savePreset(name: string, policy: PolicySettings): Promise<void> {
    return this.enqueue(async () => {
      const trimmed = name.trim();
      if (trimmed.length === 0 || trimmed.length > 100) {
        throw new Error('preset name must be 1..100 characters');
      }
      const entry: Preset = { name: trimmed, policy: sanitizePolicy(policy) };
      const presets = clone(this.presets);
      const index = presets.findIndex((p) => p.name === trimmed);
      if (index >= 0) {
        presets[index] = entry;
      } else {
        presets.push(entry);
      }
      await this.write({ presets });
      this.presets = presets;
    });
  }

  async deletePreset(name: string): Promise<void> {
    return this.enqueue(async () => {
      const presets = this.presets.filter((p) => p.name !== name);
      const defaultPreset = this.defaultPreset === name ? undefined : this.defaultPreset;
      await this.write({ presets, defaultPreset: defaultPreset ?? null });
      this.presets = presets;
      this.defaultPreset = defaultPreset;
    });
  }

  async applyPreset(name: string): Promise<{ applied: 'hot' }> {
    const preset = this.presets.find((p) => p.name === name);
    if (!preset) {
      throw new Error(`preset not found: ${name}`);
    }
    await this.update(preset.policy);
    return { applied: 'hot' };
  }

  async setDefaultPreset(name: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.presets.some((p) => p.name === name)) {
        throw new Error(`preset not found: ${name}`);
      }
      await this.write({ defaultPreset: name });
      this.defaultPreset = name;
    });
  }

  async update(patch: DeepPartial<Settings>): Promise<{ applied: 'hot' | 'restart' }> {
    return this.enqueue(async () => {
      validatePatch(patch);
      const merged = deepMerge(this.settings, patch);
      const timeoutSeconds = merged.timeout.timeoutSeconds;
      if (timeoutSeconds > 0 && timeoutSeconds > merged.agent.agentWaitSeconds) {
        throw invalid(
          `timeoutSeconds(${timeoutSeconds}) > agentWaitSeconds(${merged.agent.agentWaitSeconds})`,
        );
      }
      normalizePolicy(merged);
      await this.write({ settings: merged });
      const restart =
        merged.service.port !== this.settings.service.port ||
        merged.service.autostart !== this.settings.service.autostart;
      this.settings = merged;
      return { applied: restart ? 'restart' : 'hot' };
    });
  }

  private async write(next: {
    settings?: Settings;
    key?: string;
    presets?: Preset[];
    defaultPreset?: string | null;
  }): Promise<void> {
    const settings = next.settings ?? this.settings;
    const key = next.key ?? this.key;
    const presets = next.presets ?? this.presets;
    const defaultPreset =
      next.defaultPreset === undefined ? this.defaultPreset : next.defaultPreset ?? undefined;
    const data: SettingsFile = {
      ...clone(settings),
      ...clone(this.extras),
      key,
      presets: clone(presets),
      ...(defaultPreset !== undefined ? { defaultPreset } : {}),
    };
    const text = JSON.stringify(data, null, 2);
    if (fs.existsSync(this.file) && fs.readFileSync(this.file, 'utf8') === text) {
      return;
    }
    await atomicWrite(this.file, text);
  }
}
