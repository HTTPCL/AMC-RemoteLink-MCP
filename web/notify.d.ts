export function builtinToneNames(): string[];
export function buildRepeatPlan(cfg: {
  times?: number;
  intervalMs?: number;
  loop?: boolean;
  timeoutSeconds?: number;
}): number[];
export function clampGain(gain: number): number;
export function saveCustomAudio(file: File): Promise<{ id: string; name: string }>;
export function loadCustomAudio(id: string): Promise<Blob | null>;
export function deleteCustomAudio(id: string): Promise<void>;
export function shouldBlinkTitle(
  cfg: { blinkTitle?: boolean },
  doc: { hidden?: boolean },
): boolean;
export function playSound(
  sound: unknown,
  options?: {
    context?: unknown;
    timeoutSeconds?: number;
    onCustomMissing?: (custom: unknown) => void;
  },
): boolean;
export function stopSound(): void;
export function sendNotification(
  item: { id?: string; title?: string } | null,
): Promise<boolean>;
export function startTitleBlink(intervalMs?: number): void;
export function stopTitleBlink(): void;
export function notifyApproval(
  item: unknown,
  settings: unknown,
  options?: { onCustomMissing?: (custom: unknown) => void },
): void;
