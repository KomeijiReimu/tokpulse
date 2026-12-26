import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { ActivityEvent } from "./activity.js";

// Only immutable, normalized disk facts are packed. Live overlays, corrections
// and copies of a fact have their own identities and cannot inherit its slot.
const slot = Symbol("activity archive");
const pageSize = 256;
type Page = { values?: ActivityEvent[]; bytes?: Uint8Array; cache: Cache };
type Decoded = { page: Page; values: ActivityEvent[] };
type Cache = { current?: Decoded; previous?: Decoded; decodes: number };

// These bytes never leave this process. Use the host's native codec when
// available, and retain the portable reader for Node and older Bun hosts.
const bun = (globalThis as typeof globalThis & { Bun?: {
  zstdCompressSync(input: string, options: { level: number }): Uint8Array;
  zstdDecompressSync(input: Uint8Array): Uint8Array;
} }).Bun;
const native = typeof bun?.zstdCompressSync === "function" && typeof bun.zstdDecompressSync === "function" ? bun : undefined;
const decoder = new TextDecoder();

class ArchivedActivity {
  constructor(readonly page: Page, readonly index: number, readonly parent: boolean) {}
}
export type ActivityRef = ActivityEvent | ArchivedActivity;

export function activityRef(event: ActivityEvent): ActivityRef {
  return (event as ActivityEvent & { [slot]?: ArchivedActivity })[slot] ?? event;
}

export function* parentFacts(refs: readonly ActivityRef[]): Iterable<ActivityEvent> {
  for (const ref of refs) if (!(ref instanceof ArchivedActivity) || ref.parent) yield activityValue(ref);
}

export function activityValue(ref: ActivityRef): ActivityEvent {
  if (!(ref instanceof ArchivedActivity)) return ref;
  const { page, index } = ref, { cache } = page;
  if (!page.values && cache.current?.page !== page) {
    // A replayed block alternates between its scan page and its first receipt.
    // Keep both so exact duplicate checks don't re-inflate two pages per fact.
    let next = cache.previous;
    if (next?.page !== page) {
      const bytes = native ? native.zstdDecompressSync(page.bytes!) : inflateRawSync(page.bytes!);
      next = { page, values: JSON.parse(decoder.decode(bytes)) };
      cache.decodes++;
    }
    cache.previous = cache.current;
    cache.current = next;
  }
  const event = (page.values ?? cache.current!.values)[index];
  if (!(slot in event)) Object.defineProperty(event, slot, { value: ref });
  return event;
}

/** Ancestry and timing have independent cursors. Keep parent-only pages
 * separate so sparse links cannot pull in every tool invocation. All consumers
 * share the same slots. Exact timings are already projected; clock ticks and
 * route changes do not decode history. Nothing is written back to the ledger. */
export class ActivityArchive {
  private readonly cache: Cache = { decodes: 0 };
  private readonly parents: Cache = { decodes: 0 };
  private page: Page = { values: [], cache: this.cache };
  private parentPage: Page = { values: [], cache: this.parents };
  readonly refs: ArchivedActivity[] = [];
  bytes = 0;
  get pageDecodes(): number { return this.cache.decodes + this.parents.decodes; }

  append(events: readonly ActivityEvent[]): void {
    for (const event of events) {
      const ref = this.push(event);
      Object.defineProperty(event, slot, { value: ref, configurable: true });
    }
  }

  push(event: ActivityEvent): ArchivedActivity {
    const parent = event.kind === "parent" || !!event.parentSessionID;
    const page = parent ? this.parentPage : this.page;
    const ref = new ArchivedActivity(page, page.values!.length, parent);
    page.values!.push(event);
    this.refs.push(ref);
    if (page.values!.length === pageSize) {
      const text = JSON.stringify(page.values);
      page.bytes = native ? native.zstdCompressSync(text, { level: 1 }) : deflateRawSync(text, { level: 1 });
      this.bytes += page.bytes.length;
      page.values = undefined;
      if (parent) this.parentPage = { values: [], cache: this.parents };
      else this.page = { values: [], cache: this.cache };
    }
    return ref;
  }
}
