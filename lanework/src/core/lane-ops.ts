// Edits made on the lane model, written back as tag changes. Every op takes a way's tags and returns the changes
// (key -> value, or null to remove the key), so the tags stay the only copy and the lanes are redrawn from them. Pure.
import { laneCounts, onewayOf } from "./lanes";
import { parseInt10, splitLanes } from "./tags";
import type { DriveSide, Side, Tags } from "./types";

export type TagChanges = Record<string, string | null>;
type Dir = "forward" | "backward";

/** Per-lane list keys of a direction: `turn:lanes` on a oneway's own direction, else `turn:lanes:forward`. */
export function listKey(tags: Tags, base: string, dir: Dir): string {
  const ow = onewayOf(tags);
  return (ow === 1 && dir === "forward") || (ow === -1 && dir === "backward") ? base : `${base}:${dir}`;
}

const LIST_BASES = ["turn:lanes", "bus:lanes", "psv:lanes", "width:lanes", "access:lanes", "change:lanes", "maxspeed:lanes"];

/** Where a new lane goes in a direction's travel-order list: the kerb side (right where traffic keeps right). */
function kerbIndex(n: number, side: DriveSide) {
  return side === 1 ? n : 0;
}

function editLists(tags: Tags, dir: Dir, n: number, edit: (list: string[]) => string[]): TagChanges {
  const out: TagChanges = {};
  for (const base of LIST_BASES) {
    const key = listKey(tags, base, dir);
    const list = splitLanes(tags[key]);
    if (!list) continue;
    while (list.length < n) list.push(base === "turn:lanes" ? "none" : "");
    const next = edit(list.slice(0, n));
    out[key] = next.length && next.some((v) => v !== "" && v !== "none") ? next.join("|") : null;
  }
  return out;
}

/** Writes the lane counts back: `lanes` always, the split only on two-way roads. */
function countTags(tags: Tags, fwd: number, bwd: number, both: number): TagChanges {
  const ow = onewayOf(tags);
  if (ow !== 0) return { lanes: String(ow === 1 ? fwd : bwd), "lanes:forward": null, "lanes:backward": null };
  return {
    lanes: String(fwd + bwd + both),
    "lanes:forward": String(fwd),
    "lanes:backward": String(bwd),
    "lanes:both_ways": both ? String(both) : null,
  };
}

export function addLane(tags: Tags, dir: Dir, side: DriveSide = 1, at?: number): TagChanges {
  const c = laneCounts(tags);
  const n = dir === "forward" ? c.forward : c.backward;
  const i = at ?? kerbIndex(n, side);
  return {
    ...countTags(tags, c.forward + (dir === "forward" ? 1 : 0), c.backward + (dir === "backward" ? 1 : 0), c.bothWays),
    ...editLists(tags, dir, n, (l) => [...l.slice(0, i), "", ...l.slice(i)]),
  };
}

export function removeLane(tags: Tags, dir: Dir, side: DriveSide = 1, at?: number): TagChanges {
  const c = laneCounts(tags);
  const n = dir === "forward" ? c.forward : c.backward;
  const other = dir === "forward" ? c.backward : c.forward;
  if (n <= 0 || (n === 1 && other + c.bothWays === 0)) return {};
  const i = Math.min(n - 1, at ?? (side === 1 ? n - 1 : 0));
  return {
    ...countTags(tags, c.forward - (dir === "forward" ? 1 : 0), c.backward - (dir === "backward" ? 1 : 0), c.bothWays),
    ...editLists(tags, dir, n, (l) => l.filter((_, k) => k !== i)),
  };
}

/** A per-lane list entry ("turn:lanes" index i of a direction), creating the list when needed. */
export function setLaneValue(tags: Tags, base: string, dir: Dir, index: number, value: string): TagChanges {
  const c = laneCounts(tags);
  const n = dir === "forward" ? c.forward : c.backward;
  const key = listKey(tags, base, dir);
  const blank = base === "turn:lanes" ? "none" : "";
  const list = splitLanes(tags[key]) ?? [];
  while (list.length < n) list.push(blank);
  list.length = n;
  list[index] = value || blank;
  return { [key]: list.some((v) => v !== "" && v !== "none") ? list.join("|") : null };
}

