// One way -> what the renderer draws: a 3D polygon per lane, the paint between lanes, a deck slab and height stems
// under raised roads. Pure (plain arrays), so it runs in a worker as well as on the main thread.
import { laneStrips, type P3 } from "./geometry";
import { isCovered } from "./heights";
import type { Lane, LaneUse, RawWay } from "./types";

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
export interface Stem {
  way: number;
  from: P3;
  to: P3;
}

export interface WayMesh {
  way: number;
  raised: boolean;
  covered: boolean;
  lanes: Lane[];
  polys: LanePoly[];
  lines: PaintLine[];
  deck: Deck | null;
  stems: Stem[];
  /** the outline at the top (for hover / selection outlines) */
  outline: P3[];
  /** [w, s, e, n] */
  bbox: [number, number, number, number];
}

export const DECK_THICKNESS = 0.9;
const RAISED_M = 0.05;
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

export function buildMesh(way: RawWay, lanes: Lane[], heights: number[]): WayMesh | null {
  const covered = isCovered(way.tags);
  const raised = heights.some((h) => h > RAISED_M);
  // paint and lanes on a deck sit a few cm over it; the street level stays at 0
  const s = laneStrips(way.coords, heights, lanes, 0);
  if (!s) return null;
  const polys: LanePoly[] = s.strips.map((st) => ({ way: way.id, lane: st.lane, use: lanes[st.lane].use, ring: st.ring, covered, guessed: lanes[st.lane].source === "default" }));
  const lines: PaintLine[] = [];
  for (let i = 0; i < lanes.length - 1; i++) {
    const kind = paintBetween(lanes[i], lanes[i + 1]);
    if (kind) lines.push({ way: way.id, kind, path: s.centre(s.offsets[i].right, raised ? 0.03 : 0) });
  }
  const outline = [...s.edges.left, ...[...s.edges.right].reverse()];
  let deck: Deck | null = null;
  const stems: Stem[] = [];
  if (raised) {
    deck = { way: way.id, ring: outline, thickness: DECK_THICKNESS };
    const centre = s.centre(0);
    // a stem at every vertex high enough to stand under its deck, at most one per 12 m along the way
    let lastAt: P3 | null = null;
    for (const p of centre) {
      if (p[2] < DECK_THICKNESS + 0.3) continue;
      if (lastAt && Math.hypot((p[0] - lastAt[0]) * 85_000, (p[1] - lastAt[1]) * 111_000) < 12) continue;
      stems.push({ way: way.id, from: [p[0], p[1], 0], to: [p[0], p[1], p[2] - DECK_THICKNESS] });
      lastAt = p;
    }
  }
  let w = Infinity, so = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of outline) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < so) so = y;
    if (y > n) n = y;
  }
  return { way: way.id, raised, covered, lanes, polys, lines, deck, stems, outline, bbox: [w, so, e, n] };
}
