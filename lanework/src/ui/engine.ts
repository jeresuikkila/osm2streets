// The editor's state outside React: tiles loading from the data source, meshes per tile, the live set of ways that
// differ from their tile (edited, or next to an edit), the edit session and its draft. React re-renders on `onUpdate`
// only; nothing here re-runs per frame.
import { EditSession, type Draft } from "../core/history";
import { coordKey, isPath, Junctions, vertexHeights } from "../core/heights";
import { lanesOf } from "../core/lanes";
import { buildMesh, type WayMesh } from "../core/mesh";
import type { DriveSide, RawNode, RawWay, Tags } from "../core/types";
import { validate } from "../core/validate";
import { tilesInView, type DataSource, type TileData } from "../data/source";
import { meshSet, type MeshSet } from "../render/layers";

export interface TileState {
  key: string;
  status: "loading" | "ready" | "error";
  ways: number;
  ms: number;
  error?: string;
}

export interface Stats {
  ways: number;
  lanes: number;
  tiles: TileState[];
  lastBuildMs: number;
  lastEditMs: number;
}

/** What is drawn, besides the lanes themselves: heights (0 flattens every deck), paths, tunnels. */
export interface Display {
  heightScale: number;
  paths: boolean;
  tunnels: boolean;
}

const MAX_PARALLEL = 2;
export const MIN_LOAD_ZOOM = 14;

export class EditorEngine {
  readonly session = new EditSession();
  private junctions = new Junctions();
  private tiles = new Map<string, TileState>();
  private tileWays = new Map<string, number[]>();
  private tileSets = new Map<string, MeshSet>();
  private tileMeshes = new Map<string, WayMesh[]>();
  private nodesAt = new Map<string, RawNode[]>();
  private nodeById = new Map<number, RawNode>();
  private nodeList: RawNode[] = [];
  private display: Display = { heightScale: 1, paths: true, tunnels: true };
  private owner = new Map<number, string>();
  private base = new Map<number, WayMesh>();
  private live = new Map<number, WayMesh>();
  private liveSet: MeshSet = meshSet("live", []);
  private queue: [number, number][] = [];
  private running = new Map<string, AbortController>();
  private wanted = new Set<string>();
  private draft: Draft | null = null;
  hiddenVersion = 0;
  lastBuildMs = 0;
  lastEditMs = 0;
  private listeners = new Set<() => void>();

  constructor(readonly source: DataSource, readonly driveSide: DriveSide, private storageKey: string | null) {
    this.draft = this.readDraft();
    this.session.onChange((ids) => this.changed(ids));
  }

  onUpdate(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    for (const fn of this.listeners) fn();
  }

  /** Stops the loads in flight (they are asked for again by the next setView). The engine stays usable. */
  dispose() {
    this.queue = [];
    for (const c of this.running.values()) c.abort();
  }

  // ---- loading

  setView(bounds: [number, number, number, number], zoom: number) {
    if (zoom < MIN_LOAD_ZOOM) {
      this.queue = [];
      return;
    }
    const z = this.source.tileZoom;
    const want = tilesInView(z, bounds, 16);
    this.wanted = new Set(want.map(([x, y]) => `${z}/${x}/${y}`));
    // leaving a tile before it loaded aborts it
    for (const [k, c] of this.running) if (!this.wanted.has(k)) c.abort();
    this.queue = want.filter(([x, y]) => !this.tiles.has(`${z}/${x}/${y}`));
    this.pump();
  }

  private pump() {
    while (this.running.size < MAX_PARALLEL && this.queue.length) {
      const [x, y] = this.queue.shift()!;
      const key = `${this.source.tileZoom}/${x}/${y}`;
      if (this.tiles.has(key)) continue;
      const ctrl = new AbortController();
      this.running.set(key, ctrl);
      const t0 = performance.now();
      this.tiles.set(key, { key, status: "loading", ways: 0, ms: 0 });
      this.emit();
      this.source
        .loadTile(x, y, ctrl.signal)
        .then((data) => {
          if (ctrl.signal.aborted) {
            this.tiles.delete(key);
            return;
          }
          this.addTile(key, data, performance.now() - t0);
        })
        .catch((e: unknown) => {
          if (ctrl.signal.aborted) this.tiles.delete(key);
          else this.tiles.set(key, { key, status: "error", ways: 0, ms: performance.now() - t0, error: String((e as Error)?.message ?? e) });
        })
        .finally(() => {
          this.running.delete(key);
          this.emit();
          this.pump();
        });
    }
  }

