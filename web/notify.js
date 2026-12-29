const TONE_NAMES = ['default', 'chime', 'alarm'];
const TONE_FREQUENCIES = { default: 660, chime: 880, alarm: 440 };
const TONE_WAVES = { default: 'sine', chime: 'triangle', alarm: 'square' };
const MAX_POINTS = 100;
const FALLBACK_MS = 60_000;
const DB_NAME = 'amc-remotelink';
const STORE_NAME = 'audio';

let sharedContext = null;

export function builtinToneNames() {
  return [...TONE_NAMES];
}

export function buildRepeatPlan(cfg) {
  const intervalMs = Number.isFinite(cfg?.intervalMs) ? Math.max(0, cfg.intervalMs) : 0;
  const step = Math.max(1, intervalMs);
  const plan = [];

  if (cfg?.loop) {
    const durationMs =
      Number.isFinite(cfg.timeoutSeconds) && cfg.timeoutSeconds > 0
        ? cfg.timeoutSeconds * 1000
        : FALLBACK_MS;
    for (let at = 0; at < durationMs && plan.length < MAX_POINTS; at += step) {
      plan.push(at);
    }
    return plan;
  }

  const times = Number.isFinite(cfg?.times) ? Math.max(0, Math.floor(cfg.times)) : 0;
  for (let index = 0; index < times && plan.length < MAX_POINTS; index += 1) {
    plan.push(index * step);
  }
  return plan;
}

export function clampGain(gain) {
  if (!Number.isFinite(gain)) {
    return 0;
  }
  return Math.max(0, Math.min(1, gain));
}

export function shouldBlinkTitle(cfg, doc) {
  return Boolean(cfg?.blinkTitle && doc?.hidden);
}

function audioContext() {
  if (typeof window === 'undefined') {
    return null;
  }
  if (sharedContext) {
    return sharedContext;
  }
  const Ctor = window.AudioContext ?? window.webkitAudioContext;
  sharedContext = Ctor ? new Ctor() : null;
  return sharedContext;
}

function beep(context, tone, gainValue) {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = TONE_WAVES[tone] ?? TONE_WAVES.default;
  oscillator.frequency.value = TONE_FREQUENCIES[tone] ?? TONE_FREQUENCIES.default;
  const now = context.currentTime;
  gain.gain.setValueAtTime(Math.max(0.0001, gainValue), now);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
  oscillator.connect(gain).connect(context.destination);
  oscillator.start(now);
  oscillator.stop(now + 0.2);
}

function playBuffer(context, buffer, gainValue) {
  const source = context.createBufferSource();
  const gain = context.createGain();
  source.buffer = buffer;
  gain.gain.value = clampGain(gainValue);
  source.connect(gain).connect(context.destination);
  source.start();
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('无法打开 IndexedDB'));
  });
}

export async function saveCustomAudio(file) {
  const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({
        id,
        name: file.name,
        blob: file,
        createdAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('保存音频失败'));
    });
  } finally {
    db.close();
  }
  return { id, name: file.name };
}

export async function loadCustomAudio(id) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(id);
      request.onsuccess = () => resolve(request.result?.blob ?? null);
      request.onerror = () => reject(request.error ?? new Error('读取音频失败'));
    });
  } finally {
    db.close();
  }
}

export async function deleteCustomAudio(id) {
  if (!id) {
    return;
  }
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('删除音频失败'));
    });
  } finally {
    db.close();
  }
}

let soundTimers = new Set();
let loopTimer = null;
let soundSession = 0;

export function stopSound() {
  soundSession += 1;
  for (const timer of soundTimers) {
    clearTimeout(timer);
  }
  soundTimers.clear();
  if (loopTimer !== null) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
}

function scheduleSound(play, delay, session) {
  const timer = setTimeout(() => {
    soundTimers.delete(timer);
    if (session === soundSession) {
      play();
    }
  }, delay);
  soundTimers.add(timer);
}

