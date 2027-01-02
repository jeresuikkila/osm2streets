// The editor's state outside React: tiles loading from the data source, the base meshes per tile (roads and junction
// surfaces from the loaded tags), the live set (what an edit changed: the edited roads, the roads they meet, every road
// whose height moved with them), the edit session and its draft. React re-renders on `onUpdate` only; nothing here
// re-runs per frame.
import { EditSession, type Draft, type SentChangeset } from "../core/history";
import { emptyDraft, PROJECT_LIMITS, sentRecord } from "../core/project";
import { crossingsOf, ELEVATION, flatProfile, pinKey, solveElevation, type Crossing, type ElevationWorld, type HeightPin, type WayProfile } from "../core/elevation";
import { Frame } from "../core/geometry";
import { coordKey, deckHeight, isPath, Junctions, metres } from "../core/heights";
import { crossingPairs, findIssues, type CrossingPair, type Finding } from "../core/issues";
import { junctionRing, junctionShape, type Arm, type JunctionShape } from "../core/junction";
import { laneOffsets, lanesOf } from "../core/lanes";
import { buildMesh, type Cut, type JunctionMesh, type WayMesh } from "../core/mesh";
import type { DriveSide, LonLat, RawNode, RawWay, Tags } from "../core/types";
import { validate } from "../core/validate";
import { findStreets, type StreetHit } from "../core/search";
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
  junctions: number;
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

/** A junction as its panel shows it: the node, its arms in order around it, the tagged node there (signals...). */
export interface JunctionInfo {
  key: string;
  at: LonLat;
  z: number;
  arms: (Arm & { trim: number; bearing: number })[];
  node?: RawNode;
}

/**
 * Where the draft lives between visits: the browser (`localDraftStore`) or a saved project (the host's store, through
 * ui/projects.ts). `write(null)` means there is nothing to keep. The engine writes after every change.
 */
export interface DraftStore {
  read(): Draft | null;
  write(d: Draft | null): void;
}

/** The draft in this browser's localStorage under `key`. */
export function localDraftStore(key: string): DraftStore {
  return {
    read() {
      try {
        const raw = localStorage.getItem(key);
        const d = raw ? (JSON.parse(raw) as Draft) : null;
        return d?.version === 1 || d?.version === 2 ? d : null;
      } catch {
        return null;
      }
    },
    write(d) {
      try {
        if (d && (d.ways.length || d.pins?.length)) localStorage.setItem(key, JSON.stringify(d));
        else localStorage.removeItem(key);
      } catch {
        // storage full or blocked: the session still has the edits
      }
    },
  };
}

const MAX_PARALLEL = 2;
export const MIN_LOAD_ZOOM = 14;

const sameProfile = (a: WayProfile | undefined, b: WayProfile | undefined): boolean => {
  const fa = !a || a.flat;
  const fb = !b || b.flat;
  if (fa || fb) return fa === fb;
  if (a!.heights.length !== b!.heights.length) return false;
  for (let i = 0; i < a!.heights.length; i++) if (a!.heights[i] !== b!.heights[i]) return false;
  return true;
};

/** One side of the model (the loaded tags, or the tags and pins as edited): everything derived from it. */
interface Side {
  world: ElevationWorld;
  prof: Map<number, WayProfile>;
  mesh: (id: number) => WayMesh | undefined;
  arms: Map<string, number>;
  shape: Map<string, JunctionShape | null>;
}