  private addTile(key: string, data: TileData, loadMs: number) {
    const added = this.session.addWays(data.ways.filter((w) => lanesOf(w.tags, this.driveSide)));
    let newNodes = false;
    for (const n of data.nodes ?? []) {
      if (this.nodeById.has(n.id)) continue;
      this.nodeById.set(n.id, n);
      const k = coordKey(n.coord);
      const list = this.nodesAt.get(k);
      if (list) list.push(n);
      else this.nodesAt.set(k, [n]);
      newNodes = true;
    }
    if (newNodes) this.nodeList = [...this.nodeById.values()];
    for (const w of added) {
      this.junctions.add(w);
      this.owner.set(w.id, key);
    }
    this.tileWays.set(key, added.map((w) => w.id));
    // raised ways of earlier tiles that meet the new ones may land on them now: rebuild their tiles
    const touched = new Set<string>();
    for (const w of added)
      for (const c of w.coords)
        for (const id of this.junctions.waysAt(c)) {
          const k = this.owner.get(id);
          if (k && k !== key && this.base.get(id)?.raised) touched.add(k);
        }
    const t0 = performance.now();
    this.buildTile(key);
    for (const k of touched) this.buildTile(k);
    this.lastBuildMs = performance.now() - t0;
    this.tiles.set(key, { key, status: "ready", ways: added.length, ms: loadMs });
    if (this.draft) {
      const restored = this.session.restore(this.draft);
      if (restored.length) this.writeDraft();
    }
  }

  private meshFor(id: number): WayMesh | null {
    const w = this.session.way(id);
    const tags = this.session.tagsOf(id);
    if (!w || !tags) return null;
    const lanes = lanesOf(tags, this.driveSide);
    if (!lanes) return null;
    return buildMesh({ ...w, tags }, lanes, this.scaled(vertexHeights(w, tags, this.junctions, this.session.tagsOf)));
  }

  private scaled(h: number[]): number[] {
    const k = this.display.heightScale;
    return k === 1 ? h : h.map((x) => x * k);
  }

  private shown = (m: WayMesh): boolean => {
    if (this.display.paths && this.display.tunnels) return true;
    const t = this.session.tagsOf(m.way);
    if (!this.display.paths && t && isPath(t)) return false;
    if (!this.display.tunnels && m.covered) return false;
    return true;
  };

  /** A tile's meshes from the loaded tags (edits stay in the live set). */
  private buildTile(key: string) {
    const ids = this.tileWays.get(key) ?? [];
    const meshes: WayMesh[] = [];
    for (const id of ids) {
      const w = this.session.way(id)!;
      const lanes = lanesOf(w.tags, this.driveSide);
      if (!lanes) continue;
      const m = buildMesh(w, lanes, this.scaled(vertexHeights(w, w.tags, this.junctions, (o) => this.session.way(o)?.tags)));
      if (!m) continue;
      this.base.set(id, m);
      meshes.push(m);
    }
    this.tileMeshes.set(key, meshes);
    this.tileSets.set(key, meshSet(key, meshes.filter(this.shown)));
  }

  /** Heights, paths and tunnels: a new height scale rebuilds every mesh, the toggles only regroup them. */
  setDisplay(d: Display) {
    const rebuild = d.heightScale !== this.display.heightScale;
    const regroup = rebuild || d.paths !== this.display.paths || d.tunnels !== this.display.tunnels;
    this.display = { ...d };
    if (!regroup) return;
    const t0 = performance.now();
    for (const key of this.tileMeshes.keys()) {
      if (rebuild) this.buildTile(key);
      else this.tileSets.set(key, meshSet(key, this.tileMeshes.get(key)!.filter(this.shown)));
    }
    if (rebuild) for (const id of [...this.live.keys()]) {
      const m = this.meshFor(id);
      if (m) this.live.set(id, m);
      else this.live.delete(id);
    }
    this.liveSet = meshSet("live", [...this.live.values()].filter(this.shown));
    this.lastBuildMs = performance.now() - t0;
    this.hiddenVersion++;
    this.emit();
  }

  /** After an upload: the uploaded tags become the ways' loaded tags, and their tiles are rebuilt with them. */
  commitUploaded(ids: number[]) {
    const tiles = new Set<string>();
    for (const id of ids) {
      const k = this.owner.get(id);
      if (k) tiles.add(k);
      for (const n of this.neighbours(id)) {
        const kn = this.owner.get(n);
        if (kn) tiles.add(kn);
      }
    }
    this.session.commit(ids);
    for (const k of tiles) this.buildTile(k);
    this.changed(ids);
  }

  // ---- edits

  neighbours(id: number): number[] {
    const w = this.session.way(id);
    if (!w) return [];
    const out = new Set<number>();
    for (const c of w.coords) for (const o of this.junctions.waysAt(c)) if (o !== id) out.add(o);
    return [...out];
  }

  private changed(ids: number[]) {
    const t0 = performance.now();
    // an edited way and its neighbours (their ramps may land differently now)
    const affected = new Set<number>();
    for (const id of ids) {
      affected.add(id);
      for (const n of this.neighbours(id)) affected.add(n);
    }
    // ways that stopped differing go back to their tiles
    for (const id of [...this.live.keys()]) {
      if (affected.has(id)) continue;
      if (!this.session.isEdited(id) && !this.neighbours(id).some((n) => this.session.isEdited(n))) this.live.delete(id);
    }
    for (const id of affected) {
      const near = this.session.isEdited(id) || this.neighbours(id).some((n) => this.session.isEdited(n));
      if (!near) {
        this.live.delete(id);
        continue;
      }
      const m = this.meshFor(id);
      if (m) this.live.set(id, m);
      else this.live.delete(id);
    }
    this.liveSet = meshSet("live", [...this.live.values()].filter(this.shown));
    this.hiddenVersion++;
    this.lastEditMs = performance.now() - t0;
    this.writeDraft();
    this.emit();
  }

