// One way -> what the renderer draws. Pure (plain arrays), so it runs in a worker as well as on the main thread.
//
// A way is drawn in sections: its line is cut back at every junction it passes (`Cut`s from junction.ts), and the
// junction's own surface fills the gap. Each section is a 3D polygon per lane, the paint between lanes and arrows on
// them; a raised section also has what holds it up (a bridge's slab and piers, or the walls of an approach's
// embankment) and its shadow on the street.
import { Frame, laneStrips, type P3 } from "./geometry";
import { isCovered } from "./heights";
import type { Lane, LaneUse, LonLat, RawWay } from "./types";

export type LineKind = "lane" | "centre" | "edge";

export interface LanePoly {
  way: number;
  lane: number;
  use: LaneUse;
  ring: P3[];
  covered: boolean;
  guessed: boolean;
}
export interface PaintLine {
  way: number;
  kind: LineKind;
  path: P3[];
}
export interface Deck {
  way: number;
  ring: P3[];
  thickness: number;
}
/** A vertical face (an embankment's side): four corners, any plane. */
export interface Wall {
  way: number;
  ring: P3[];
}
/** A pier under a deck: its footprint on the street and how tall it is. */
export interface Pier {
  way: number;
  ring: P3[];
  height: number;
}
export interface Shadow {
  way: number;
  ring: P3[];
}
/** A direction or turn arrow painted on a lane. */
export interface Arrow {
  way: number;
  ring: P3[];
}

/** Where a way is cut back at a junction: `before` metres up to chainage `s`, `after` metres from it. */
export interface Cut {
  s: number;
  before: number;
  after: number;
}

/** What the mesh needs of a profile (elevation.ts): the resampled line, heights, chainage. */
export interface MeshProfile {
  coords: LonLat[];
  heights: number[];
  s: number[];
}

export interface WayMesh {
  way: number;
  raised: boolean;
  covered: boolean;
  lanes: Lane[];
  polys: LanePoly[];
  lines: PaintLine[];
  decks: Deck[];
  walls: Wall[];
  piers: Pier[];
  shadows: Shadow[];
  arrows: Arrow[];
  /** the whole road's outline at the top, junctions included (hover / selection) */
  outline: P3[];
  /** the way's own line at its heights */
  centre: P3[];
  /** the kerb ends of every section, as an arm leaving a junction sees them (left and right looking away from it) */
  ends: SectionEnd[];
  /** [w, s, e, n] */
  bbox: [number, number, number, number];
}

export interface SectionEnd {
  s: number;
  dir: 1 | -1;
  left: P3;
  right: P3;
}

/** The surface of a junction: what fills the gap between the roads cut back at a node. */
export interface JunctionMesh {
  /** the node's coordinate key */
  node: string;
  at: P3;
  ring: P3[];
  raised: boolean;
  /** on a slab (every arm is a bridge); false: on the ground or an embankment */
  structure: boolean;
  covered: boolean;
  /** the ways meeting here */
  ways: number[];
}

export const DECK_THICKNESS = 0.9;
const RAISED_M = 0.05;
const PIER_EVERY_M = 26;
const ARROW_EVERY_M = 70;
const CARRIAGE = new Set<LaneUse>(["driving", "bus", "turn"]);

function paintBetween(a: Lane, b: Lane): LineKind | null {
  if (CARRIAGE.has(a.use) && CARRIAGE.has(b.use)) {
    if (a.dir !== b.dir && a.dir !== "both" && b.dir !== "both") return "centre";
    if (a.use === "turn" || b.use === "turn") return "centre";
    return "lane";
  }
  if (CARRIAGE.has(a.use) !== CARRIAGE.has(b.use) && (CARRIAGE.has(a.use) || CARRIAGE.has(b.use))) {
    const other = CARRIAGE.has(a.use) ? b : a;
    return other.use === "sidewalk" ? null : "edge";
  }
  return null;
}

