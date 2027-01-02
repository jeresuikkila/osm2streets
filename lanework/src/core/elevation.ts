// The vertical model: one height per node of the road network, solved over a connected cluster of raised roads. Pure.
//
// `heights.ts` gives every way a level from its tags (a deck at layer x 6.5 m). This file turns levels into profiles
// that hold together where roads meet, which a per-way rule cannot:
//
// - every vertex shared by ways is ONE node with ONE height, so a ramp meets its viaduct, never a step beside it;
// - a deck that ends at a street junction lands there (0 m); a deck that just continues as an untagged road (the
//   abutment of a bridge) keeps its height, and that road becomes its approach: an embankment ramping down at
//   `grade` until its own next junction;
// - a lower deck joining a higher one climbs to it at `grade`;
// - height pins (the editor's handles: "this point is at 9.5 m") are met exactly, and everything connected follows;
// - grade changes are rounded into vertical curves (crests and sags), not kinked.
//
// The solve is three shortest-path passes on the cluster's graph (ways resampled every `step` metres):
//   up    U(v) = max(target(v), max_u U(u) - grade x d(u, v))   what the decks and pins lift
//   down  H(v) = min(U(v),      min_u H(u) + grade x d(u, v))   what the landings and low pins hold down
//   pins  a pin the landings would undercut gets a steeper cone, just steep enough to reach them
// then a few smoothing sweeps with landings and pins held.
import { coordKey, deckHeight, isPath, metres } from "./heights";
import { isDrawn } from "./lanes";
import type { LonLat, RawWay, Tags } from "./types";

export const ELEVATION = {
  /** metres between profile samples on raised roads */
  step: 6,
  /** the grade of ramps and approaches nobody pinned */
  grade: 0.05,
  /** above this a profile is flagged steep (the pipeline's max_grade) */
  maxGrade: 0.08,
  /** how far an approach is followed from a deck through plain continuations (metres) */
  approachM: 400,
  /** smoothing sweeps (each rounds grade changes over about one more sample) */
  smooth: 8,
  /** the highest pin the editor offers */
  maxZ: 90,
};

/** "This point of the network is at z metres": the editor's height handle. Lives on a profile sample of `way`. */
export interface HeightPin {
  way: number;
  lon: number;
  lat: number;
  z: number;
}
export const pinKey = (p: { lon: number; lat: number }) => coordKey([p.lon, p.lat]);

/** 0 free, 1 a landing (a street junction: 0 m), 2 a pin */
export type NodeKind = 0 | 1 | 2;

/** A way's solved profile: its line resampled, a height and chainage per sample. */
export interface WayProfile {
  way: number;
  coords: LonLat[];
  heights: number[];
  /** metres along the way */
  s: number[];
  /** index in `coords` of each vertex of the way as loaded */
  at: number[];
  kind: NodeKind[];
  /** every height is 0 and nothing is pinned: the way lies on the street */
  flat: boolean;
}

export interface ElevationWorld {
  way(id: number): RawWay | undefined;
  tagsOf(id: number): Tags | undefined;
  waysAt(c: LonLat): readonly number[];
  pinAt(key: string): HeightPin | undefined;
}

/** The way's line with a sample at least every `step` metres; original vertices kept. */
export function densify(coords: LonLat[], step = ELEVATION.step): { coords: LonLat[]; s: number[]; at: number[] } {
  const out: LonLat[] = [coords[0]];
  const s: number[] = [0];
  const at: number[] = [0];
  let run = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const len = metres(a, b);
    if (len === 0) {
      at.push(out.length - 1);
      continue;
    }
    const n = Math.max(1, Math.ceil(len / step));
    for (let j = 1; j < n; j++) {
      const t = j / n;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      s.push(run + len * t);
    }
    run += len;
    out.push(b);
    s.push(run);
    at.push(out.length - 1);
  }
  return { coords: out, s, at };
}

/** How many arms a way has at a coordinate: 1 at an end, 2 passing through (0: not there). */
function armsAt(w: RawWay, c: LonLat): number {
  let arms = 0;
  const n = w.coords.length;
  for (let i = 0; i < n; i++) {
    const p = w.coords[i];
    if (p[0] !== c[0] || p[1] !== c[1]) continue;
    arms += i === 0 || i === n - 1 ? 1 : 2;
  }
  return arms;
}

/**
 * A landing: a node where the raised network meets the street and must be at 0 m. That is a junction (three arms or
 * more) with a street-level road in it. Two arms are a continuation (a bridge and its approach), never a landing; a
 * footpath does not land a road (a road can land a footbridge); a pinned node is the pin's.
 */