export function playSound(sound, options = {}) {
  stopSound();
  const session = soundSession;
  const loop = Boolean(sound?.loop);
  const intervalMs = Number.isFinite(sound?.intervalMs)
    ? Math.max(100, sound.intervalMs)
    : 350;
  const plan = buildRepeatPlan({
    times: sound?.times ?? 1,
    intervalMs: sound?.intervalMs ?? 350,
    loop: false,
    timeoutSeconds: options.timeoutSeconds ?? 60,
  });
  if (!loop && plan.length === 0) {
    return false;
  }
  const context = options.context ?? audioContext();
  if (!context) {
    return false;
  }
  if (context.state === 'suspended') {
    try {
      context.resume();
    } catch {
    }
  }
  const gainValue = clampGain((sound?.volume ?? 0) / 100);

  const playRepeated = (play) => {
    if (session !== soundSession) {
      return;
    }
    if (loop) {
      play();
      loopTimer = setInterval(() => {
        if (session !== soundSession) {
          return;
        }
        try {
          play();
        } catch {
        }
      }, intervalMs);
      return;
    }
    for (const delay of plan) {
      scheduleSound(play, delay, session);
    }
  };

  const playBuiltin = () => playRepeated(() => beep(context, sound?.tone, gainValue));

  const customId = sound?.customAudio?.id;
  if (!customId) {
    playBuiltin();
    return true;
  }

  loadCustomAudio(customId)
    .then(async (blob) => {
      if (session !== soundSession) {
        return;
      }
      if (!blob) {
        options.onCustomMissing?.(sound.customAudio);
        playBuiltin();
        return;
      }
      const buffer = await context.decodeAudioData(await blob.arrayBuffer());
      if (session !== soundSession) {
        return;
      }
      playRepeated(() => playBuffer(context, buffer, gainValue));
    })
    .catch(() => {
      if (session !== soundSession) {
        return;
      }
      options.onCustomMissing?.(sound.customAudio);
      playBuiltin();
    });
  return true;
}

export async function sendNotification(item) {
  if (typeof Notification === 'undefined') {
    return false;
  }
  try {
    if (Notification.permission === 'default') {
      await Notification.requestPermission();
    }
    if (Notification.permission !== 'granted') {
      return false;
    }
    const ai = item?.aiReview;
    const suffix =
      ai && ai.status === 'flagged'
        ? '（AI 标记需人工确认）'
        : ai && ai.status === 'error'
          ? '（AI 审核失败）'
          : '';
    new Notification('AMC RemoteLink · 待审批', {
      body: `${item?.title ?? '有新的远程操作等待审批'}${suffix}`,
      tag: item?.id,
    });
    return true;
  } catch {
    return false;
  }
}

let blinkTimer = null;
let originalTitle = '';

export function startTitleBlink(intervalMs = 800) {
  if (typeof document === 'undefined' || blinkTimer) {
    return;
  }
  originalTitle = document.title;
  let flipped = false;
  blinkTimer = setInterval(() => {
    if (!document.hidden) {
      stopTitleBlink();
      return;
    }
    flipped = !flipped;
    document.title = flipped ? '⚠ 待审批' : originalTitle;
  }, intervalMs);
}

export function stopTitleBlink() {
  if (blinkTimer) {
    clearInterval(blinkTimer);
    blinkTimer = null;
  }
  if (typeof document !== 'undefined' && originalTitle) {
    document.title = originalTitle;
  }
}

export function notifyApproval(item, settings, options = {}) {
  if (typeof window === 'undefined') {
    return;
  }
  const sound = settings?.sound;
  if (sound?.enabled) {
    const timeoutSeconds = settings?.timeout?.timeoutSeconds;
    playSound(sound, {
      timeoutSeconds: timeoutSeconds > 0 ? timeoutSeconds : 60,
      onCustomMissing: options.onCustomMissing,
    });
  }

  const win = settings?.window;
  if (win?.desktopNotification) {
    sendNotification(item);
  }
  if (shouldBlinkTitle(win, document)) {
    startTitleBlink();
  }
  if (win?.focusWindow) {
    try {
      window.focus();
    } catch {
    }
  }
  if (win?.openTab) {
    const opened = window.open('/', '_blank');
    if (!opened) {
      try {
        window.alert('浏览器拦截了新标签，请手动打开审批台。');
      } catch {
      }
    }
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      stopTitleBlink();
    }
  });
}
