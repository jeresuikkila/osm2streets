// The data-source interface: anything that can hand over the OSM ways (and tagged nodes) of a web-mercator tile.
import type { ScannedWay } from "../core/issues";
import type { RawNode, RawWay } from "../core/types";

/** What a tile holds: its ways, and the tagged nodes on or near them (optional). */
export interface TileData {
  ways: RawWay[];
  nodes?: RawNode[];
}

export interface DataSource {
  /** stable id, shown in the UI and stamped on exports and drafts ("sisumaps-osm:new-york@20261104") */
  id: string;
  /** shown on the map */
  attribution: string;
  /** zoom level of the tiles this source answers */
  tileZoom: number;
  loadTile(x: number, y: number, signal: AbortSignal): Promise<TileData>;
  /**
   * Optional: every way of the whole source a check from tags alone could flag (lane tags, bridges, tunnels, layers,
   * major roads), with a point on it, for the Issues panel's *Whole area*. Left out: only loaded roads are checked.
   */
  scan?(signal: AbortSignal): Promise<ScannedWay[]>;
}

/** [west, south, east, north] of a web-mercator tile. */
export function tileBounds(z: number, x: number, y: number): [number, number, number, number] {
  const n = 2 ** z;
  const lon = (i: number) => (i / n) * 360 - 180;
  const lat = (j: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
  return [lon(x), lat(y + 1), lon(x + 1), lat(y)];
}

export function tileOf(z: number, lon: number, lat: number): [number, number] {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}

/** Tiles covering a view, nearest the centre first, at most `max`. */
export function tilesInView(z: number, bounds: [number, number, number, number], max = 24): [number, number][] {
  const [w, s, e, n] = bounds;
  const [x0, y0] = tileOf(z, w, n);
  const [x1, y1] = tileOf(z, e, s);
  const [cx, cy] = tileOf(z, (w + e) / 2, (s + n) / 2);
  const out: [number, number][] = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([x, y]);
  out.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
  return out.slice(0, max);
}
