// Projects: a named, saved edit set. A project is a draft (the net tag changes per way and the height pins) plus a
// name, a status, the place it is about and the camera it was left at. Where projects are stored is the host's
// (`ProjectStore`, ui/projects.ts); this file is the pure side both the editor and a host's server use: the shapes,
// the checks a server runs on what it is sent, and the counts a list shows. No DOM.
import type { Draft, SentChangeset } from "./history";
import type { HeightPin } from "./elevation";
import type { Tags } from "./types";
import { jsonPatch, type JsonPatch } from "./export";
import { diffTags } from "./tags";

/** Where a project is on its way out: being worked on, ready for review, sent to OSM, built into the host's streets. */
export type ProjectStatus = "draft" | "ready" | "sent" | "applied";

export const PROJECT_STATUSES: { id: ProjectStatus; label: string; hint: string }[] = [
  { id: "draft", label: "Draft", hint: "Being worked on" },
  { id: "ready", label: "Ready for review", hint: "Done: someone can check it and send it; the streets build draws it from now on" },
  { id: "sent", label: "Sent to OSM", hint: "Uploaded, or handed to JOSM" },
  { id: "applied", label: "In our streets", hint: "Built into the host's street tiles" },
];

export const isProjectStatus = (s: unknown): s is ProjectStatus => PROJECT_STATUSES.some((p) => p.id === s);

/** The camera a project was left at. */
export interface ProjectView {
  longitude: number;
  latitude: number;
  zoom: number;
  pitch?: number;
  bearing?: number;
}

/** A project as a list shows it. */
export interface ProjectSummary {
  id: string;
  name: string;
  status: ProjectStatus;
  /** what the data is about, as the host names it (a city id) */
  place: string;
  /** roads changed and height pins set */
  ways: number;
  pins: number;
  /** bumps on every save; a save names the version it started from */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedBy: string;
  updatedAt: string;
  /** the viewer may save it (else it opens as a copy to work on) */
  canEdit: boolean;
}

export interface Project extends ProjectSummary {
  draft: Draft;
  view: ProjectView | null;
  notes: string;
}

export const PROJECT_LIMITS = {
  name: 120,
  notes: 4000,
  ways: 5000,
  pins: 5000,
  tags: 200,
  tagLength: 255,
  /** uploads remembered per project */
  sent: 200,
} as const;

export const emptyDraft = (source: string): Draft => ({ version: 2, source, ways: [], pins: [] });

export function draftCounts(d: Draft | null | undefined): { ways: number; pins: number } {
  return { ways: d?.ways.length ?? 0, pins: d?.pins?.length ?? 0 };
}

/** "3 roads · 2 pins", "No changes yet" */
export function describeCounts(ways: number, pins: number): string {
  const parts: string[] = [];
  if (ways) parts.push(`${ways} ${ways === 1 ? "road" : "roads"}`);
  if (pins) parts.push(`${pins} ${pins === 1 ? "pin" : "pins"}`);
  return parts.length ? parts.join(" · ") : "No changes yet";
}

/** A name for a new project: the place and the day. */
export function defaultProjectName(placeName: string, now = new Date()): string {
  const day = now.toLocaleDateString("en", { month: "short", day: "numeric" });
  return `${placeName} lanes, ${day}`;
}

/** A short relative time: "just now", "5 min ago", "3 h ago", "Dec 1". */
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, (now - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString("en", { month: "short", day: "numeric", ...(s > 300 * 86400 ? { year: "numeric" } : {}) });
}