export class EditorEngine {
  readonly session = new EditSession();
  private junctions = new Junctions();
  private tiles = new Map<string, TileState>();
  private tileWays = new Map<string, number[]>();
  private tileNodes = new Map<string, Set<string>>();
  private tileSets = new Map<string, MeshSet>();
  private nodesAt = new Map<string, RawNode[]>();
  private nodeById = new Map<number, RawNode>();
  private nodeList: RawNode[] = [];
  private display: Display = { heightScale: 1, paths: true, tunnels: true };
  private owner = new Map<number, string>();
  private nodeOwner = new Map<string, string>();
  private nodeCoord = new Map<string, LonLat>();
  private chain = new Map<number, number[]>();
  private base = new Map<number, WayMesh>();
  private baseJ = new Map<string, JunctionMesh>();
  private live = new Map<number, WayMesh>();
  private liveJ = new Map<string, JunctionMesh>();
  private hiddenNodes = new Set<string>();
  private liveSet: MeshSet = meshSet("live", []);
  private queue: [number, number][] = [];
  private running = new Map<string, AbortController>();
  private wanted = new Set<string>();
  private draft: Draft | null = null;
  /** uploads made from this draft (Draft.sent) */
  private sent: SentChangeset[] = [];
  private loaded: Side;
  private edited: Side;
  hiddenVersion = 0;
  lastBuildMs = 0;
  lastEditMs = 0;
  private listeners = new Set<() => void>();

  private store: DraftStore | null;

  constructor(readonly source: DataSource, readonly driveSide: DriveSide, store: DraftStore | string | null) {
    this.store = typeof store === "string" ? localDraftStore(store) : store;
    this.draft = this.store?.read() ?? null;
    this.sent = this.draft?.sent ?? [];
    const way = (id: number) => this.session.way(id);
    const waysAt = (c: LonLat) => this.junctions.waysAt(c);
    this.loaded = { world: { way, waysAt, tagsOf: (id) => this.session.way(id)?.tags, pinAt: () => undefined }, prof: new Map(), mesh: (id) => this.base.get(id), arms: new Map(), shape: new Map() };
    this.edited = { world: { way, waysAt, tagsOf: this.session.tagsOf, pinAt: this.session.pinAt }, prof: new Map(), mesh: (id) => this.live.get(id) ?? this.base.get(id), arms: new Map(), shape: new Map() };
    this.session.onChange((ids) => this.changed(ids));
  }

  onUpdate(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.found = null;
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
    this.tileNodes.set(key, new Set());
    const t0 = performance.now();
    // roads of earlier tiles that meet the new ones are cut back at new junctions, and may land or ramp differently
    const again = new Set<number>(added.map((w) => w.id));
    for (const w of added) for (const c of w.coords) for (const id of this.junctions.waysAt(c)) again.add(id);
    this.rebuildBase(again);
    this.lastBuildMs = performance.now() - t0;
    this.tiles.set(key, { key, status: "ready", ways: added.length, ms: loadMs });
    if (this.draft) {
      const restored = this.session.restore(this.draft);
      const pinned = this.session.restorePins(this.draft.pins ?? []);
      if (restored.length || pinned.length) this.writeDraft();
    }
    // edits next to the new roads see them now
    if (this.live.size) this.changed([]);
  }

  // ---- geometry of one side

  private chainOf(w: RawWay): number[] {
    let s = this.chain.get(w.id);
    if (!s) {
      s = [0];
      for (let i = 1; i < w.coords.length; i++) s.push(s[i - 1] + metres(w.coords[i - 1], w.coords[i]));
      this.chain.set(w.id, s);
    }
    return s;
  }

  /** How many road arms meet at a coordinate (paths do not count: they cross roads without a junction surface). */
  private roadArms(side: Side, c: LonLat, key: string): number {
    let n = side.arms.get(key);
    if (n !== undefined) return n;
    n = 0;
    for (const id of this.junctions.waysAt(c)) {
      const w = this.session.way(id);
      const t = side.world.tagsOf(id);
      if (!w || !t || isPath(t) || !lanesOf(t, this.driveSide)) continue;
      const last = w.coords.length - 1;
      for (let i = 0; i <= last; i++) if (w.coords[i][0] === c[0] && w.coords[i][1] === c[1]) n += i === 0 || i === last ? 1 : 2;
    }
    side.arms.set(key, n);
    return n;
  }