export function setBusLane(tags: Tags, dir: Dir, index: number, bus: boolean): TagChanges {
  return setLaneValue(tags, "bus:lanes", dir, index, bus ? "designated" : "");
}

export function setTurn(tags: Tags, dir: Dir, index: number, turn: string): TagChanges {
  return setLaneValue(tags, "turn:lanes", dir, index, turn);
}

export function toggleCentreTurn(tags: Tags): TagChanges {
  const c = laneCounts(tags);
  if (c.oneway !== 0) return {};
  return countTags(tags, c.forward, c.backward, c.bothWays ? 0 : 1);
}

/** `key` (left|right|both|no) and `key:<side>` collapsed into the per-side truth, then written back as one tag. */
export function setSidewalk(tags: Tags, side: Side, on: boolean): TagChanges {
  const has = (s: Side) => {
    const sv = tags[`sidewalk:${s}`] ?? tags["sidewalk:both"];
    if (sv !== undefined) return sv === "yes";
    const v = tags.sidewalk;
    return v === "both" || v === "yes" || v === s;
  };
  const left = side === "left" ? on : has("left");
  const right = side === "right" ? on : has("right");
  const separate = (s: Side) => (tags[`sidewalk:${s}`] ?? tags["sidewalk:both"]) === "separate" || tags.sidewalk === "separate";
  const changes: TagChanges = { "sidewalk:left": null, "sidewalk:right": null, "sidewalk:both": null };
  if (!left && !right && (separate("left") || separate("right"))) {
    changes.sidewalk = "separate";
    return changes;
  }
  changes.sidewalk = left && right ? "both" : left ? "left" : right ? "right" : "no";
  return changes;
}

/** Moves `key:both` (and a plain `key` value that means both sides) onto `key:left` and `key:right`. */
function expandBoth(tags: Tags, key: string, plainMeansBoth: boolean): TagChanges {
  const out: TagChanges = {};
  const both = tags[`${key}:both`] ?? (plainMeansBoth ? tags[key] : undefined);
  if (both === undefined) return out;
  if (tags[`${key}:left`] === undefined) out[`${key}:left`] = both;
  if (tags[`${key}:right`] === undefined) out[`${key}:right`] = both;
  out[`${key}:both`] = null;
  if (plainMeansBoth && tags[key] !== undefined) out[key] = null;
  return out;
}

/** Collapses equal sides back into `key:both`. */
function collapse(tags: Tags, changes: TagChanges, key: string): TagChanges {
  const val = (k: string) => (k in changes ? changes[k] : tags[k]) ?? null;
  const l = val(`${key}:left`);
  const r = val(`${key}:right`);
  if (l !== null && l === r) return { ...changes, [`${key}:left`]: null, [`${key}:right`]: null, [`${key}:both`]: l };
  return changes;
}

export const CYCLEWAY_VALUES = ["no", "lane", "track", "separate"] as const;
export const PARKING_VALUES = ["no", "lane", "street_side", "half_on_kerb", "separate"] as const;

export function setCycleway(tags: Tags, side: Side, value: string): TagChanges {
  const plain = tags.cycleway;
  const ow = onewayOf(tags);
  let base: TagChanges = expandBoth(tags, "cycleway", plain !== undefined && ow === 0 && !plain.startsWith("opposite"));
  if (plain !== undefined && !("cycleway" in base) && ow !== 0) {
    // a plain cycleway on a oneway is on the kerb side
    base = { ...base, cycleway: null, "cycleway:right": tags["cycleway:right"] ?? plain };
  }
  const changes = { ...base, [`cycleway:${side}`]: value };
  return collapse({ ...tags }, changes, "cycleway");
}

export function setParking(tags: Tags, side: Side, value: string): TagChanges {
  const old: TagChanges = {};
  // the retired parking:lane:* scheme is moved over to parking:* on the first edit
  for (const s of ["left", "right", "both"] as const) {
    const v = tags[`parking:lane:${s}`];
    if (v === undefined) continue;
    old[`parking:lane:${s}`] = null;
    if (tags[`parking:${s}`] === undefined) {
      old[`parking:${s}`] = ["parallel", "diagonal", "perpendicular", "marked", "yes"].includes(v) ? "lane" : "no";
      if (v === "diagonal" || v === "perpendicular") old[`parking:${s}:orientation`] = v;
    }
  }
  const merged = { ...tags };
  for (const [k, v] of Object.entries(old)) if (v === null) delete merged[k]; else merged[k] = v;
  const changes = { ...old, ...expandBoth(merged, "parking", false), [`parking:${side}`]: value };
  return collapse(merged, changes, "parking");
}