  apply(label: string, ids: number[], changes: (tags: Tags, id: number) => Record<string, string | null>) {
    return this.session.apply(label, ids, changes);
  }

  // ---- reading

  mesh(id: number): WayMesh | undefined {
    return this.live.get(id) ?? this.base.get(id);
  }

  tileMeshSets(): MeshSet[] {
    return [...this.tileSets.values()];
  }

  liveMeshSet(): MeshSet {
    return this.liveSet;
  }

  /** The current mesh of every loaded way that is shown, inside a [w, s, e, n] box (all when left out). */
  meshesIn(bounds?: [number, number, number, number]): WayMesh[] {
    const out: WayMesh[] = [];
    for (const id of this.base.keys()) {
      const m = this.live.get(id) ?? this.base.get(id)!;
      if (!this.shown(m)) continue;
      if (bounds && (m.bbox[2] < bounds[0] || m.bbox[0] > bounds[2] || m.bbox[3] < bounds[1] || m.bbox[1] > bounds[3])) continue;
      out.push(m);
    }
    return out;
  }

  nodes(): RawNode[] {
    return this.nodeList;
  }

  node(id: number): RawNode | undefined {
    return this.nodeById.get(id);
  }

  /** The tagged nodes on a way's vertices, in the way's order. */
  nodesOn(id: number): RawNode[] {
    const w = this.session.way(id);
    if (!w) return [];
    const out: RawNode[] = [];
    for (const c of w.coords) for (const n of this.nodesAt.get(coordKey(c)) ?? []) if (!out.includes(n)) out.push(n);
    return out;
  }

  /** The ways meeting a node's coordinate (a node of the extract sits on a way's vertex). */
  waysAtNode(id: number): number[] {
    const n = this.nodeById.get(id);
    return n ? [...this.junctions.waysAt(n.coord)] : [];
  }

  /** The ways meeting this one: id and the index of the vertex they share. */
  junctionsOf(id: number): { id: number; vertex: number }[] {
    const w = this.session.way(id);
    if (!w) return [];
    const out: { id: number; vertex: number }[] = [];
    w.coords.forEach((c, i) => {
      for (const o of this.junctions.waysAt(c)) if (o !== id && !out.some((x) => x.id === o)) out.push({ id: o, vertex: i });
    });
    return out;
  }

  hiddenIds(): ReadonlySet<number> {
    return new Set(this.live.keys());
  }

  /** Edited ways with validation errors, for the red outlines. */
  issueMeshes(): WayMesh[] {
    const out: WayMesh[] = [];
    for (const id of this.session.editedIds()) {
      const t = this.session.tagsOf(id);
      if (t && validate(t).some((i) => i.level === "error")) {
        const m = this.mesh(id);
        if (m) out.push(m);
      }
    }
    return out;
  }

  stats(): Stats {
    let lanes = 0;
    for (const s of this.tileSets.values()) lanes += s.flat.length + s.raised.length;
    return { ways: this.base.size, lanes, tiles: [...this.tiles.values()], lastBuildMs: this.lastBuildMs, lastEditMs: this.lastEditMs };
  }

  /** Ways within `metres` of a point? Not needed: picking is the GPU's. Ways by name for search. */
  findByName(q: string, limit = 20): number[] {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    const out: number[] = [];
    for (const id of this.base.keys()) {
      const t = this.session.tagsOf(id)!;
      if ((t.name ?? "").toLowerCase().includes(s) || (t.ref ?? "").toLowerCase() === s || String(id) === s) {
        out.push(id);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  // ---- drafts (per data source, in the browser)

  private readDraft(): Draft | null {
    if (!this.storageKey) return null;
    try {
      const raw = localStorage.getItem(this.storageKey);
      const d = raw ? (JSON.parse(raw) as Draft) : null;
      return d?.version === 1 ? d : null;
    } catch {
      return null;
    }
  }

  private writeDraft() {
    if (!this.storageKey) return;
    // ways of the stored draft not loaded yet stay in it
    const mine = this.session.draft(this.source.id);
    const loaded = new Set(mine.ways.map((w) => w.id));
    const pending = (this.draft?.ways ?? []).filter((w) => !loaded.has(w.id) && !this.session.way(w.id));
    const d: Draft = { ...mine, ways: [...mine.ways, ...pending] };
    this.draft = d;
    try {
      if (d.ways.length) localStorage.setItem(this.storageKey, JSON.stringify(d));
      else localStorage.removeItem(this.storageKey);
    } catch {
      // storage full or blocked: the session still has the edits
    }
  }

  pendingDraftWays(): number {
    return (this.draft?.ways ?? []).filter((w) => !this.session.way(w.id)).length;
  }

  discardDraft() {
    this.session.revert(this.session.editedIds());
    this.draft = null;
    try {
      if (this.storageKey) localStorage.removeItem(this.storageKey);
    } catch {
      /* ignore */
    }
    this.emit();
  }
}