export function isLanding(c: LonLat, world: ElevationWorld): boolean {
  if (world.pinAt(coordKey(c))) return false;
  const all: { w: RawWay; t: Tags }[] = [];
  for (const id of world.waysAt(c)) {
    const w = world.way(id);
    const t = world.tagsOf(id);
    if (w && t && isDrawn(t)) all.push({ w, t });
  }
  const roads = all.filter((x) => !isPath(x.t));
  const use = roads.length ? roads : all;
  if (!use.some((x) => deckHeight(x.t) === 0)) return false;
  let arms = 0;
  for (const x of use) arms += armsAt(x.w, c);
  return arms >= 3;
}

class Heap {
  private k: number[] = [];
  private v: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, value: number) {
    const k = this.k;
    const v = this.v;
    let i = k.length;
    k.push(key);
    v.push(value);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = value;
  }
  pop(): [number, number] {
    const k = this.k;
    const v = this.v;
    const top: [number, number] = [k[0], v[0]];
    const key = k.pop()!;
    const value = v.pop()!;
    const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= key) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = key;
      v[i] = value;
    }
    return top;
  }
}

interface ClusterWay {
  raw: RawWay;
  top: number;
  d: ReturnType<typeof densify>;
  node: number[];
}

/**
 * Solves the cluster(s) the seed ways are in: every way connected to them through nodes that are not landings
 * (decks, pinned roads, approaches within `approachM`). Returns a profile per way of the cluster; ways the solve
 * leaves on the street come back `flat`.
 */
