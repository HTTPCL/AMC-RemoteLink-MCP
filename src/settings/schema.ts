export type DeepPartial<T> = { [K in keyof T]?: DeepPartial<T[K]> };

export type PolicySettings = {
  sound: {
    enabled: boolean;
    tone: string;
    customAudio: { id: string; name: string } | null;
    volume: number;
    times: number;
    intervalMs: number;
    loop: boolean;
  };
  window: {
    desktopNotification: boolean;
    focusWindow: boolean;
    blinkTitle: boolean;
    openTab: boolean;
  };
  timeout: {
    timeoutSeconds: number;
    timeoutAction: 'auto-allow' | 'auto-deny';
    timeoutWarnSeconds: number;
  };
  agent: {
    agentWaitSeconds: number;
    extendSeconds: number;
    extendMax: number;
  };
  exec: {
    commandTimeoutSeconds: number;
    outputLimitBytes: number;
    batchContinueOnFailure: boolean;
  };
  appearance: { theme: 'dark' | 'light' };
  history: { maxItems: number; dropOutput: boolean };
  browser: {
    enabled: boolean;
    mode: 'attach' | 'managed';
    userDataDir: string;
    managedExecutable: string;
    readRequiresApproval: boolean;
    autoAcceptConsent: boolean;
    actionTimeoutSeconds: number;
  };
  opencode: {
    binary: string;
    defaultModel: string;
    defaultAgent: string;
    timeoutSeconds: number;
    outputLimitBytes: number;
  };
  log: {
    level: 'debug' | 'info' | 'warn' | 'error';
    maxFiles: number;
  };
};

export type ServiceSettings = { port: number; autostart: boolean };

export type AiReviewSettings = {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutSeconds: number;
  rules: string;
};

export type Settings = PolicySettings & {
  service: ServiceSettings;
  aiReview: AiReviewSettings;
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const DEFAULTS: Settings = deepFreeze({
  sound: {
    enabled: true,
    tone: 'default',
    customAudio: null,
    volume: 60,
    times: 3,
    intervalMs: 350,
    loop: false,
  },
  window: {
    desktopNotification: true,
    focusWindow: true,
    blinkTitle: true,
    openTab: false,
  },
  timeout: {
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    timeoutWarnSeconds: 10,
  },
  agent: {
    agentWaitSeconds: 60,
    extendSeconds: 30,
    extendMax: 3,
  },
  exec: {
    commandTimeoutSeconds: 120,
    outputLimitBytes: 262144,
    batchContinueOnFailure: false,
  },
  appearance: { theme: 'dark' },
  history: { maxItems: 200, dropOutput: false },
  browser: {
    enabled: true,
    mode: 'managed',
    userDataDir: '',
    managedExecutable: '',
    readRequiresApproval: false,
    autoAcceptConsent: true,
    actionTimeoutSeconds: 60,
  },
  opencode: {
    binary: '',
    defaultModel: 'oc/deepseek-flash',
    defaultAgent: 'build',
    timeoutSeconds: 900,
    outputLimitBytes: 262144,
  },
  log: {
    level: 'info',
    maxFiles: 20,
  },
  service: { port: 45917, autostart: false },
  aiReview: {
    enabled: false,
    baseUrl: '',
    apiKey: '',
    model: '',
    timeoutSeconds: 30,
    rules: '',
  },
});

export type Preset = { name: string; policy: PolicySettings };

export function isRestartRequired(patch: DeepPartial<Settings>): boolean {
  return patch.service?.port !== undefined || patch.service?.autostart !== undefined;
}
