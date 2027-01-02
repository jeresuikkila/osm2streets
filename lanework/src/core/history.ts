// The edit session: loaded ways, their current tags, undo / redo and the change set. Pure (no DOM).
import { diffTags, sameTags, withTags } from "./tags";
import { pinKey, type HeightPin } from "./elevation";
import type { RawWay, Tags } from "./types";

export interface PinEdit {
  key: string;
  before: HeightPin | null;
  after: HeightPin | null;
}

/** One undo step: tag changes of ways and / or height pins set, moved or removed. */
export interface TagEdit {
  label: string;
  ways: { id: number; before: Tags; after: Tags }[];
  pins?: PinEdit[];
  /** steps with the same key coming one after another are one step (a drag) */
  merge?: string;
}

/** A step of the history as a list shows it. */
export interface HistoryStep {
  label: string;
  /** false: undone (a redo away) */
  done: boolean;
  ways: number[];
}

export interface WayChange {
  id: number;
  base: Tags;
  tags: Tags;
  set: Tags;
  remove: string[];
}

/** A draft as stored between visits: the net tag changes per way. */
export interface Draft {
  version: 1 | 2;
  source: string;
  ways: { id: number; base: Tags; tags: Tags }[];
  /** height pins (version 2) */
  pins?: HeightPin[];
  /**
   * What was uploaded to OSM from this draft, oldest first. Uploaded ways leave `ways` (their tags are OSM's now),
   * but a host's data may be days behind OSM: the record keeps them in the draft's patch until it catches up.
   */
  sent?: SentChangeset[];
}

/** One upload: the changeset and the tag diff of every way in it. */
export interface SentChangeset {
  changeset: number;
  /** ISO time of the upload */
  at: string;
  ways: { id: number; set: Tags; remove: string[] }[];
}

export class EditSession {
  private base = new Map<number, RawWay>();
  private current = new Map<number, Tags>();
  private pins = new Map<string, HeightPin>();
  private undoStack: TagEdit[] = [];
  private redoStack: TagEdit[] = [];
  private listeners = new Set<(changed: number[]) => void>();
  /** bumps on every change, for cheap memo keys */
  revision = 0;

  /** Ways loaded from the source; ways already loaded keep their edits. Returns the ids that are new. */
  addWays(ways: RawWay[]): RawWay[] {
    const added: RawWay[] = [];
    for (const w of ways) {
      if (this.base.has(w.id)) continue;
      this.base.set(w.id, w);
      added.push(w);
    }
    return added;
  }

  way(id: number): RawWay | undefined {
    return this.base.get(id);
  }

  tagsOf = (id: number): Tags | undefined => this.current.get(id) ?? this.base.get(id)?.tags;

  isEdited(id: number): boolean {
    return this.current.has(id);
  }

  editedIds(): number[] {
    return [...this.current.keys()];
  }

