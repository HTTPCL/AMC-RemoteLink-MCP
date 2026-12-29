import type { PolicySettings, Settings } from '../src/settings/schema.js';

export interface SettingsField {
  key: string;
  label: string;
  control: 'toggle' | 'number' | 'range' | 'select' | 'file' | 'text' | 'password' | 'textarea';
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  placeholder?: string;
  rows?: number;
}

export function groupSettings(settings?: Settings): {
  hot: SettingsField[];
  restart: { key: string; label: string }[];
};
export function isDisabled(fieldKey: string, settings: Settings): boolean;
export function policyOf(settings: Settings): PolicySettings;
export function escapeHtml(value: unknown): string;
export function getValue(settings: Settings, key: string): unknown;
export function patchFor(key: string, value: unknown): Record<string, unknown>;