export function setBusway(tags: Tags, side: Side, on: boolean): TagChanges {
  const changes = { ...expandBoth(tags, "busway", tags.busway === "lane" && onewayOf(tags) === 0), [`busway:${side}`]: on ? "lane" : null };
  if (tags.busway !== undefined) changes.busway = null;
  return collapse(tags, changes, "busway");
}

/** Height: one layer up or down. 0 removes `layer`; a road raised off the street level by hand is a bridge. */
export function shiftLayer(tags: Tags, delta: number): TagChanges {
  const cur = parseInt10(tags.layer) ?? (tags.bridge && tags.bridge !== "no" ? 1 : tags.tunnel && tags.tunnel !== "no" ? -1 : 0);
  const next = Math.max(-5, Math.min(5, cur + delta));
  const out: TagChanges = { layer: next === 0 ? null : String(next) };
  if (next > 0 && cur <= 0 && !(tags.bridge && tags.bridge !== "no")) out.bridge = "yes";
  if (next <= 0 && tags.bridge && tags.bridge !== "no") out.bridge = null;
  if (next < 0 && cur >= 0 && !(tags.tunnel && tags.tunnel !== "no")) out.tunnel = "yes";
  if (next >= 0 && tags.tunnel && tags.tunnel !== "no") out.tunnel = null;
  return out;
}

export function toggleBridge(tags: Tags): TagChanges {
  const on = tags.bridge !== undefined && tags.bridge !== "no";
  if (on) return { bridge: null, layer: (parseInt10(tags.layer) ?? 0) > 0 ? null : tags.layer ?? null };
  return { bridge: "yes", tunnel: null, layer: (parseInt10(tags.layer) ?? 0) > 0 ? tags.layer : "1" };
}

export function toggleTunnel(tags: Tags): TagChanges {
  const on = tags.tunnel !== undefined && tags.tunnel !== "no";
  if (on) return { tunnel: null, layer: (parseInt10(tags.layer) ?? 0) < 0 ? null : tags.layer ?? null };
  return { tunnel: "yes", bridge: null, layer: (parseInt10(tags.layer) ?? 0) < 0 ? tags.layer : "-1" };
}

/** Two-way -> oneway -> oneway against the way -> two-way. Direction-split tags are rewritten to match. */
export function cycleOneway(tags: Tags): TagChanges {
  const ow = onewayOf(tags);
  const c = laneCounts(tags);
  const next = ow === 0 ? 1 : ow === 1 ? -1 : 0;
  const out: TagChanges = { oneway: next === 1 ? "yes" : next === -1 ? "-1" : "no" };
  if (next !== 0) {
    const n = Math.max(1, ow === 0 ? (next === 1 ? c.forward : c.backward) || c.forward + c.backward : c.forward + c.backward);
    out.lanes = c.tagged ? String(n) : null;
    out["lanes:forward"] = null;
    out["lanes:backward"] = null;
    out["lanes:both_ways"] = null;
    for (const base of LIST_BASES) {
      const own = tags[`${base}:${next === 1 ? "forward" : "backward"}`] ?? tags[base];
      out[`${base}:forward`] = null;
      out[`${base}:backward`] = null;
      out[base] = own ?? null;
    }
  } else {
    // back to two-way: split the lanes, the old direction's lists go to that direction
    const n = c.forward + c.backward;
    if (c.tagged) Object.assign(out, { lanes: String(Math.max(2, n)), "lanes:forward": String(Math.max(1, n - Math.floor(n / 2))), "lanes:backward": String(Math.max(1, Math.floor(n / 2))) });
    for (const base of LIST_BASES) {
      if (tags[base] === undefined) continue;
      out[base] = null;
      out[`${base}:backward`] = tags[base];
    }
  }
  if (tags.highway === "motorway" || tags.junction === "roundabout") out.oneway = next === 0 ? "no" : out.oneway;
  return out;
}
