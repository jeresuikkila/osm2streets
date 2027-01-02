// Junction geometry: how far each road is cut back where three or more arms meet, and the surface that fills the
// gap. Pure.
//
// Arms are sorted around the node. Between two neighbours the left kerb of one meets the right kerb of the next at
// a corner; each arm is cut back to the farthest of its two corners (never more than its room: 45 % of the way to
// its next junction, 25 m). The junction's surface runs kerb end to kerb end around the node, through the corners.
// Arms leaving nearly together (a ramp peeling off, under 15 degrees) or nearly opposite (a road passing through)
// have no corner between them and overlap as lanes do on a merge.
import type { P3 } from "./geometry";

export interface Arm {
  way: number;
  /** chainage of the node on the way, and which way the arm leaves it: 1 towards the way's end, -1 its start */
  s: number;
  dir: 1 | -1;
  /** unit vector leaving the node, local east / north */
  dx: number;
  dy: number;
  /** metres from the way's line to its left and right kerb, looking outward along the arm */
  left: number;
  right: number;
  /** metres of road before the next junction (or the way's end) */
  room: number;
}

export interface JunctionShape {
  /** the arms, counter-clockwise from east, with the metres each is cut back */
  arms: (Arm & { trim: number })[];
  /** corner between arm i and arm i + 1 (east / north metres from the node), or null */
  corners: ([number, number] | null)[];
}

const MIN_ANGLE = (15 * Math.PI) / 180;
const MAX_ANGLE = (165 * Math.PI) / 180;
export const MAX_TRIM_M = 25;

export function junctionShape(arms: Arm[]): JunctionShape {
  const sorted = [...arms].sort((a, b) => Math.atan2(a.dy, a.dx) - Math.atan2(b.dy, b.dx));
  const n = sorted.length;
  const need = new Array<number>(n).fill(0);
  const want: ({ t: number; u: number } | null)[] = [];
  for (let i = 0; i < n; i++) {
    const a = sorted[i];
    const b = sorted[(i + 1) % n];
    let th = Math.atan2(b.dy, b.dx) - Math.atan2(a.dy, a.dx);
    if (th <= 0) th += 2 * Math.PI;
    if (n < 2 || th < MIN_ANGLE || th > MAX_ANGLE) {
      want.push(null);
      continue;
    }
    const sin = Math.sin(th);
    const cos = Math.cos(th);
    const t = Math.max(0, (b.right + a.left * cos) / sin);
    const u = Math.max(0, (a.left + b.right * cos) / sin);
    want.push({ t, u });
    need[i] = Math.max(need[i], t);
    need[(i + 1) % n] = Math.max(need[(i + 1) % n], u);
  }
  const out = sorted.map((a, i) => ({ ...a, trim: Math.max(0, Math.min(need[i], MAX_TRIM_M, a.room * 0.45)) }));
  const corners = want.map((w, i): [number, number] | null => {
    if (!w) return null;
    const a = out[i];
    const b = out[(i + 1) % n];
    // a corner an arm could not be cut back to (no room) would poke out of the surface
    if (w.t > a.trim + 0.05 || w.u > b.trim + 0.05) return null;
    return [a.dx * w.t - a.dy * a.left, a.dy * w.t + a.dx * a.left];
  });
  return { arms: out, corners };
}

/**
 * The junction's surface: for each arm, counter-clockwise, its right kerb end, its left kerb end, then the corner
 * towards the next arm. `endOf` gives an arm's two kerb ends as drawn (the way's mesh), `corner` lifts a corner
 * (metres from the node) to a position.
 */
export function junctionRing(shape: JunctionShape, endOf: (arm: Arm & { trim: number }) => { left: P3; right: P3 } | null, corner: (xy: [number, number]) => P3): P3[] | null {
  const ring: P3[] = [];
  let arms = 0;
  shape.arms.forEach((a, i) => {
    const e = endOf(a);
    if (e) {
      ring.push(e.right, e.left);
      arms++;
    }
    const c = shape.corners[i];
    if (c) ring.push(corner(c));
  });
  return arms >= 2 && ring.length >= 3 ? ring : null;
}