  private shapeAt(side: Side, c: LonLat, key: string): JunctionShape | null {
    const cached = side.shape.get(key);
    if (cached !== undefined) return cached;
    let shape: JunctionShape | null = null;
    if (this.roadArms(side, c, key) >= 3) {
      const f = new Frame(c[0], c[1]);
      const arms: Arm[] = [];
      for (const id of this.junctions.waysAt(c)) {
        const w = this.session.way(id);
        const t = side.world.tagsOf(id);
        const lanes = w && t && !isPath(t) ? lanesOf(t, this.driveSide) : null;
        if (!w || !lanes) continue;
        const off = laneOffsets(lanes);
        const lw = -off[0].left;
        const rw = off[off.length - 1].right;
        const s = this.chainOf(w);
        const last = w.coords.length - 1;
        for (let i = 0; i <= last; i++) {
          if (w.coords[i][0] !== c[0] || w.coords[i][1] !== c[1]) continue;
          for (const dir of [-1, 1] as const) {
            // the arm's direction: towards the next vertex that is somewhere else
            let j = i + dir;
            while (j >= 0 && j <= last && s[j] === s[i]) j += dir;
            if (j < 0 || j > last) continue;
            const [x, y] = f.toXY(w.coords[j]);
            const l = Math.hypot(x, y) || 1;
            // room: up to the next junction along the way
            let room = Math.abs(s[dir === 1 ? last : 0] - s[i]);
            for (let k = j; k >= 0 && k <= last; k += dir) {
              if (this.roadArms(side, w.coords[k], coordKey(w.coords[k])) >= 3) {
                room = Math.abs(s[k] - s[i]);
                break;
              }
            }
            arms.push({ way: id, s: s[i], dir, dx: x / l, dy: y / l, left: dir === 1 ? lw : rw, right: dir === 1 ? rw : lw, room });
          }
        }
      }
      if (arms.length >= 3) shape = junctionShape(arms);
    }
    side.shape.set(key, shape);
    return shape;
  }

  private scaled(p: WayProfile): WayProfile {
    const k = this.display.heightScale;
    return k === 1 ? p : { ...p, heights: p.heights.map((x) => x * k) };
  }

  private wayMesh(side: Side, id: number): WayMesh | null {
    const w = this.session.way(id);
    const tags = side.world.tagsOf(id);
    if (!w || !tags) return null;
    const lanes = lanesOf(tags, this.driveSide);
    if (!lanes) return null;
    const cuts: Cut[] = [];
    if (!isPath(tags)) {
      const s = this.chainOf(w);
      w.coords.forEach((c, i) => {
        const shape = this.shapeAt(side, c, coordKey(c));
        if (!shape) return;
        let before = 0;
        let after = 0;
        for (const a of shape.arms) {
          if (a.way !== id || a.s !== s[i]) continue;
          if (a.dir === 1) after = a.trim;
          else before = a.trim;
        }
        if (before || after) cuts.push({ s: s[i], before, after });
      });
    }
    const prof = side.prof.get(id);
    return buildMesh({ ...w, tags }, lanes, prof ? this.scaled(prof) : flatProfile(w), { cuts, structure: deckHeight(tags) > 0 });
  }

  private junctionMesh(side: Side, c: LonLat, key: string): JunctionMesh | null {
    const shape = this.shapeAt(side, c, key);
    if (!shape) return null;
    const f = new Frame(c[0], c[1]);
    let z = 0;
    let found = false;
    const ring = junctionRing(
      shape,
      (arm) => {
        const m = side.mesh(arm.way);
        if (!m) return null;
        if (!found) {
          // the node's own height: the arm's line at the node
          const prof = side.prof.get(arm.way);
          if (prof) {
            const i = prof.s.findIndex((q) => Math.abs(q - arm.s) < 1e-6);
            if (i >= 0) z = prof.heights[i] * this.display.heightScale;
          }
          found = true;
        }
        const at = arm.s + arm.dir * arm.trim;
        const e = m.ends.find((x) => x.dir === arm.dir && Math.abs(x.s - at) < 0.06);
        return e ? { left: e.left, right: e.right } : null;
      },
      ([x, y]) => {
        const ll = f.toLonLat(x, y);
        return [ll[0], ll[1], z];
      },
    );
    if (!ring) return null;
    const ways = [...new Set(shape.arms.map((a) => a.way))];
    const tags = ways.map((id) => side.world.tagsOf(id)!);
    return {
      node: key,
      at: [c[0], c[1], z],
      ring,
      raised: z > 0.05 || ring.some((p) => p[2] > 0.05),
      structure: tags.every((t) => deckHeight(t) > 0),
      covered: tags.every((t) => t.tunnel !== undefined && t.tunnel !== "no"),
      ways,
    };
  }