function checkTags(t: unknown, where: string): Tags | string {
  if (!t || typeof t !== "object" || Array.isArray(t)) return `${where}: tags must be an object`;
  const out: Tags = {};
  const entries = Object.entries(t as Record<string, unknown>);
  if (entries.length > PROJECT_LIMITS.tags) return `${where}: more than ${PROJECT_LIMITS.tags} tags`;
  for (const [k, v] of entries) {
    if (typeof v !== "string" || !k || k.length > PROJECT_LIMITS.tagLength || v.length > PROJECT_LIMITS.tagLength) return `${where}: bad tag ${k.slice(0, 40)}`;
    out[k] = v;
  }
  return out;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** A draft as a server receives it: checked field by field and rebuilt (nothing else kept). A string is the problem. */
export function parseDraft(raw: unknown): Draft | string {
  if (!raw || typeof raw !== "object") return "draft must be an object";
  const d = raw as Record<string, unknown>;
  if (d.version !== 1 && d.version !== 2) return "draft version must be 1 or 2";
  if (typeof d.source !== "string" || d.source.length > 300) return "draft source must be the data source id";
  if (!Array.isArray(d.ways)) return "draft ways must be a list";
  if (d.ways.length > PROJECT_LIMITS.ways) return `at most ${PROJECT_LIMITS.ways} roads per project`;
  const ways: Draft["ways"] = [];
  for (const w of d.ways as unknown[]) {
    const o = w as Record<string, unknown>;
    if (!o || !Number.isSafeInteger(o.id) || (o.id as number) <= 0) return "a road needs its OSM way id";
    const base = checkTags(o.base, `way ${o.id} base`);
    if (typeof base === "string") return base;
    const tags = checkTags(o.tags, `way ${o.id} tags`);
    if (typeof tags === "string") return tags;
    ways.push({ id: o.id as number, base, tags });
  }
  const pins: HeightPin[] = [];
  if (d.pins !== undefined) {
    if (!Array.isArray(d.pins)) return "draft pins must be a list";
    if (d.pins.length > PROJECT_LIMITS.pins) return `at most ${PROJECT_LIMITS.pins} pins per project`;
    for (const p of d.pins as unknown[]) {
      const o = p as Record<string, unknown>;
      if (!o || !Number.isSafeInteger(o.way) || !finite(o.lon) || !finite(o.lat) || !finite(o.z)) return "a pin needs way, lon, lat and z";
      if (Math.abs(o.lon as number) > 180 || Math.abs(o.lat as number) > 90 || Math.abs(o.z as number) > 1000) return "a pin is out of range";
      pins.push({ way: o.way as number, lon: o.lon as number, lat: o.lat as number, z: o.z as number });
    }
  }
  const sent: SentChangeset[] = [];
  if (d.sent !== undefined) {
    if (!Array.isArray(d.sent)) return "draft sent must be a list";
    if (d.sent.length > PROJECT_LIMITS.sent) return `at most ${PROJECT_LIMITS.sent} uploads per project`;
    let n = 0;
    for (const c of d.sent as unknown[]) {
      const o = c as Record<string, unknown>;
      if (!o || !Number.isSafeInteger(o.changeset) || (o.changeset as number) <= 0) return "an upload needs its changeset id";
      if (typeof o.at !== "string" || o.at.length > 40 || !Number.isFinite(Date.parse(o.at))) return "an upload needs its time";
      if (!Array.isArray(o.ways)) return "an upload's ways must be a list";
      n += o.ways.length;
      if (n > PROJECT_LIMITS.ways) return `at most ${PROJECT_LIMITS.ways} uploaded roads per project`;
      const ways: SentChangeset["ways"] = [];
      for (const w of o.ways as unknown[]) {
        const x = w as Record<string, unknown>;
        if (!x || !Number.isSafeInteger(x.id) || (x.id as number) <= 0) return "an uploaded road needs its OSM way id";
        const set = checkTags(x.set, `uploaded way ${x.id}`);
        if (typeof set === "string") return set;
        if (!Array.isArray(x.remove) || x.remove.length > PROJECT_LIMITS.tags || x.remove.some((k) => typeof k !== "string" || !k || k.length > PROJECT_LIMITS.tagLength))
          return `uploaded way ${x.id}: bad removed keys`;
        ways.push({ id: x.id as number, set, remove: x.remove as string[] });
      }
      sent.push({ changeset: o.changeset as number, at: o.at, ways });
    }
  }
  return { version: 2, source: d.source, ways, pins, ...(sent.length ? { sent } : {}) };
}

export function parseView(raw: unknown): ProjectView | null | string {
  if (raw === null || raw === undefined) return null;
  const v = raw as Record<string, unknown>;
  if (!finite(v.longitude) || !finite(v.latitude) || !finite(v.zoom)) return "view needs longitude, latitude and zoom";
  if (Math.abs(v.longitude) > 180 || Math.abs(v.latitude) > 90 || v.zoom < 0 || v.zoom > 24) return "view is out of range";
  const out: ProjectView = { longitude: v.longitude, latitude: v.latitude, zoom: v.zoom };
  if (finite(v.pitch)) out.pitch = Math.max(0, Math.min(85, v.pitch));
  if (finite(v.bearing)) out.bearing = ((v.bearing % 360) + 360) % 360;
  return out;
}

export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/\s+/g, " ").trim().slice(0, PROJECT_LIMITS.name);
  return s || null;
}

/** Two drafts with the same net changes (the order of ways and pins aside). */
export function sameDraft(a: Draft | null, b: Draft | null): boolean {
  if (!a || !b) return a === b;
  const key = (d: Draft) =>
    JSON.stringify([
      [...d.ways].sort((x, y) => x.id - y.id).map((w) => [w.id, Object.entries(w.tags).sort(), Object.entries(w.base).sort()]),
      [...(d.pins ?? [])].map((p) => [p.way, p.lon, p.lat, p.z]).sort(),
      (d.sent ?? []).map((c) => c.changeset),
    ]);
  return key(a) === key(b);
}

/**
 * A draft as the JSON patch pipelines read (`lanework-patch`, export.ts): what was uploaded from it first, then the
 * edits since, one entry per way (a later change to a key wins); ways whose tags end where they began are left out.
 * The host's streets build takes these (the sisumaps streets pipeline's `--patches`), so an upload stays drawn until
 * the host's data has it.
 */
export function draftPatch(d: Draft, now = new Date()): JsonPatch {
  const byId = new Map<number, { set: Tags; remove: string[] }>();
  const add = (id: number, set: Tags, remove: readonly string[]) => {
    const e = byId.get(id) ?? { set: {}, remove: [] };
    for (const k of remove) {
      delete e.set[k];
      if (!e.remove.includes(k)) e.remove.push(k);
    }
    for (const [k, v] of Object.entries(set)) {
      e.set[k] = v;
      e.remove = e.remove.filter((r) => r !== k);
    }
    byId.set(id, e);
  };
  for (const c of d.sent ?? []) for (const w of c.ways) add(w.id, w.set, w.remove);
  for (const w of d.ways) {
    const diff = diffTags(w.base, w.tags);
    add(w.id, diff.set, diff.remove);
  }
  const changes = [...byId]
    .filter(([, e]) => Object.keys(e.set).length || e.remove.length)
    .map(([id, e]) => ({ id, base: {}, tags: {}, set: e.set, remove: e.remove }));
  return jsonPatch(changes, d.source, now, d.pins ?? []);
}

/** The record of one upload: the uploaded ways' diffs as they were in the draft. */
export function sentRecord(d: Draft, ids: readonly number[], changeset: number, now = new Date()): SentChangeset {
  const want = new Set(ids);
  const ways = d.ways
    .filter((w) => want.has(w.id))
    .map((w) => ({ id: w.id, ...diffTags(w.base, w.tags) }))
    .filter((w) => Object.keys(w.set).length || w.remove.length);
  return { changeset, at: now.toISOString(), ways };
}
