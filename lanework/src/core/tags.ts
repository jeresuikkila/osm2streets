// Small helpers for reading OSM tag values. Pure.
import type { Tags } from "./types";

const YES = new Set(["yes", "true", "1"]);

export function isYes(v: string | undefined): boolean {
  return v !== undefined && YES.has(v);
}

/** "3", "3.5", "3.5 m", "12'6\"" -> metres; null when unreadable. */
export function parseLength(v: string | undefined): number | null {
  if (v === undefined) return null;
  const s = v.trim();
  const ft = /^(\d+(?:\.\d+)?)\s*'\s*(?:(\d+(?:\.\d+)?)\s*")?$/.exec(s);
  if (ft) return (Number(ft[1]) * 12 + Number(ft[2] ?? 0)) * 0.0254;
  const m = /^(\d+(?:\.\d+)?)\s*(m|ft)?$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === "ft" ? n * 0.3048 : n;
}

/** A whole number tag ("2", "-1"); null when missing or not an integer. */
export function parseInt10(v: string | undefined): number | null {
  if (v === undefined || !/^-?\d+$/.test(v.trim())) return null;
  return Number(v.trim());
}

/** "a|b|c" -> ["a", "b", "c"] (lane lists). */
export function splitLanes(v: string | undefined): string[] | null {
  if (v === undefined) return null;
  return v.split("|").map((s) => s.trim());
}

/** A side-specific tag: `key:left` / `key:right` over `key:both` over `key` (whose value may be left/right/both). */
export function sideValue(tags: Tags, key: string, side: "left" | "right"): string | undefined {
  return tags[`${key}:${side}`] ?? tags[`${key}:both`];
}

/** Tags with the given changes: a null value removes the key. Returns the same object when nothing changes. */
export function withTags(tags: Tags, changes: Record<string, string | null>): Tags {
  let out: Tags | null = null;
  for (const [k, v] of Object.entries(changes)) {
    const cur = tags[k];
    if ((v === null && cur === undefined) || v === cur) continue;
    out ??= { ...tags };
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out ?? tags;
}

export function sameTags(a: Tags, b: Tags): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

/** The tag diff from a to b: keys set (added or changed) and keys removed. */
export function diffTags(a: Tags, b: Tags): { set: Tags; remove: string[] } {
  const set: Tags = {};
  const remove: string[] = [];
  for (const [k, v] of Object.entries(b)) if (a[k] !== v) set[k] = v;
  for (const k of Object.keys(a)) if (!(k in b)) remove.push(k);
  return { set, remove };
}
