import { foldPortSearch } from "../shared/ports.ts";
import type { DiscoveryRecord, RecordKind } from "./copilotDiscovery.ts";

export type FocusEvidence = {
  records?: DiscoveryRecord[];
  recordKind?: RecordKind;
  hasMore: boolean;
  ambiguousContext?: boolean;
  unavailable?: boolean;
  rejected?: boolean;
  explicitSelection?: boolean;
  group?: string;
  batchSize?: number;
  related?: Pick<DiscoveryRecord, "id" | "kind">;
};
type Parent = NonNullable<FocusEvidence["related"]>;
type Candidates = {
  records: DiscoveryRecord[];
  truncated: boolean;
  ambiguousParent: boolean;
  parents: Map<string, Parent>;
};
const words = (text: string) => foldPortSearch(text).replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export class DiscoveryFocus {
  readonly records = new Map<string, DiscoveryRecord>();
  private readonly candidates = new Map<RecordKind, Candidates>();
  private readonly words: string;

  constructor(private readonly userText: string) {
    this.words = ` ${words(userText)} `;
  }

  applyBatch(entries: FocusEvidence[], current = true) {
    const found = new Map<RecordKind, Candidates>();
    const selected = new Set<RecordKind>();
    for (const entry of entries) {
      if (entry.rejected) continue;
      const records = entry.records ?? [];
      for (const record of records) this.records.set(record.id, record);
      if (!entry.recordKind) continue;
      const group = found.get(entry.recordKind) ?? { records: [], truncated: false, ambiguousParent: false, parents: new Map<string, Parent>() };
      for (const record of records) {
        if (group.records.some(item => item.id === record.id)) continue;
        group.records.push(record);
        if (entry.related) group.parents.set(record.id, entry.related);
      }
      group.truncated ||= entry.hasMore || Boolean(entry.unavailable) || (entry.batchSize ?? 1) > entries.length;
      group.ambiguousParent ||= Boolean(entry.ambiguousContext);
      found.set(entry.recordKind, group);
      if (entry.explicitSelection) selected.add(entry.recordKind);
    }
    for (const [kind, group] of found) {
      const previous = this.candidates.get(kind);
      const record = group.records[0];
      const narrowsAmbiguity = group.records.length === 1 && previous &&
        (previous.truncated || previous.records.length > 1 || previous.ambiguousParent) &&
        (previous.truncated || previous.records.some(item => item.id === record.id));
      // An exploratory read can narrow a search. Only the user's stated record
      // identity (or a stored explicit selection) resolves earlier ambiguity.
      if (narrowsAmbiguity && !selected.has(kind) && !(current && this.mentions(record))) continue;
      this.candidates.set(kind, group);
    }
  }

  loadHistory(entries: FocusEvidence[]) {
    // Entries arrive oldest first. Preserve parallel results as a single candidate set.
    let previous: string | undefined;
    let batch: FocusEvidence[] = [];
    for (const entry of entries) {
      if (!entry.group || entry.group !== previous) {
        this.applyBatch(batch, false);
        batch = [];
      }
      batch.push(entry);
      previous = entry.group;
    }
    this.applyBatch(batch, false);
  }

  private mentions(record: DiscoveryRecord) {
    const label = words(record.selectionLabel ?? record.label);
    return this.userText.includes(record.id) || (label.length >= 2 && this.words.includes(` ${label} `));
  }

  private namedCandidates(group: Candidates) {
    const ids = group.records.filter(record => this.userText.includes(record.id));
    if (ids.length || group.truncated) return ids;
    const named = group.records.filter(record => this.mentions(record));
    // A full legal name can contain another candidate's shorter name. Only a
    // separate mention of the shorter name makes both records choices.
    return named.filter(record => {
      const term = ` ${words(record.selectionLabel ?? record.label)} `;
      let remainder = this.words;
      for (const other of named) {
        const full = ` ${words(other.selectionLabel ?? other.label)} `;
        if (full.length > term.length && full.includes(term))
          remainder = remainder.replaceAll(full, " ");
      }
      return remainder.includes(term);
    });
  }

  choices(id: string) {
    const record = this.records.get(id);
    return (record && this.candidates.get(record.kind)?.records) || [];
  }

  explicitSelections() {
    return [...this.candidates.values()].flatMap(group => {
      if (group.ambiguousParent) return [];
      const named = this.namedCandidates(group);
      return named.length === 1 && this.target(named[0].id) ? named : [];
    });
  }

  target(id: string, seen = new Set<string>()): DiscoveryRecord | undefined {
    const record = this.records.get(id);
    const group = record && this.candidates.get(record.kind);
    if (!record || !group || group.ambiguousParent || seen.has(id) || !group.records.some(item => item.id === id)) return undefined;
    seen.add(id);
    const parent = group.parents.get(id);
    // If the parent is still in memory, its newest candidate set is authoritative.
    // A previously clear relationship can survive the normal history window.
    if (parent && this.candidates.has(parent.kind) && !this.target(parent.id, seen)) return undefined;
    const named = this.namedCandidates(group);
    if ((named.length === 1 && named[0].id === id) || (!group.truncated && group.records.length === 1)) return record;
    return undefined;
  }
}