/** The profile between two chainages, ends interpolated. */
export function clipProfile(p: MeshProfile, a: number, b: number): MeshProfile {
  const coords: LonLat[] = [];
  const heights: number[] = [];
  const s: number[] = [];
  const at = (q: number, i: number) => {
    const t = (q - p.s[i]) / (p.s[i + 1] - p.s[i] || 1);
    coords.push([p.coords[i][0] + (p.coords[i + 1][0] - p.coords[i][0]) * t, p.coords[i][1] + (p.coords[i + 1][1] - p.coords[i][1]) * t]);
    heights.push(p.heights[i] + (p.heights[i + 1] - p.heights[i]) * t);
    s.push(q);
  };
  const n = p.s.length;
  for (let i = 0; i < n; i++) {
    const si = p.s[i];
    if (si < a - 1e-6) {
      if (i + 1 < n && p.s[i + 1] > a + 1e-6) at(a, i);
      continue;
    }
    if (si > b + 1e-6) break;
    if (!s.length || si > s[s.length - 1] + 1e-6) {
      coords.push(p.coords[i]);
      heights.push(p.heights[i]);
      s.push(si);
    }
    if (i + 1 < n && p.s[i + 1] > b + 1e-6 && si < b - 1e-6) at(b, i);
  }
  return { coords, heights, s };
}

/** The sections a way is drawn in: what is left between its cuts. */
export function sectionsOf(length: number, cuts: Cut[]): [number, number][] {
  const out: [number, number][] = [];
  let a = 0;
  for (const c of [...cuts].sort((x, y) => x.s - y.s)) {
    const b = c.s - c.before;
    if (b - a > 0.3) out.push([a, b]);
    a = Math.max(a, c.s + c.after);
  }
  if (length - a > 0.3) out.push([a, length]);
  return out;
}

/** Arrow outlines in metres, pointing +y from (0, 0) at the tail, by turn value. */
function arrowShape(turn: string): [number, number][][] {
  const shaft = (len: number): [number, number][] => [[-0.12, 0], [0.12, 0], [0.12, len], [-0.12, len]];
  const head = (x: number, y: number, ang: number): [number, number][] => {
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    return ([[-0.42, 0], [0.42, 0], [0, 1.2]] as [number, number][]).map(([px, py]) => [x + px * c - py * s, y + px * s + py * c]);
  };
  const out: [number, number][][] = [];
  const parts = turn ? turn.split(";") : ["through"];
  const hook = (dir: 1 | -1, ang: number): [number, number][][] => {
    // a bar across from the shaft's top, then the head
    const reach = 0.75;
    const bar: [number, number][] = [[0, 1.75], [dir * reach, 1.75 + reach * Math.tan(Math.PI / 2 - Math.abs(ang))], [dir * reach, 1.99 + reach * Math.tan(Math.PI / 2 - Math.abs(ang))], [0, 1.99]];
    return [bar, head(dir * reach, 1.87 + reach * Math.tan(Math.PI / 2 - Math.abs(ang)), ang)];
  };
  let stem = 1.9;
  for (const p of parts) {
    if (p === "through" || p === "" || p === "none") {
      stem = 2.6;
      out.push(head(0, 2.6, 0));
    } else if (p === "left" || p === "sharp_left") out.push(...hook(-1, Math.PI / 2));
    else if (p === "right" || p === "sharp_right") out.push(...hook(1, -Math.PI / 2));
    else if (p === "slight_left" || p === "merge_to_left") out.push(...hook(-1, Math.PI / 4));
    else if (p === "slight_right" || p === "merge_to_right") out.push(...hook(1, -Math.PI / 4));
    else if (p === "reverse") out.push(...hook(-1, Math.PI / 2));
  }
  out.push(shaft(stem));
  return out;
}

