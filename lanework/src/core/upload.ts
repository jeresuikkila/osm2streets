// Uploading the change set to the OSM API (0.6): one changeset, one osmChange, closed at the end. Pure apart from
// the injected fetch, so it is tested without a server. ARCHITECTURE.md, "Sending edits to OSM".
import { osmChange, parseOsmWays, type OsmChangeResult, type OsmWay } from "./export";
import type { WayChange } from "./history";
import type { Tags } from "./types";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The OSM API's own limits on changeset tags. */
const MAX_TAG = 255;

export interface ChangesetMeta {
  comment: string;
  /** "#lanework #maproulette" or "lanework,maproulette" */
  hashtags?: string;
  source?: string;
  createdBy: string;
  /** imagery_used, locale, host... */
  extra?: Tags;
}

export function changesetTags(meta: ChangesetMeta): Tags {
  const tags: Tags = { created_by: meta.createdBy, comment: meta.comment.trim() };
  const hashtags = (meta.hashtags ?? "")
    .split(/[\s,;]+/)
    .map((h) => h.replace(/^#/, ""))
    .filter(Boolean)
    .map((h) => `#${h}`);
  if (hashtags.length) tags.hashtags = hashtags.join(";");
  if (meta.source?.trim()) tags.source = meta.source.trim();
  for (const [k, v] of Object.entries(meta.extra ?? {})) if (v) tags[k] = v;
  for (const k of Object.keys(tags)) tags[k] = tags[k].slice(0, MAX_TAG);
  return tags;
}

export function changesetXml(tags: Tags): string {
  const tg = Object.keys(tags)
    .map((k) => `    <tag k="${esc(k)}" v="${esc(tags[k])}"/>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<osm>\n  <changeset>\n${tg}\n  </changeset>\n</osm>\n`;
}

/** A changeset comment from the change set ("Lane tags on 3 roads (Park Avenue, 5th Avenue...)"). */
export function defaultComment(changes: WayChange[]): string {
  const keys = new Set<string>();
  for (const c of changes) for (const k of [...Object.keys(c.set), ...c.remove]) keys.add(k);
  const what: string[] = [];
  if ([...keys].some((k) => /^(lanes|turn:lanes|bus:lanes|psv:lanes|width|change:lanes)/.test(k))) what.push("lanes");
  if ([...keys].some((k) => /^(layer|bridge|tunnel|covered)$/.test(k))) what.push("road levels");
  if ([...keys].some((k) => /^(sidewalk|cycleway|parking|busway|shoulder)/.test(k))) what.push("kerb-side features");
  if ([...keys].some((k) => k === "oneway")) what.push("oneway");
  if (!what.length) what.push("tags");
  const names = [...new Set(changes.map((c) => c.tags.name).filter(Boolean))].slice(0, 3);
  const n = changes.length;
  const list = what.length > 1 ? `${what.slice(0, -1).join(", ")} and ${what[what.length - 1]}` : what[0];
  const head = `${list[0].toUpperCase()}${list.slice(1)} on ${n} road${n === 1 ? "" : "s"}`;
  return names.length ? `${head} (${names.join(", ")}${changes.length > names.length ? "…" : ""})` : head;
}

/** `diffResult` of an upload: each way's new version. */
export function parseDiffResult(xml: string): { id: number; version: number }[] {
  const out: { id: number; version: number }[] = [];
  const re = /<way\b[^>]*\bold_id="(-?\d+)"[^>]*?(?:\bnew_version="(\d+)")?[^>]*\/?>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const v = /\bnew_version="(\d+)"/.exec(m[0]);
    if (v) out.push({ id: Number(m[1]), version: Number(v[1]) });
  }
  return out;
}

export interface UploadOptions {
  /** the API root, e.g. https://api.openstreetmap.org or https://master.apis.dev.openstreetmap.org */
  api: string;
  /** an OAuth 2 access token with the write_api scope */
  token: string;
  changes: WayChange[];
  meta: ChangesetMeta;
  fetcher?: typeof fetch;
  /** progress for the UI */
  onStep?: (step: "fetching" | "opening" | "uploading" | "closing", detail?: string) => void;
}

export interface UploadResult {
  changeset: number;
  /** ways uploaded, with their new versions */
  uploaded: { id: number; version: number }[];
  /** what was left out, as osmChange() found it */
  conflicts: OsmChangeResult["conflicts"];
  missing: number[];
}

export class UploadError extends Error {
  constructor(message: string, readonly status: number, readonly body: string, readonly changeset?: number) {
    super(message);
  }
}

async function call(fetcher: typeof fetch, url: string, init: RequestInit, what: string, changeset?: number): Promise<string> {
  const res = await fetcher(url, init);
  const body = await res.text();
  if (!res.ok) {
    // 409: the changeset was closed, or a way's version moved on since we read it; 412: a precondition (a node of a
    // way is gone); 429 / 509: rate limits
    throw new UploadError(`${what}: OSM API ${res.status}${body ? ` (${body.slice(0, 200)})` : ""}`, res.status, body, changeset);
  }
  return body;
}

/**
 * Uploads the change set. Reads every changed way's current version first (with the token, so a fresh read, not a
 * cache), leaves out the conflicting and deleted ones, then opens a changeset, uploads one osmChange and closes it,
 * also when the upload fails.
 */
export async function uploadChanges(o: UploadOptions): Promise<UploadResult> {
  const f = o.fetcher ?? fetch;
  const auth = { Authorization: `Bearer ${o.token}` };
  if (!o.changes.length) throw new Error("Nothing to upload");
  if (!o.meta.comment.trim()) throw new Error("A changeset needs a comment");

  o.onStep?.("fetching");
  const current: OsmWay[] = [];
  const ids = o.changes.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 700) {
    const res = await f(`${o.api}/api/0.6/ways.json?ways=${ids.slice(i, i + 700).join(",")}`, { headers: { ...auth, Accept: "application/json" } });
    if (res.status === 404 || res.status === 410) {
      // one missing way fails the whole multi-fetch: read them one by one
      for (const id of ids.slice(i, i + 700)) {
        const r = await f(`${o.api}/api/0.6/way/${id}.json`, { headers: { ...auth, Accept: "application/json" } });
        if (r.ok) current.push(...parseOsmWays(await r.json()));
      }
      continue;
    }
    if (!res.ok) throw new UploadError(`Reading the current ways: OSM API ${res.status}`, res.status, await res.text());
    current.push(...parseOsmWays(await res.json()));
  }
  const dry = osmChange(o.changes, current);
  const writable = o.changes.length - new Set(dry.conflicts.map((c) => c.id)).size - dry.missing.length;
  if (writable <= 0) return { changeset: 0, uploaded: [], conflicts: dry.conflicts, missing: dry.missing };

  o.onStep?.("opening");
  const xmlHeaders = { ...auth, "Content-Type": "text/xml; charset=utf-8" };
  const id = Number(await call(f, `${o.api}/api/0.6/changeset/create`, { method: "PUT", headers: xmlHeaders, body: changesetXml(changesetTags(o.meta)) }, "Opening the changeset"));
  if (!Number.isFinite(id) || id <= 0) throw new UploadError("Opening the changeset: no id in the answer", 0, "");
  try {
    o.onStep?.("uploading", `changeset ${id}`);
    const r = osmChange(o.changes, current, o.meta.createdBy, id);
    const diff = await call(f, `${o.api}/api/0.6/changeset/${id}/upload`, { method: "POST", headers: xmlHeaders, body: r.xml }, "Uploading", id);
    return { changeset: id, uploaded: parseDiffResult(diff), conflicts: r.conflicts, missing: r.missing };
  } finally {
    o.onStep?.("closing");
    await f(`${o.api}/api/0.6/changeset/${id}/close`, { method: "PUT", headers: auth }).catch(() => undefined);
  }
}
