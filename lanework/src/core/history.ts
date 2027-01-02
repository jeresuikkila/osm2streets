// The edit session: loaded ways, their current tags, undo / redo and the change set. Pure (no DOM).
import { diffTags, sameTags, withTags } from "./tags";
import type { RawWay, Tags } from "./types";

export interface TagEdit {
  label: string;
  ways: { id: number; before: Tags; after: Tags }[];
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
  version: 1;
  source: string;
  ways: { id: number; base: Tags; tags: Tags }[];
}

export class EditSession {
  private base = new Map<number, RawWay>();
  private current = new Map<number, Tags>();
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
    for (const w of e.ways) this.setTags(w.id, w.before);
    this.redoStack.push(e);
    const ids = e.ways.map((w) => w.id);
    this.emit(ids);
    return ids;
  }

  redo(): number[] {
    const e = this.redoStack.pop();
    if (!e) return [];
    for (const w of e.ways) this.setTags(w.id, w.after);
    this.undoStack.push(e);
    const ids = e.ways.map((w) => w.id);
    this.emit(ids);
    return ids;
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
    return { version: 1, source, ways: this.changes().map((c) => ({ id: c.id, base: c.base, tags: c.tags })) };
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