  private shown = (m: WayMesh): boolean => {
    if (this.display.paths && this.display.tunnels) return true;
    const t = this.session.tagsOf(m.way);
    if (!this.display.paths && t && isPath(t)) return false;
    if (!this.display.tunnels && m.covered) return false;
    return true;
  };

  private regroup(key: string) {
    const meshes: WayMesh[] = [];
    for (const id of this.tileWays.get(key) ?? []) {
      const m = this.base.get(id);
      if (m && this.shown(m)) meshes.push(m);
    }
    const js: JunctionMesh[] = [];
    for (const k of this.tileNodes.get(key) ?? []) {
      const j = this.baseJ.get(k);
      if (j && (this.display.tunnels || !j.covered)) js.push(j);
    }
    this.tileSets.set(key, meshSet(key, meshes, js));
  }

  /**
   * (Re)builds the loaded side for these ways: their profiles (and those of the raised roads connected to them),
   * their meshes, the junctions on them, then regroups the tiles that changed.
   */
  private rebuildBase(ids: Set<number>) {
    const side = this.loaded;
    side.arms.clear();
    side.shape.clear();
    const seeds: number[] = [];
    for (const id of ids) {
      const t = this.session.way(id)?.tags;
      if (t && (deckHeight(t) > 0 || side.prof.has(id))) seeds.push(id);
    }
    const build = new Set(ids);
    if (seeds.length) {
      for (const [id, p] of solveElevation(seeds, side.world)) {
        if (!sameProfile(p, side.prof.get(id))) build.add(id);
        if (p.flat) side.prof.delete(id);
        else side.prof.set(id, p);
      }
    }
    const tiles = new Set<string>();
    const nodes = new Map<string, LonLat>();
    for (const id of build) {
      const w = this.session.way(id);
      if (!w) continue;
      const m = this.wayMesh(side, id);
      if (m) this.base.set(id, m);
      else this.base.delete(id);
      const tile = this.owner.get(id);
      if (tile) tiles.add(tile);
      for (const c of w.coords) {
        const k = coordKey(c);
        if (this.roadArms(side, c, k) >= 3 || this.baseJ.has(k)) nodes.set(k, c);
      }
    }
    for (const [k, c] of nodes) {
      const j = this.junctionMesh(side, c, k);
      let tile = this.nodeOwner.get(k);
      if (!tile) {
        tile = this.owner.get(this.junctions.waysAt(c)[0]);
        if (!tile) continue;
        this.nodeOwner.set(k, tile);
        this.nodeCoord.set(k, c);
        this.tileNodes.get(tile)?.add(k);
      }
      if (j) this.baseJ.set(k, j);
      else this.baseJ.delete(k);
      tiles.add(tile);
    }
    for (const t of tiles) this.regroup(t);
  }

  /** Heights, paths and tunnels: a new height scale rebuilds every mesh, the toggles only regroup them. */
  setDisplay(d: Display) {
    const rebuild = d.heightScale !== this.display.heightScale;
    const regroup = rebuild || d.paths !== this.display.paths || d.tunnels !== this.display.tunnels;
    this.display = { ...d };
    if (!regroup) return;
    const t0 = performance.now();
    if (rebuild) this.rebuildBase(new Set(this.base.keys()));
    else for (const key of this.tileWays.keys()) this.regroup(key);
    this.lastBuildMs = performance.now() - t0;
    this.changed([]);
  }

