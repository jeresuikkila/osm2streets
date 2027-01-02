// The GeoParquet OSM extracts as a data source: one SQL query per tile on a `roads.parquet` (GeoParquet 1.1 with a
// `bbox` covering column, Hilbert-sorted, so DuckDB reads only the row groups a tile touches by HTTP range request).
// The host runs the SQL (DuckDB-WASM in a browser, DuckDB in Node): the source takes a `query` function.
import type { ScannedWay } from "../core/issues";
import type { RawNode, RawWay } from "../core/types";
import { tileBounds, type DataSource, type TileData } from "./source";
import { wkbLine, wkbPoint } from "./wkb";

export type SqlRunner = (sql: string, signal: AbortSignal) => Promise<Record<string, unknown>[]>;

export interface GeoParquetOptions {
  /** URL of roads.parquet (or any file with osm_type, osm_id, tags MAP, highway, geometry WKB and bbox) */
  url: string;
  query: SqlRunner;
  id: string;
  attribution?: string;
  tileZoom?: number;
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function tileSql(url: string, bounds: [number, number, number, number]): string {
  const [w, s, e, n] = bounds.map((v) => v.toFixed(7));
  // ways with a highway tag, and the tagged highway nodes (crossings, signals, stop signs, bus stops) on them
  return `SELECT osm_type AS t, osm_id AS id, map_keys(tags) AS k, map_values(tags) AS v, geometry
FROM read_parquet(${quote(url)})
WHERE bbox.xmax >= ${w} AND bbox.xmin <= ${e} AND bbox.ymax >= ${s} AND bbox.ymin <= ${n}
  AND osm_type IN ('way', 'node') AND highway IS NOT NULL`;
}

/** How many ways a whole-extract scan returns at most (a metro area has far fewer that a tag check can flag). */
export const SCAN_LIMIT = 250_000;

/**
 * The ways of the whole file a check from tags alone could flag: any lane or layer tag, bridges and tunnels, and the
 * major roads (whose lane count may be assumed). No geometry: the bbox centre is the point to go to. Plain list
 * functions only, so any DuckDB since 0.10 runs it.
 */
export function scanSql(url: string): string {
  return `SELECT osm_id AS id, map_keys(tags) AS k, map_values(tags) AS v,
  (bbox.xmin + bbox.xmax) / 2 AS x, (bbox.ymin + bbox.ymax) / 2 AS y
FROM read_parquet(${quote(url)})
WHERE osm_type = 'way' AND highway IS NOT NULL AND (
  highway IN ('motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link')
  OR array_to_string(map_keys(tags), ',') LIKE '%lanes%'
  OR list_contains(map_keys(tags), 'layer') OR list_contains(map_keys(tags), 'bridge') OR list_contains(map_keys(tags), 'tunnel'))
LIMIT ${SCAN_LIMIT}`;
}

export function rowToScanned(row: Record<string, unknown>): ScannedWay | null {
  if (row.x == null || row.y == null) return null;
  const x = Number(row.x);
  const y = Number(row.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { id: Number(row.id), tags: tagsOf(row), at: [x, y] };
}

/** Arrow vectors (DuckDB-WASM) and plain arrays alike. */
function list(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(String);
  const t = v as { toArray?: () => ArrayLike<unknown> };
  if (typeof t.toArray === "function") return Array.from(t.toArray(), String);
  return [];
}

function tagsOf(row: Record<string, unknown>): Record<string, string> {
  const keys = list(row.k);
  const vals = list(row.v);
  const tags: Record<string, string> = {};
  for (let i = 0; i < keys.length; i++) tags[keys[i]] = vals[i] ?? "";
  return tags;
}

export function rowToWay(row: Record<string, unknown>): RawWay | null {
  if (row.t !== undefined && row.t !== "way") return null;
  const g = row.geometry;
  const coords = g instanceof Uint8Array ? wkbLine(g) : null;
  if (!coords || coords.length < 2) return null;
  return { id: Number(row.id), tags: tagsOf(row), coords };
}

export function rowToNode(row: Record<string, unknown>): RawNode | null {
  if (row.t !== "node") return null;
  const g = row.geometry;
  const coord = g instanceof Uint8Array ? wkbPoint(g) : null;
  if (!coord) return null;
  return { id: Number(row.id), tags: tagsOf(row), coord };
}

export function geoParquetSource(opts: GeoParquetOptions): DataSource {
  const z = opts.tileZoom ?? 14;
  return {
    id: opts.id,
    attribution: opts.attribution ?? "© OpenStreetMap contributors (ODbL)",
    tileZoom: z,
    async loadTile(x, y, signal) {
      const rows = await opts.query(tileSql(opts.url, tileBounds(z, x, y)), signal);
      const out: TileData = { ways: [], nodes: [] };
      for (const r of rows) {
        if (r.t === "node") {
          const nd = rowToNode(r);
          if (nd) out.nodes!.push(nd);
        } else {
          const w = rowToWay(r);
          if (w) out.ways.push(w);
        }
      }
      return out;
    },
    async scan(signal) {
      const rows = await opts.query(scanSql(opts.url), signal);
      const out: ScannedWay[] = [];
      for (const r of rows) {
        const w = rowToScanned(r);
        if (w) out.push(w);
      }
      return out;
    },
  };
}
