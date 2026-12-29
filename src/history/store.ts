import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ApprovalItem } from '../model/approval.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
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

function isApprovalItem(value: unknown): value is ApprovalItem {
  return (
    isPlainObject(value) &&
    typeof value.id === 'string' &&
    isPlainObject(value.execution)
  );
}

const ACTIVE_APPROVAL = new Set<string>(['pending', 'not_processed']);

function isActive(item: ApprovalItem): boolean {
  return ACTIVE_APPROVAL.has(item.approvalStatus);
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

export class HistoryStore {
  private readonly file: string;
  private items: ApprovalItem[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string) {
    this.file = path.join(dir, 'history.json');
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
      let items: ApprovalItem[] = [];
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
        if (Array.isArray(parsed)) {
          const valid = parsed.filter(isApprovalItem);
          if (valid.length !== parsed.length) {
            process.stderr.write(
              `amc-remotelink: history.json 中 ${parsed.length - valid.length} 条非法条目已忽略\n`,
            );
          }
          items = clone(valid);
        } else {
          const backup = `${this.file}.corrupt-${Date.now()}`;
          fs.writeFileSync(backup, text, 'utf8');
          process.stderr.write(
            `amc-remotelink: history.json 损坏，已备份为 ${path.basename(backup)}，使用空历史重建\n`,
          );
        }
      }
      this.items = items;
      await this.persist();
    });
  }

  get(id: string): ApprovalItem | undefined {
    const found = this.items.find((item) => item.id === id);
    return found ? clone(found) : undefined;
  }

  list(): ApprovalItem[] {
    return clone(this.items);
  }

  async append(item: ApprovalItem): Promise<void> {
    return this.enqueue(async () => {
      this.items.unshift(clone(item));
      await this.persist();
    });
  }

  async update(id: string, patch: Partial<ApprovalItem>): Promise<void> {
    return this.enqueue(async () => {
      const index = this.items.findIndex((item) => item.id === id);
      if (index < 0) {
        return;
      }
      this.items[index] = deepMerge(this.items[index], patch);
      await this.persist();
    });
  }

  async prune(maxItems: number, dropOutput: boolean): Promise<void> {
    return this.enqueue(async () => {
      let changed = false;
      const active = this.items.filter(isActive);
      const settled = this.items.filter((item) => !isActive(item));
      const keepSettled = Math.max(0, maxItems - active.length);
      const keepIds = new Set(settled.slice(0, keepSettled).map((item) => item.id));
      if (this.items.length > active.length + keepSettled) {
        this.items = this.items.filter((item) => isActive(item) || keepIds.has(item.id));
        changed = true;
      }
      if (dropOutput) {
        for (const item of this.items) {
          if (item.execution.output !== null && item.executionStatus !== 'running') {
            item.execution.output = null;
            changed = true;
          }
        }
      }
      if (changed) {
        await this.persist();
      }
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      this.items = [];
      await this.persist();
    });
  }

  private serialize(): string {
    return JSON.stringify(this.items, null, 2);
  }

  private async persist(): Promise<void> {
    const text = this.serialize();
    if (fs.existsSync(this.file) && fs.readFileSync(this.file, 'utf8') === text) {
      return;
    }
    await atomicWrite(this.file, text);
  }
}