export function solveElevation(seeds: Iterable<number>, world: ElevationWorld, cfg: Partial<typeof ELEVATION> = {}): Map<number, WayProfile> {
  const c = { ...ELEVATION, ...cfg };
  const g = c.grade;
  const ways = new Map<number, ClusterWay>();
  const budgetOf = new Map<number, number>();
  const landing = new Map<string, boolean>();
  const landingAt = (p: LonLat, key: string) => {
    let v = landing.get(key);
    if (v === undefined) landing.set(key, (v = isLanding(p, world)));
    return v;
  };

  // ---- 1. the cluster
  const queue: [number, number][] = [];
  for (const id of seeds) queue.push([id, c.approachM]);
  while (queue.length) {
    const [id, budget] = queue.pop()!;
    if ((budgetOf.get(id) ?? -Infinity) >= budget) continue;
    const raw = world.way(id);
    const tags = world.tagsOf(id);
    if (!raw || !tags || !isDrawn(tags) || raw.coords.length < 2) continue;
    budgetOf.set(id, budget);
    let cw = ways.get(id);
    if (!cw) {
      cw = { raw, top: deckHeight(tags), d: densify(raw.coords, c.step), node: [] };
      ways.set(id, cw);
    }
    const pinned = cw.d.coords.some((p) => world.pinAt(coordKey(p)));
    const length = cw.d.s[cw.d.s.length - 1];
    const next = cw.top > 0 || pinned ? c.approachM : budget - length;
    for (const p of raw.coords) {
      const key = coordKey(p);
      if (landingAt(p, key)) continue;
      for (const o of world.waysAt(p)) {
        if (o === id) continue;
        const ot = world.tagsOf(o);
        if (!ot || !isDrawn(ot)) continue;
        const b = deckHeight(ot) > 0 ? c.approachM : next;
        if (b <= 0) continue;
        if ((budgetOf.get(o) ?? -Infinity) < b) queue.push([o, b]);
      }
    }
  }

  // ---- 2. the graph
  const index = new Map<string, number>();
  const target: number[] = [];
  const kind: NodeKind[] = [];
  const adj: number[][] = [];
  const len: number[][] = [];
  for (const cw of ways.values()) {
    const original = new Set(cw.d.at);
    for (let i = 0; i < cw.d.coords.length; i++) {
      const p = cw.d.coords[i];
      const key = coordKey(p);
      let n = index.get(key);
      if (n === undefined) {
        n = target.length;
        index.set(key, n);
        const pin = world.pinAt(key);
        if (pin) {
          kind.push(2);
          target.push(Math.max(0, pin.z));
        } else if (original.has(i) && landingAt(p, key)) {
          kind.push(1);
          target.push(0);
        } else {
          kind.push(0);
          target.push(cw.top);
        }
        adj.push([]);
        len.push([]);
      } else if (kind[n] === 0 && cw.top > target[n]) target[n] = cw.top;
      cw.node.push(n);
      if (i > 0) {
        const m = cw.node[i - 1];
        if (m !== n) {
          const l = Math.max(0.01, cw.d.s[i] - cw.d.s[i - 1]);
          adj[m].push(n);
          len[m].push(l);
          adj[n].push(m);
          len[n].push(l);
        }
      }
    }
  }
  const N = target.length;

  // ---- 3. up: decks and pins lift what is connected to them
  const h = target.slice();
  let heap = new Heap();
  for (let i = 0; i < N; i++) if (h[i] > 0) heap.push(-h[i], i);
  while (heap.size) {
    const [nk, u] = heap.pop();
    if (-nk < h[u] - 1e-9) continue;
    for (let e = 0; e < adj[u].length; e++) {
      const v = adj[u][e];
      if (kind[v] !== 0) continue;
      const cand = h[u] - g * len[u][e];
      if (cand > h[v] + 1e-9) {
        h[v] = cand;
        heap.push(-cand, v);
      }
    }
  }

  // ---- 4. down: landings and low pins hold it
  heap = new Heap();
  for (let i = 0; i < N; i++) heap.push(h[i], i);
  while (heap.size) {
    const [k, u] = heap.pop();
    if (k > h[u] + 1e-9) continue;
    for (let e = 0; e < adj[u].length; e++) {
      const v = adj[u][e];
      if (kind[v] === 2) continue;
      const cand = h[u] + g * len[u][e];
      if (cand < h[v] - 1e-9) {
        h[v] = cand;
        heap.push(cand, v);
      }
    }
  }

  // ---- 5. a pin the landings undercut. Towards each fixed node it cannot reach at `grade`, the road runs straight
  // from the pin to that node (as steep as that takes, and the profile says so); everywhere else it falls away from
  // the pin, and from those steep runs, at `grade`.
  for (let p = 0; p < N; p++) {
    if (kind[p] !== 2) continue;
    const z = h[p];
    if (z <= 0 || !adj[p].some((v, e) => z - h[v] > g * len[p][e] + 1e-6)) continue;
    const reach = z / g;
    const dist = new Map<number, number>([[p, 0]]);
    const parent = new Map<number, number>();
    const order: number[] = [];
    const need = new Map<number, number>();
    const dj = new Heap();
    dj.push(0, p);
    while (dj.size) {
      const [d, u] = dj.pop();
      if (d > (dist.get(u) ?? Infinity) + 1e-9) continue;
      if (u !== p) order.push(u);
      if (u !== p && kind[u] !== 0) {
        if (d > 0 && h[u] < z - g * d - 1e-6) {
          const slope = (z - h[u]) / d;
          for (let v = parent.get(u); v !== undefined && v !== p; v = parent.get(v)) need.set(v, Math.max(need.get(v) ?? 0, slope));
        }
        continue;
      }
      for (let e = 0; e < adj[u].length; e++) {
        const v = adj[u][e];
        const nd = d + len[u][e];
        if (nd > reach || nd >= (dist.get(v) ?? Infinity)) continue;
        dist.set(v, nd);
        parent.set(v, u);
        dj.push(nd, v);
      }
    }
    for (const v of order) {
      if (kind[v] !== 0) continue;
      const d = dist.get(v)!;
      const s = need.get(v);
      const u = parent.get(v)!;
      h[v] = Math.max(h[v], s !== undefined ? z - s * d : h[u] - g * (d - dist.get(u)!));
    }
  }

  // ---- 6. vertical curves
  let cur = h;
  for (let it = 0; it < c.smooth; it++) {
    const nx = cur.slice();
    for (let i = 0; i < N; i++) {
      if (kind[i] !== 0 || adj[i].length < 2) continue;
      // where a road branches, the two arms that carry on most evenly are the road: the branch does not pull it
      let skip = -1;
      if (adj[i].length > 2) {
        const off = adj[i].map((v, e) => Math.abs(cur[v] - cur[i]) / len[i][e]);
        const keep = off.map((_, e) => e).sort((a, b) => off[a] - off[b]).slice(0, 2);
        skip = keep[0] * 1000 + keep[1];
      }
      let sw = 0;
      let sh = 0;
      for (let e = 0; e < adj[i].length; e++) {
        if (skip >= 0 && e !== Math.floor(skip / 1000) && e !== skip % 1000) continue;
        const w = 1 / len[i][e];
        sw += w;
        sh += w * cur[adj[i][e]];
      }
      nx[i] = 0.5 * cur[i] + 0.5 * (sh / sw);
    }
    cur = nx;
  }

  const out = new Map<number, WayProfile>();
  for (const [id, cw] of ways) {
    const heights = cw.node.map((n) => (cur[n] < 0.02 ? 0 : Math.round(cur[n] * 100) / 100));
    const kinds = cw.node.map((n) => kind[n]);
    out.set(id, { way: id, coords: cw.d.coords, heights, s: cw.d.s, at: cw.d.at, kind: kinds, flat: heights.every((x) => x === 0) && !kinds.includes(2) });
  }
  return out;
}

