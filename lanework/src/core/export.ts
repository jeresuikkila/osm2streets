// The change set out of Lanework: JOSM remote control, osmChange XML, a JSON patch. Pure (the OSM API fetch is
// handed in).
import type { HeightPin } from "./elevation";
import type { WayChange } from "./history";
import type { Tags } from "./types";

/** JOSM remote control (http://127.0.0.1:8111): load the current way from OSM and set our tags on it. */
export function josmUrl(change: WayChange, port = 8111): string {
  const pairs = [...Object.entries(change.set).map(([k, v]) => `${k}=${v}`), ...change.remove.map((k) => `${k}=`)];
  const q = new URLSearchParams({ objects: `w${change.id}`, relation_members: "false", referrers: "false" });
  // JOSM splits addtags on "|": a value with "|" (turn:lanes...) must be escaped as %7C inside the parameter, and the
  // pairs joined with a literal "|", so it is appended by hand
  const addtags = pairs.map((p) => encodeURIComponent(p)).join("|");
  return `http://127.0.0.1:${port}/load_object?${q.toString()}&addtags=${addtags}`;
}

export interface JsonPatch {
  format: "lanework-patch";
  /** 2 adds `heights`; a version 1 reader that ignores unknown keys still gets the tags */
  version: 1 | 2;
  source: string;
  created: string;
  ways: { id: number; set: Tags; remove: string[] }[];
  /**
   * Height pins: "the road network is at z metres above the street level at this point of this way". Not OSM data
   * (OSM has no tag for a profile): for pipelines that build streets, which hold these points and ramp between them.
   */
  heights?: { way: number; lon: number; lat: number; z: number }[];
}

export function jsonPatch(changes: WayChange[], source: string, now = new Date(), pins: HeightPin[] = []): JsonPatch {
  const patch: JsonPatch = { format: "lanework-patch", version: pins.length ? 2 : 1, source, created: now.toISOString(), ways: changes.map((c) => ({ id: c.id, set: c.set, remove: c.remove })) };
  if (pins.length) patch.heights = pins.map((p) => ({ way: p.way, lon: p.lon, lat: p.lat, z: p.z }));
  return patch;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A way as the OSM API returns it (current version). */
export interface OsmWay {
  id: number;
  version: number;
  changeset?: number;
  nodes: number[];
  tags: Tags;
}

/** Parses `/api/0.6/ways?ways=1,2` JSON (`Accept: application/json`). */
export function parseOsmWays(json: unknown): OsmWay[] {
  const els = (json as { elements?: unknown[] })?.elements ?? [];
  return els
    .filter((e): e is { type: string; id: number; version: number; nodes: number[]; tags?: Tags } => (e as { type?: string }).type === "way")
    .map((e) => ({ id: e.id, version: e.version, nodes: e.nodes, tags: e.tags ?? {} }));
}

export interface OsmChangeResult {
  xml: string;
  /** ways whose current OSM tags no longer match what we loaded (edited in OSM since the extract) */
  conflicts: { id: number; key: string; ours: string | undefined; theirs: string | undefined }[];
  missing: number[];
}

/**
 * osmChange `<modify>` for each changed way: the current OSM way (version, nodes) with our changes applied to its
 * current tags. A key we change that someone else changed too is a conflict; such ways are left out.
 */
/** `changeset`: the open changeset an upload goes into (left out for a file to open in JOSM). */
export function osmChange(changes: WayChange[], current: OsmWay[], generator = "Lanework", changeset?: number): OsmChangeResult {
  const byId = new Map(current.map((w) => [w.id, w]));
  const conflicts: OsmChangeResult["conflicts"] = [];
  const missing: number[] = [];
  const ways: string[] = [];
  for (const c of changes) {
    const w = byId.get(c.id);
    if (!w) {
      missing.push(c.id);
      continue;
    }
    const touched = new Set([...Object.keys(c.set), ...c.remove]);
    const clash = [...touched].filter((k) => w.tags[k] !== c.base[k]);
    if (clash.length) {
      for (const k of clash) conflicts.push({ id: c.id, key: k, ours: c.base[k], theirs: w.tags[k] });
      continue;
    }
    const tags = { ...w.tags, ...c.set };
    for (const k of c.remove) delete tags[k];
    const nd = w.nodes.map((n) => `      <nd ref="${n}"/>`).join("\n");
    const tg = Object.keys(tags)
      .sort()
      .map((k) => `      <tag k="${esc(k)}" v="${esc(tags[k])}"/>`)
      .join("\n");
    ways.push(`    <way id="${w.id}" version="${w.version}"${changeset ? ` changeset="${changeset}"` : ""}>\n${nd}\n${tg}\n    </way>`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<osmChange version="0.6" generator="${esc(generator)}">\n  <modify>\n${ways.join("\n")}\n  </modify>\n</osmChange>\n`;
  return { xml, conflicts, missing };
}

/** OSM API: the current versions of ways, 700 per call (the API's limit is 725). */
export async function fetchOsmWays(ids: number[], fetcher: typeof fetch = fetch, api = "https://api.openstreetmap.org"): Promise<OsmWay[]> {
  const out: OsmWay[] = [];
  for (let i = 0; i < ids.length; i += 700) {
    const res = await fetcher(`${api}/api/0.6/ways.json?ways=${ids.slice(i, i + 700).join(",")}`, { headers: { Accept: "application/json" } });
    if (res.status === 404 || res.status === 410) continue;
    if (!res.ok) throw new Error(`OSM API ${res.status}`);
    out.push(...parseOsmWays(await res.json()));
  }
  return out;
}