  /**
   * After an upload: the uploaded tags become the ways' loaded tags, and their meshes are rebuilt with them. With the
   * changeset, the draft keeps a record of what was sent (`Draft.sent`), so the host's patches still carry it.
   */
  commitUploaded(ids: number[], changeset?: number) {
    if (changeset) {
      const rec = sentRecord(this.currentDraft(), ids, changeset);
      if (rec.ways.length) this.sent = [...this.sent, rec].slice(-PROJECT_LIMITS.sent);
    }
    const again = new Set<number>(ids);
    for (const id of ids) for (const n of this.neighbours(id)) again.add(n);
    this.session.commit(ids);
    this.rebuildBase(again);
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

  /**
   * The live set after a change: the edited roads, the roads they meet (their junctions are cut differently), and
   * every road whose profile is no longer the loaded one (a pin or a level moved the cluster it is in).
   */
  private changed(ids: number[]) {
    const t0 = performance.now();
    const side = this.edited;
    side.arms.clear();
    side.shape.clear();
    const seeds = new Set<number>(this.live.keys());
    for (const id of ids) {
      seeds.add(id);
      for (const n of this.neighbours(id)) seeds.add(n);
    }
    for (const id of this.session.editedIds()) seeds.add(id);
    for (const p of this.session.pinList()) seeds.add(p.way);
    const solved = solveElevation(seeds, side.world);
    const candidates = new Set<number>([...seeds, ...solved.keys()]);
    side.prof.clear();
    const now = new Set<number>();
    for (const id of candidates) {
      const p = solved.get(id);
      const near = this.session.isEdited(id) || this.neighbours(id).some((n) => this.session.isEdited(n));
      if (!near && sameProfile(p, this.loaded.prof.get(id))) continue;
      now.add(id);
    }
    for (const [id, p] of solved) if (!p.flat) side.prof.set(id, p);
    this.live.clear();
    for (const id of now) {
      const m = this.wayMesh(side, id);
      if (m) this.live.set(id, m);
    }
    // ways that became undrawable stay hidden from their tiles
    const gone = [...now].filter((id) => !this.live.has(id));
    this.liveJ.clear();
    this.hiddenNodes.clear();
    for (const id of now) {
      const w = this.session.way(id);
      if (!w) continue;
      for (const c of w.coords) {
        const k = coordKey(c);
        if (this.baseJ.has(k)) this.hiddenNodes.add(k);
        if (this.liveJ.has(k) || this.roadArms(side, c, k) < 3) continue;
        const j = this.junctionMesh(side, c, k);
        if (j) {
          this.liveJ.set(k, j);
          this.hiddenNodes.add(k);
        }
      }
    }
    this.goneIds = new Set(gone);
    this.liveSet = meshSet("live", [...this.live.values()].filter(this.shown), [...this.liveJ.values()]);
    this.hiddenVersion++;
    this.lastEditMs = performance.now() - t0;
    this.writeDraft();
    this.emit();
  }
  private goneIds = new Set<number>();

  apply(label: string, ids: number[], changes: (tags: Tags, id: number) => Record<string, string | null>) {
    this.session.seal();
    return this.session.apply(label, ids, changes);
  }

  // ---- heights

  /** A way's profile as edited (resampled, with heights), solved on the spot for a road on the street. */
  profile(id: number): WayProfile | undefined {
    const p = (this.live.has(id) ? this.edited.prof.get(id) : this.loaded.prof.get(id)) ?? this.edited.prof.get(id);
    if (p) return p;
    return solveElevation([id], this.edited.world).get(id);
  }

  /** The pins on a way's samples (its own and those on nodes it shares). */
  pinsOn(id: number): { index: number; pin: HeightPin }[] {
    if (!this.session.pinList().length) return [];
    const p = this.profile(id);
    if (!p) return [];
    const out: { index: number; pin: HeightPin }[] = [];
    p.coords.forEach((c, index) => {
      const pin = this.session.pinAt(coordKey(c));
      if (pin) out.push({ index, pin });
    });
    return out;
  }

  /** Pins the profile sample `index` of a way at `z` metres. `merge`: the drag this belongs to (one undo step). */
  setPin(id: number, index: number, z: number, merge?: string): boolean {
    const p = this.profile(id);
    const c = p?.coords[index];
    if (!c) return false;
    const key = coordKey(c);
    const had = this.session.pinAt(key);
    const pin: HeightPin = { way: had?.way ?? id, lon: c[0], lat: c[1], z: Math.round(Math.max(0, Math.min(ELEVATION.maxZ, z)) * 10) / 10 };
    if (!merge) this.session.seal();
    return this.session.applyPins(had ? "Move height pin" : "Pin height", [{ key, pin }], merge);
  }

  removePins(keys: string[]): boolean {
    this.session.seal();
    return this.session.applyPins(keys.length > 1 ? `Remove ${keys.length} height pins` : "Remove height pin", keys.map((key) => ({ key, pin: null })));
  }

  /** What a way passes over or under without meeting it. */
  crossings(id: number): Crossing[] {
    const p = this.profile(id);
    const m = this.mesh(id);
    if (!p || !m) return [];
    const others: WayProfile[] = [];
    for (const [oid, o] of this.base) {
      if (oid === id || o.bbox[2] < m.bbox[0] || o.bbox[0] > m.bbox[2] || o.bbox[3] < m.bbox[1] || o.bbox[1] > m.bbox[3]) continue;
      const t = this.session.tagsOf(oid);
      if (!t || isPath(t)) continue;
      const w = this.session.way(oid)!;
      others.push((this.live.has(oid) ? this.edited.prof.get(oid) : this.loaded.prof.get(oid)) ?? flatProfile(w));
    }
    return crossingsOf(p, others);
  }

  /** The junction at a node key (from a picked junction surface), as edited. */
  junction(key: string): JunctionInfo | null {
    const c = this.nodeCoord.get(key);
    if (!c) return null;
    const side = this.edited;
    const shape = this.shapeAt(side, c, key);
    if (!shape) return null;
    const j = this.liveJ.get(key) ?? this.baseJ.get(key);
    return {
      key,
      at: c,
      z: (j?.at[2] ?? 0) / (this.display.heightScale || 1),
      arms: shape.arms.map((a) => ({ ...a, bearing: (Math.atan2(a.dx, a.dy) * 180) / Math.PI })),
      node: this.nodesAt.get(key)?.[0],
    };
  }

  junctionMeshAt(key: string): JunctionMesh | undefined {
    return this.liveJ.get(key) ?? this.baseJ.get(key);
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
    return new Set([...this.live.keys(), ...this.goneIds]);
  }

  hiddenNodeKeys(): ReadonlySet<string> {
    return new Set(this.hiddenNodes);
  }

  /** The junction surfaces in a box, as edited (exports). */
  junctionsIn(bounds?: [number, number, number, number]): JunctionMesh[] {
    const out: JunctionMesh[] = [];
    const add = (j: JunctionMesh) => {
      if (bounds && (j.at[0] < bounds[0] || j.at[0] > bounds[2] || j.at[1] < bounds[1] || j.at[1] > bounds[3])) return;
      out.push(j);
    };
    for (const [k, j] of this.baseJ) if (!this.hiddenNodes.has(k)) add(j);
    for (const j of this.liveJ.values()) add(j);
    return out;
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

  private pairs: CrossingPair[] = [];
  private pairsFor = -1;
  private found: Finding[] | null = null;
  /** how long the last findings() took, and the crossing search before it (ms) */
  lastFindMs = 0;

  /**
   * Everything Lanework knows is wrong in the loaded roads, as edited (core/issues.ts). Cached until the next update;
   * the search for crossings runs again only when more roads have loaded.
   */
  findings(): Finding[] {
    if (this.found) return this.found;
    const t0 = performance.now();
    const ways: RawWay[] = [];
    for (const id of this.base.keys()) {
      const w = this.session.way(id);
      if (w) ways.push(w);
    }
    if (this.pairsFor !== ways.length) {
      this.pairs = crossingPairs(ways);
      this.pairsFor = ways.length;
    }
    this.found = findIssues({
      ways, pairs: this.pairs, tagsOf: (id) => this.session.tagsOf(id),
      profileOf: (id) => (this.live.has(id) ? this.edited.prof.get(id) : this.loaded.prof.get(id)),
    });
    this.lastFindMs = performance.now() - t0;
    return this.found;
  }

  stats(): Stats {
    let lanes = 0;
    for (const s of this.tileSets.values()) lanes += s.flat.length + s.raised.length;
    return { ways: this.base.size, lanes, junctions: this.baseJ.size, tiles: [...this.tiles.values()], lastBuildMs: this.lastBuildMs, lastEditMs: this.lastEditMs };
  }

  /** Ways within `metres` of a point? Not needed: picking is the GPU's. Ways by name for search. */
  /** Streets whose name or ref matches, each with all its loaded ways (core/search.ts). */
  findStreets(q: string, limit = 8): StreetHit[] {
    const session = this.session;
    const ids = this.base.keys();
    return findStreets(q, (function* () {
      for (const id of ids) yield [id, session.tagsOf(id)!] as [number, Tags];
    })(), limit);
  }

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

  // ---- drafts (in the browser, or a saved project)

  /** The whole draft: the session's changes plus those of the stored draft on roads not loaded yet. */
  currentDraft(): Draft {
    const mine = this.session.draft(this.source.id);
    const loaded = new Set(mine.ways.map((w) => w.id));
    const pending = (this.draft?.ways ?? []).filter((w) => !loaded.has(w.id) && !this.session.way(w.id));
    const pendingPins = (this.draft?.pins ?? []).filter((p) => !this.session.way(p.way));
    return { ...mine, ways: [...mine.ways, ...pending], pins: [...(mine.pins ?? []), ...pendingPins], ...(this.sent.length ? { sent: this.sent } : {}) };
  }

  private writeDraft() {
    if (!this.store) return;
    const d = this.currentDraft();
    this.draft = d;
    this.store.write(d.ways.length || d.pins?.length ? d : null);
  }

  /**
   * Keep the draft somewhere else from now on (a project was saved or opened). `keep`: the edits on screen move
   * there; else they are dropped and the store's draft is put in their place (another project opened).
   */
  setDraftStore(store: DraftStore | null, keep: boolean) {
    this.store = store;
    if (keep) {
      this.writeDraft();
      return;
    }
    this.clearEdits();
    this.draft = store?.read() ?? null;
    this.sent = this.draft?.sent ?? [];
    if (this.draft) {
      this.session.restore(this.draft);
      this.session.restorePins(this.draft.pins ?? []);
    }
    this.session.clearHistory();
    this.changed([]);
  }

  private clearEdits() {
    this.session.seal();
    this.session.revert(this.session.editedIds());
    const pins = this.session.pinList();
    if (pins.length) this.session.applyPins("Remove every height pin", pins.map((p) => ({ key: pinKey(p), pin: null })));
  }

  pendingDraftWays(): number {
    return (this.draft?.ways ?? []).filter((w) => !this.session.way(w.id)).length;
  }

  discardDraft() {
    this.clearEdits();
    this.draft = null;
    // what was uploaded stays: it is OSM's now, not an edit to discard
    this.store?.write(this.sent.length ? { ...emptyDraft(this.source.id), sent: this.sent } : null);
    this.emit();
  }
}
