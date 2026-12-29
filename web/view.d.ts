import type { ApprovalItem, ApprovalItemSummary, ApprovalStatus, AiReviewInfo } from '../src/model/approval.js';

export function escapeHtml(value: unknown): string;
export function resultLabel(status: ApprovalStatus | string): string;
export function sourceLabel(kind: string): string;
export function resultClass(status: ApprovalStatus | string): string;
export function aiReviewSummary(ai: AiReviewInfo | null | undefined): string;
export function shortId(id: string): string;
export function formatTime(ms: number | null | undefined): string;
export function renderQueue(
  state: {
    pending?: ApprovalItemSummary[];
    history?: ApprovalItemSummary[];
  },
  options?: {
    query?: string;
    terms?: { include: string[]; exclude: string[] };
    matchIds?: Set<string> | string[] | null;
    snippets?: Record<string, string> | null;
  },
): string;
export function originMeta(item: unknown): {
  location: string;
  host: string;
  agent: string;
  model: string;
  subagentModel: string;
} | null;
export function agentMeta(item: unknown): {
  location: string;
  model: string;
  role: string;
} | null;
export function renderDetail(
  item: ApprovalItem | ApprovalItemSummary,
  options?: {
    extendMax?: number;
    extendUsed?: number;
    highlight?: string[];
  },
): string;