/** A point of a 3D line at a fraction between its samples `i` and `i + 1`. */
const lerp3 = (line: P3[], i: number, t: number): P3 => [line[i][0] + (line[i + 1][0] - line[i][0]) * t, line[i][1] + (line[i + 1][1] - line[i][1]) * t, line[i][2] + (line[i + 1][2] - line[i][2]) * t];

function locate(s: number[], q: number): [number, number] {
  let i = 0;
  while (i < s.length - 2 && s[i + 1] < q) i++;
  return [i, Math.min(1, Math.max(0, (q - s[i]) / (s[i + 1] - s[i] || 1)))];
}

export interface MeshOptions {
  /** the junction cuts along the way (none: one section, end to end) */
  cuts?: Cut[];
  /** a bridge or viaduct (a slab on piers); false: an approach on an embankment */
  structure?: boolean;
  /** direction and turn arrows on the lanes */
  arrows?: boolean;
}

export function buildMesh(way: RawWay, lanes: Lane[], heights: number[] | MeshProfile, opts: MeshOptions = {}): WayMesh | null {
  const covered = isCovered(way.tags);
  let profile: MeshProfile;
  if (Array.isArray(heights)) {
    const s: number[] = [0];
    const f = new Frame(way.coords[0][0], way.coords[0][1]);
    for (let i = 1; i < way.coords.length; i++) {
      const a = f.toXY(way.coords[i - 1]);
      const b = f.toXY(way.coords[i]);
      s.push(s[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
    }
    profile = { coords: way.coords, heights, s };
  } else profile = heights;
  const raised = profile.heights.some((h) => h > RAISED_M);
  const structure = opts.structure ?? true;
  const whole = laneStrips(profile.coords, profile.heights, lanes, 0);
  if (!whole) return null;
  const outline = [...whole.edges.left, ...[...whole.edges.right].reverse()];
  const length = profile.s[profile.s.length - 1];
  const polys: LanePoly[] = [];
  const lines: PaintLine[] = [];
  const decks: Deck[] = [];
  const walls: Wall[] = [];
  const piers: Pier[] = [];
  const shadows: Shadow[] = [];
  const arrows: Arrow[] = [];
  const ends: SectionEnd[] = [];
  const sections = opts.cuts?.length ? sectionsOf(length, opts.cuts) : ([[0, length]] as [number, number][]);
  for (const [a, b] of sections) {
    const part = a <= 0 && b >= length ? profile : clipProfile(profile, a, b);
    const st = part === profile ? whole : laneStrips(part.coords, part.heights, lanes, 0);
    if (!st) continue;
    const up = part.heights.some((h) => h > RAISED_M);
    for (const s of st.strips) polys.push({ way: way.id, lane: s.lane, use: lanes[s.lane].use, ring: s.ring, covered, guessed: lanes[s.lane].source === "default" });
    for (let i = 0; i < lanes.length - 1; i++) {
      const kind = paintBetween(lanes[i], lanes[i + 1]);
      if (kind) lines.push({ way: way.id, kind, path: st.centre(st.offsets[i].right, up ? 0.03 : 0) });
    }
    const left = st.edges.left;
    const right = st.edges.right;
    ends.push({ s: a, dir: 1, left: left[0], right: right[0] }, { s: b, dir: -1, left: right[right.length - 1], right: left[left.length - 1] });
    if (up) {
      const ring = [...left, ...[...right].reverse()];
      if (part.heights.some((h) => h > 1)) shadows.push({ way: way.id, ring: ring.map(([x, y]) => [x, y, 0] as P3) });
      if (structure) {
        decks.push({ way: way.id, ring, thickness: DECK_THICKNESS });
        // piers under the slab, across the road, where there is room to stand under it
        const centre = st.centre((st.offsets[0].left + st.offsets[st.offsets.length - 1].right) / 2);
        const half = Math.max(0.6, Math.min(5, (st.offsets[st.offsets.length - 1].right - st.offsets[0].left) / 2 - 1.2));
        const span = b - a;
        const count = Math.floor(span / PIER_EVERY_M);
        for (let k = 0; k <= count; k++) {
          const q = a + (count ? (span - count * PIER_EVERY_M) / 2 + k * PIER_EVERY_M : span / 2);
          const [i, t] = locate(part.s, q);
          const c = lerp3(centre, i, t);
          const h = c[2] - DECK_THICKNESS;
          if (h < 1.6) continue;
          const f = new Frame(c[0], c[1]);
          const p0 = f.toXY([centre[i][0], centre[i][1]]);
          const p1 = f.toXY([centre[i + 1][0], centre[i + 1][1]]);
          const l = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
          const tx = (p1[0] - p0[0]) / l;
          const ty = (p1[1] - p0[1]) / l;
          const corner = (along: number, across: number): P3 => {
            const ll = f.toLonLat(tx * along - ty * across, ty * along + tx * across);
            return [ll[0], ll[1], 0];
          };
          piers.push({ way: way.id, height: h, ring: [corner(-0.55, -half), corner(0.55, -half), corner(0.55, half), corner(-0.55, half)] });
        }
      } else {
        // an embankment: a wall from the street to the road on each side
        for (const edge of [left, right])
          for (let i = 0; i < edge.length - 1; i++) {
            const p = edge[i];
            const q = edge[i + 1];
            if (p[2] < 0.15 && q[2] < 0.15) continue;
            walls.push({ way: way.id, ring: [p, q, [q[0], q[1], 0], [p[0], p[1], 0]] });
          }
      }
    }
    if (opts.arrows !== false && !covered && b - a >= 14) {
      for (let li = 0; li < lanes.length; li++) {
        const lane = lanes[li];
        if (!CARRIAGE.has(lane.use) || lane.use === "turn" || (lane.dir !== "forward" && lane.dir !== "backward")) continue;
        const line = st.centre(st.offsets[li].centre, up ? 0.04 : 0);
        const fwd = lane.dir === "forward";
        const span = b - a;
        // one before the downstream end (the turn arrow, where there is one), then one every so often upstream
        const spots: { q: number; turn: string }[] = [{ q: 9, turn: lane.turn }];
        for (let q = 9 + ARROW_EVERY_M; q < span - 6; q += ARROW_EVERY_M) spots.push({ q, turn: "" });
        for (const spot of spots) {
          if (spot.q + 3.5 > span) continue;
          const tip = fwd ? b - spot.q : a + spot.q;
          const [i, t] = locate(part.s, tip);
          const o = lerp3(line, i, t);
          const f = new Frame(o[0], o[1]);
          const p0 = f.toXY([line[i][0], line[i][1]]);
          const p1 = f.toXY([line[i + 1][0], line[i + 1][1]]);
          const l = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) || 1;
          const dir = fwd ? 1 : -1;
          const tx = ((p1[0] - p0[0]) / l) * dir;
          const ty = ((p1[1] - p0[1]) / l) * dir;
          const slope = ((line[i + 1][2] - line[i][2]) / l) * dir;
          const k = Math.min(1, lane.width / 3);
          for (const shape of arrowShape(spot.turn))
            arrows.push({
              way: way.id,
              // (x, y): x to the right of travel, y along it; the arrow's tail sits upstream of the spot
              ring: shape.map(([x, y]) => {
                const along = (y - 3.8) * k;
                const ll = f.toLonLat(tx * along + ty * x * k, ty * along - tx * x * k);
                return [ll[0], ll[1], o[2] + slope * along] as P3;
              }),
            });
        }
      }
    }
  }
  let w = Infinity, so = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of outline) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < so) so = y;
    if (y > n) n = y;
  }
  const centre = profile.coords.map((c, i) => [c[0], c[1], profile.heights[i]] as P3);
  return { way: way.id, raised, covered, lanes, polys, lines, decks, walls, piers, shadows, arrows, outline, centre, ends, bbox: [w, so, e, n] };
}
