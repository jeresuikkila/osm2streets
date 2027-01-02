// Tag consistency checks for the lane tags Lanework edits. Pure.
import { laneCounts, onewayOf } from "./lanes";
import { parseInt10, parseLength, splitLanes } from "./tags";
import type { Tags } from "./types";

export interface Issue {
  level: "error" | "warning";
  key: string;
  message: string;
}

const TURNS = new Set(["", "none", "left", "slight_left", "sharp_left", "through", "right", "slight_right", "sharp_right", "reverse", "merge_to_left", "merge_to_right"]);

export function validate(tags: Tags): Issue[] {
  const out: Issue[] = [];
  if (!tags.highway) return out;
  const ow = onewayOf(tags);
  const total = parseInt10(tags.lanes);
  const fwd = parseInt10(tags["lanes:forward"]);
  const bwd = parseInt10(tags["lanes:backward"]);
  const both = parseInt10(tags["lanes:both_ways"]) ?? 0;
  if (tags.lanes !== undefined && (total === null || total < 1)) out.push({ level: "error", key: "lanes", message: `lanes=${tags.lanes} is not a whole number of lanes` });
  if (ow === 0 && total !== null && fwd !== null && bwd !== null && fwd + bwd + both !== total)
    out.push({ level: "error", key: "lanes", message: `lanes=${total} but forward ${fwd} + backward ${bwd}${both ? ` + both ways ${both}` : ""} = ${fwd + bwd + both}` });
  if (ow !== 0 && (fwd !== null || bwd !== null)) out.push({ level: "warning", key: "lanes:forward", message: "a oneway road needs no lanes:forward / lanes:backward" });
  const counts = laneCounts(tags);
  const lists: [string, number][] = ow === 0
    ? [["forward", counts.forward], ["backward", counts.backward]]
    : [["", ow === 1 ? counts.forward : counts.backward]];
  for (const base of ["turn:lanes", "bus:lanes", "psv:lanes", "width:lanes"]) {
    for (const [dir, n] of lists) {
      const key = dir ? `${base}:${dir}` : base;
      const list = splitLanes(tags[key]);
      if (!list) continue;
      if (list.length !== n) out.push({ level: "error", key, message: `${key} lists ${list.length} lanes, the road has ${n}` });
      if (base === "turn:lanes") for (const v of list) for (const t of v.split(";")) if (!TURNS.has(t)) out.push({ level: "warning", key, message: `unknown turn "${t}"` });
      if (base === "width:lanes") for (const v of list) if (v && parseLength(v) === null) out.push({ level: "warning", key, message: `width "${v}" is not a length` });
    }
    if (ow === 0 && tags[base] !== undefined) out.push({ level: "warning", key: base, message: `${base} on a two-way road: use ${base}:forward / :backward` });
  }
  const layer = parseInt10(tags.layer);
  if (tags.layer !== undefined && layer === null) out.push({ level: "error", key: "layer", message: `layer=${tags.layer} is not a whole number` });
  if (tags.bridge && tags.bridge !== "no" && layer !== null && layer < 0) out.push({ level: "warning", key: "layer", message: "a bridge with a negative layer" });
  if (tags.tunnel && tags.tunnel !== "no" && layer !== null && layer > 0) out.push({ level: "warning", key: "layer", message: "a tunnel with a positive layer" });
  if (tags.width !== undefined && parseLength(tags.width) === null) out.push({ level: "warning", key: "width", message: `width=${tags.width} is not a length` });
  return out;
}
