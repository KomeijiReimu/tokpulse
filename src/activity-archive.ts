import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { ActivityEvent } from "./activity.js";

// Only immutable, normalized disk facts are packed. Live overlays, corrections
// and copies of a fact have their own identities and cannot inherit its slot.
const slot = Symbol("activity archive");
const pageSize = 256;
type Page = { values?: ActivityEvent[]; bytes?: Buffer; cache: Cache };
type Decoded = { page: Page; values: ActivityEvent[] };
type Cache = { current?: Decoded; previous?: Decoded; decodes: number };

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
      next = { page, values: JSON.parse(inflateRawSync(page.bytes!).toString("utf8")) };
      cache.decodes++;
    }
    cache.previous = cache.current;
    cache.current = next;
  }
  const event = (page.values ?? cache.current!.values)[index];
  if (!(slot in event)) Object.defineProperty(event, slot, { value: ref });
  return event;
}

/** One append page and two decoded pages per physical ledger. All consumers
 * share the same slots. Exact timings are already projected; clock ticks and
 * route changes do not decode history. Nothing is written back to the ledger. */
export class ActivityArchive {
  private readonly cache: Cache = { decodes: 0 };
  private page: Page = { values: [], cache: this.cache };
  readonly refs: ArchivedActivity[] = [];
  bytes = 0;
  get pageDecodes(): number { return this.cache.decodes; }

  append(events: readonly ActivityEvent[]): void {
    for (const event of events) {
      const ref = this.push(event);
      Object.defineProperty(event, slot, { value: ref, configurable: true });
    }
  }

  push(event: ActivityEvent): ArchivedActivity {
    const page = this.page;
    const ref = new ArchivedActivity(page, page.values!.length, event.kind === "parent" || !!event.parentSessionID);
    page.values!.push(event);
    this.refs.push(ref);
    if (page.values!.length === pageSize) {
      page.bytes = deflateRawSync(JSON.stringify(page.values), { level: 1 });
      this.bytes += page.bytes.length;
      page.values = undefined;
      this.page = { values: [], cache: this.cache };
    }
    return ref;
  }
}