/** A way that needs no solve: on the street, as loaded. */
export function flatProfile(way: RawWay): WayProfile {
  const s: number[] = [0];
  for (let i = 1; i < way.coords.length; i++) s.push(s[i - 1] + metres(way.coords[i - 1], way.coords[i]));
  return { way: way.id, coords: way.coords, heights: way.coords.map(() => 0), s, at: way.coords.map((_, i) => i), kind: way.coords.map(() => 0 as NodeKind), flat: true };
}

/** The height at a chainage (linear between samples). */
export function heightAt(p: WayProfile, s: number): number {
  const n = p.s.length;
  if (s <= p.s[0]) return p.heights[0];
  if (s >= p.s[n - 1]) return p.heights[n - 1];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p.s[mid] <= s) lo = mid;
    else hi = mid;
  }
  const t = (s - p.s[lo]) / (p.s[hi] - p.s[lo] || 1);
  return p.heights[lo] + (p.heights[hi] - p.heights[lo]) * t;
}

/** The sample of a profile nearest a point: where a new pin goes. */
export function nearestSample(p: WayProfile, c: LonLat): number {
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < p.coords.length; i++) {
    const d = metres(p.coords[i], c);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

export interface GradeRun {
  from: number;
  to: number;
  /** signed, rise over run, along the way's direction */
  grade: number;
}

/** The profile as runs of near-constant grade (for labels): pieces of at least `minM` metres. */
export function gradeRuns(p: WayProfile, minM = 18): GradeRun[] {
  const runs: GradeRun[] = [];
  const n = p.s.length;
  let a = 0;
  const slope = (i: number, j: number) => (p.heights[j] - p.heights[i]) / (p.s[j] - p.s[i] || 1);
  for (let i = 1; i < n; i++) {
    const whole = slope(a, i);
    const last = slope(i - 1, i);
    const end = i === n - 1;
    if (Math.abs(last - whole) > 0.012 && p.s[i - 1] - p.s[a] >= minM) {
      runs.push({ from: a, to: i - 1, grade: slope(a, i - 1) });
      a = i - 1;
    }
    if (end) runs.push({ from: a, to: i, grade: slope(a, i) });
  }
  return runs;
}

export interface Crossing {
  /** chainage on the way */
  s: number;
  other: number;
  /** our height there, and the other road's */
  z: number;
  otherZ: number;
}

/** Where a profile passes over or under another one without sharing a node (plan-view intersections). */
export function crossingsOf(p: WayProfile, others: Iterable<WayProfile>): Crossing[] {
  const out: Crossing[] = [];
  const k = Math.cos((p.coords[0][1] * Math.PI) / 180);
  const xy = (c: LonLat): [number, number] => [c[0] * k, c[1]];
  let w = Infinity, so = Infinity, e = -Infinity, n = -Infinity;
  for (const c of p.coords) {
    if (c[0] < w) w = c[0];
    if (c[0] > e) e = c[0];
    if (c[1] < so) so = c[1];
    if (c[1] > n) n = c[1];
  }
  const mine = new Set(p.at.map((i) => coordKey(p.coords[i])));
  for (const o of others) {
    if (o.way === p.way) continue;
    let hit = false;
    for (const c of o.coords) if (c[0] >= w && c[0] <= e && c[1] >= so && c[1] <= n) { hit = true; break; }
    if (!hit && o.coords.length > 1) {
      // a long segment may span the box without a vertex in it
      const a = o.coords[0];
      const b = o.coords[o.coords.length - 1];
      if (Math.max(a[0], b[0]) < w || Math.min(a[0], b[0]) > e || Math.max(a[1], b[1]) < so || Math.min(a[1], b[1]) > n) continue;
    }
    if (o.at.some((i) => mine.has(coordKey(o.coords[i])))) continue;
    for (let i = 0; i < p.coords.length - 1; i++) {
      const [ax, ay] = xy(p.coords[i]);
      const [bx, by] = xy(p.coords[i + 1]);
      for (let j = 0; j < o.coords.length - 1; j++) {
        const [cx, cy] = xy(o.coords[j]);
        const [dx, dy] = xy(o.coords[j + 1]);
        const den = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
        if (Math.abs(den) < 1e-18) continue;
        const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / den;
        const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / den;
        if (t < 0 || t >= 1 || u < 0 || u >= 1) continue;
        const s = p.s[i] + (p.s[i + 1] - p.s[i]) * t;
        const z = p.heights[i] + (p.heights[i + 1] - p.heights[i]) * t;
        const otherZ = o.heights[j] + (o.heights[j + 1] - o.heights[j]) * u;
        out.push({ s, other: o.way, z, otherZ });
      }
    }
  }
  return out.sort((a, b) => a.s - b.s);
}