  onChange(fn: (changed: number[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ids: number[]) {
    this.revision++;
    for (const fn of this.listeners) fn(ids);
  }

  private setTags(id: number, tags: Tags) {
    const b = this.base.get(id);
    if (!b) return;
    if (sameTags(b.tags, tags)) this.current.delete(id);
    else this.current.set(id, tags);
  }

  // ---- height pins

  pinAt = (key: string): HeightPin | undefined => this.pins.get(key);

  pinList(): HeightPin[] {
    return [...this.pins.values()];
  }

  private putPin(key: string, pin: HeightPin | null) {
    if (pin) this.pins.set(key, pin);
    else this.pins.delete(key);
  }

  /**
   * Sets (or with null removes) height pins, one undo step. With `merge`, a step right after one of the same key
   * joins it: a drag is one step however many times it moved. `seal()` ends the run.
   */
  applyPins(label: string, changes: { key: string; pin: HeightPin | null }[], merge?: string): boolean {
    const edits: PinEdit[] = [];
    for (const c of changes) {
      const before = this.pins.get(c.key) ?? null;
      if (before === c.pin || (before && c.pin && before.z === c.pin.z && before.way === c.pin.way)) continue;
      edits.push({ key: c.key, before, after: c.pin });
    }
    if (!edits.length) return false;
    const top = this.undoStack[this.undoStack.length - 1];
    if (merge && top?.merge === merge && top.pins) {
      for (const e of edits) {
        const prev = top.pins.find((p) => p.key === e.key);
        if (prev) prev.after = e.after;
        else top.pins.push(e);
      }
    } else {
      this.undoStack.push({ label, ways: [], pins: edits, merge });
      this.redoStack = [];
    }
    for (const e of edits) this.putPin(e.key, e.after);
    this.emit(this.pinWays(edits));
    return true;
  }

  /** Ends a run of merged steps: the next one is its own undo step. */
  seal() {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top) delete top.merge;
  }

  /** Forget every undo and redo step (another project was opened: its edits are where it starts from). */
  clearHistory() {
    this.undoStack = [];
    this.redoStack = [];
    this.revision++;
  }

  private pinWays(edits: PinEdit[] | undefined): number[] {
    const ids = new Set<number>();
    for (const e of edits ?? []) {
      if (e.before) ids.add(e.before.way);
      if (e.after) ids.add(e.after.way);
    }
    return [...ids];
  }

  /** Applies tag changes to ways (one undo step). Ways whose tags do not change are left out. */
  apply(label: string, ids: number[], changes: (tags: Tags, id: number) => Record<string, string | null>): boolean {
    const edit: TagEdit = { label, ways: [] };
    for (const id of ids) {
      const before = this.tagsOf(id);
      if (!before) continue;
      const after = withTags(before, changes(before, id));
      if (after === before || sameTags(before, after)) continue;
      edit.ways.push({ id, before, after });
    }
    if (!edit.ways.length) return false;
    for (const w of edit.ways) this.setTags(w.id, w.after);
    this.undoStack.push(edit);
    this.redoStack = [];
    this.emit(edit.ways.map((w) => w.id));
    return true;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }
  canRedo() {
    return this.redoStack.length > 0;
  }
  undoLabel() {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }
  redoLabel() {
    return this.redoStack[this.redoStack.length - 1]?.label;
  }

  undo(): number[] {
    const e = this.undoStack.pop();
    if (!e) return [];
    delete e.merge;
    for (const w of e.ways) this.setTags(w.id, w.before);
    for (const p of e.pins ?? []) this.putPin(p.key, p.before);
    this.redoStack.push(e);
    const ids = [...e.ways.map((w) => w.id), ...this.pinWays(e.pins)];
    this.emit(ids);
    return ids;
  }

  redo(): number[] {
    const e = this.redoStack.pop();
    if (!e) return [];
    for (const w of e.ways) this.setTags(w.id, w.after);
    for (const p of e.pins ?? []) this.putPin(p.key, p.after);
    this.undoStack.push(e);
    const ids = [...e.ways.map((w) => w.id), ...this.pinWays(e.pins)];
    this.emit(ids);
    return ids;
  }

  /** Every step, oldest first: the done ones, then the undone ones a redo brings back. */
  history(): HistoryStep[] {
    const step = (e: TagEdit, done: boolean): HistoryStep => ({ label: e.label, done, ways: [...e.ways.map((w) => w.id), ...this.pinWays(e.pins)] });
    return [...this.undoStack.map((e) => step(e, true)), ...[...this.redoStack].reverse().map((e) => step(e, false))];
  }

  /** Undoes or redoes until exactly `done` steps are applied (a click in the history list). */
  jumpTo(done: number) {
    this.seal();
    while (this.undoStack.length > done && this.undoStack.length) this.undo();
    while (this.undoStack.length < done && this.redoStack.length) this.redo();
  }

  /** Puts ways back to their loaded tags (one undo step). */
  revert(ids: number[]): boolean {
    return this.apply("Revert", ids, (tags, id) => {
      const base = this.base.get(id)?.tags ?? tags;
      const out: Record<string, string | null> = {};
      for (const k of Object.keys(tags)) if (!(k in base)) out[k] = null;
      for (const [k, v] of Object.entries(base)) out[k] = v;
      return out;
    });
  }

  /**
   * Makes the current tags of these ways their loaded tags (they were uploaded): they leave the change set. Undo
   * steps that touch them are dropped, as undoing them would now be a new edit of what is in OSM.
   */
  commit(ids: number[]) {
    const set = new Set(ids);
    for (const id of ids) {
      const b = this.base.get(id);
      const t = this.current.get(id);
      if (!b || !t) continue;
      this.base.set(id, { ...b, tags: t });
      this.current.delete(id);
    }
    const keep = (e: TagEdit) => !e.ways.some((w) => set.has(w.id));
    this.undoStack = this.undoStack.filter(keep);
    this.redoStack = this.redoStack.filter(keep);
    this.emit(ids);
  }

  changes(): WayChange[] {
    const out: WayChange[] = [];
    for (const [id, tags] of this.current) {
      const base = this.base.get(id)!.tags;
      out.push({ id, base, tags, ...diffTags(base, tags) });
    }
    return out.sort((a, b) => a.id - b.id);
  }

  draft(source: string): Draft {
    return { version: 2, source, ways: this.changes().map((c) => ({ id: c.id, base: c.base, tags: c.tags })), pins: this.pinList() };
  }

  /** A stored draft's pins on ways loaded so far (not an undo step). Returns the ways they are on. */
  restorePins(pins: HeightPin[]): number[] {
    const ids: number[] = [];
    for (const p of pins) {
      const key = pinKey(p);
      if (this.pins.has(key) || !this.base.has(p.way)) continue;
      this.pins.set(key, p);
      ids.push(p.way);
    }
    if (ids.length) this.emit(ids);
    return ids;
  }

  /**
   * A stored draft's edits, for the ways loaded so far. A way whose loaded tags differ from the draft's base (the
   * data was rebuilt) keeps only the draft's own changes, applied on the new tags. Returns ids applied.
   */
  restore(draft: Draft): number[] {
    const applied: number[] = [];
    for (const d of draft.ways) {
      const b = this.base.get(d.id);
      if (!b || this.current.has(d.id)) continue;
      const { set, remove } = diffTags(d.base, d.tags);
      const changes: Record<string, string | null> = { ...set };
      for (const k of remove) changes[k] = null;
      const after = withTags(b.tags, changes);
      if (after === b.tags) continue;
      this.setTags(d.id, after);
      applied.push(d.id);
    }
    if (applied.length) this.emit(applied);
    return applied;
  }
}
