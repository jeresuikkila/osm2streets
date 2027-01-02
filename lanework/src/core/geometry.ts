// Polyline offsets in a local metre frame and the lane strips of a way as 3D polygons. Pure.
import { laneOffsets } from "./lanes";
import type { Lane, LonLat } from "./types";

export type P3 = [number, number, number];

/** East-north metres around an origin (cos(lat) scaled), and back. */
export class Frame {
  readonly kx: number;
  readonly ky = 110_540;
  constructor(readonly lon0: number, readonly lat0: number) {
    this.kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  }
  toXY(c: LonLat): [number, number] {
    return [(c[0] - this.lon0) * this.kx, (c[1] - this.lat0) * this.ky];
  }
  toLonLat(x: number, y: number): LonLat {
    return [this.lon0 + x / this.kx, this.lat0 + y / this.ky];
  }
}

/** Drops consecutive repeated points (heights kept in step). */
export function dedupe(coords: LonLat[], heights: number[]): { coords: LonLat[]; heights: number[] } {
  const c: LonLat[] = [];
  const h: number[] = [];
  for (let i = 0; i < coords.length; i++) {
    const p = coords[i];
    const q = c[c.length - 1];
    if (q && q[0] === p[0] && q[1] === p[1]) continue;
    c.push(p);
    h.push(heights[i] ?? 0);
  }
  return { coords: c, heights: h };
}

/**
 * Unit normals (to the right of the direction of travel) per vertex, with the mitre scale at bends (capped, so a
 * hairpin does not shoot out a spike).
 */
export function vertexNormals(xy: [number, number][]): { nx: number; ny: number; k: number }[] {
  const n = xy.length;
  const seg: [number, number][] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = xy[i + 1][0] - xy[i][0];
    const dy = xy[i + 1][1] - xy[i][1];
    const l = Math.hypot(dx, dy) || 1;
    // right-hand normal of (dx, dy) is (dy, -dx)
    seg.push([dy / l, -dx / l]);
  }
  const out: { nx: number; ny: number; k: number }[] = [];
  for (let i = 0; i < n; i++) {
    const a = seg[Math.max(0, i - 1)];
    const b = seg[Math.min(seg.length - 1, i)];
    let nx = a[0] + b[0];
    let ny = a[1] + b[1];
    const l = Math.hypot(nx, ny);
    if (l < 1e-6) {
      out.push({ nx: b[0], ny: b[1], k: 1 });
      continue;
    }
    nx /= l;
    ny /= l;
    const cos = nx * b[0] + ny * b[1];
    out.push({ nx, ny, k: Math.min(3, 1 / Math.max(cos, 1e-3)) });
  }
  return out;
}

/** The line `offset` metres to the right of the polyline (negative: left), with z per vertex. */
export function offsetLine(frame: Frame, xy: [number, number][], normals: ReturnType<typeof vertexNormals>, heights: number[], offset: number, lift = 0): P3[] {
  return xy.map(([x, y], i) => {
    const { nx, ny, k } = normals[i];
    const [lon, lat] = frame.toLonLat(x + nx * offset * k, y + ny * offset * k);
    return [lon, lat, heights[i] + lift];
  });
}

export interface LaneStrip {
  lane: number;
  ring: P3[];
}

/** One closed ring per lane: its left edge along the way, then its right edge back. */
export function laneStrips(coords: LonLat[], heights: number[], lanes: Lane[], lift = 0): { strips: LaneStrip[]; edges: { left: P3[]; right: P3[] }; offsets: ReturnType<typeof laneOffsets>; centre: (o: number, lift?: number) => P3[] } | null {
  const d = dedupe(coords, heights);
  if (d.coords.length < 2 || !lanes.length) return null;
  const frame = new Frame(d.coords[0][0], d.coords[0][1]);
  const xy = d.coords.map((c) => frame.toXY(c));
  const normals = vertexNormals(xy);
  const offsets = laneOffsets(lanes);
  const line = (o: number, l = lift) => offsetLine(frame, xy, normals, d.heights, o, l);
  const strips: LaneStrip[] = offsets.map((o, i) => {
    const left = line(o.left);
    const right = line(o.right);
    return { lane: i, ring: [...left, ...right.reverse()] };
  });
  const edges = { left: line(offsets[0].left), right: line(offsets[offsets.length - 1].right) };
  return { strips, edges, offsets, centre: line };
}
