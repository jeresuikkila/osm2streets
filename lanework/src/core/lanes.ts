// Tags -> lanes: the lane model of one way, left to right looking along the way's own direction. Pure.
//
// Order: [left kerb side, outward first: sidewalk, parking, track, lane...] [driving lanes] [right side ...], with the
// driving lanes as backward | centre turn | forward where traffic keeps right and forward | centre | backward where it
// keeps left. Forward lanes are listed in travel order (leftmost first); backward lanes look reversed from the way's
// direction. Defaults follow osm2streets' osm2lanes where a tag is missing (a two-way road has one lane each way, a
// oneway one lane, a motorway two), and each lane records whether a tag or a default made it (Lane.source).
import { isYes, parseInt10, parseLength, sideValue, splitLanes } from "./tags";
import type { DriveSide, Lane, LaneDir, LaneUse, Side, Tags } from "./types";

/** highway=* values drawn as one lane of their own use. */
const PATHS: Record<string, { use: LaneUse; width: number }> = {
  footway: { use: "footway", width: 2 },
  pedestrian: { use: "footway", width: 4 },
  path: { use: "path", width: 1.8 },
  bridleway: { use: "path", width: 2 },
  corridor: { use: "footway", width: 2 },
  steps: { use: "steps", width: 2 },
  cycleway: { use: "bike", width: 2 },
};

/** highway=* values that are no road on the ground (yet, or any more), or not a line. */
const NOT_DRAWN = new Set(["proposed", "abandoned", "razed", "platform", "elevator", "bus_stop", "crossing", "traffic_signals", "street_lamp", "rest_area", "services"]);

const DRIVING_WIDTH: Record<string, number> = {
  motorway: 3.7, motorway_link: 3.5, trunk: 3.6, trunk_link: 3.4,
  primary: 3.5, primary_link: 3.3, secondary: 3.4, secondary_link: 3.2,
  tertiary: 3.3, tertiary_link: 3.1, residential: 3.0, unclassified: 3.0,
  living_street: 3.0, service: 2.8, track: 2.6, busway: 3.5, road: 3.0, construction: 3.0,
};
const WIDTH = { bus: 3.5, turn: 3.2, bikeLane: 1.6, bikeTrack: 2.0, sidewalk: 2.0, shoulder: 1.5, parallel: 2.3, diagonal: 4.5, perpendicular: 5.0 };

export function isDrawn(tags: Tags): boolean {
  const h = tags.highway;
  if (!h || NOT_DRAWN.has(h)) return false;
  if (tags.area === "yes" && h === "pedestrian") return false;
  return true;
}

export function drivingWidth(tags: Tags): number {
  return DRIVING_WIDTH[tags.highway ?? ""] ?? 3.0;
}

/** -1 against the way, 0 two-way, 1 along it; implied for motorways and roundabouts. */
export function onewayOf(tags: Tags): -1 | 0 | 1 {
  const o = tags.oneway;
  if (o === "-1" || o === "reverse") return -1;
  if (isYes(o)) return 1;
  if (o === "no" || o === "alternating" || o === "reversible") return 0;
  const h = tags.highway ?? "";
  if (h === "motorway" || h === "motorway_link" || tags.junction === "roundabout" || tags.junction === "circular") return 1;
  return 0;
}

export interface LaneCounts {
  forward: number;
  backward: number;
  bothWays: number;
  /** a lane tag set the counts (lanes, lanes:forward or lanes:backward) */
  tagged: boolean;
  oneway: -1 | 0 | 1;
}

/** How many driving lanes go each way (bus lanes counted in `lanes` are among them). */
export function laneCounts(tags: Tags): LaneCounts {
  const oneway = onewayOf(tags);
  const h = tags.highway ?? "";
  const total = parseInt10(tags.lanes);
  let fwd = parseInt10(tags["lanes:forward"]);
  let bwd = parseInt10(tags["lanes:backward"]);
  const bothWays = Math.max(0, Math.min(1, parseInt10(tags["lanes:both_ways"]) ?? 0));
  const tagged = total !== null || fwd !== null || bwd !== null;
  if (oneway !== 0) {
    const n = total ?? (oneway === 1 ? fwd : bwd) ?? (h === "motorway" ? 2 : 1);
    return oneway === 1
      ? { forward: Math.max(1, n), backward: 0, bothWays: 0, tagged, oneway }
      : { forward: 0, backward: Math.max(1, n), bothWays: 0, tagged, oneway };
  }
  if (total !== null) {
    const rest = Math.max(0, total - bothWays);
    if (fwd === null && bwd === null) {
      bwd = Math.floor(rest / 2);
      fwd = rest - bwd;
    } else if (fwd === null) fwd = Math.max(0, rest - (bwd ?? 0));
    else if (bwd === null) bwd = Math.max(0, rest - fwd);
  }
  if (fwd === null && bwd === null) {
    // one lane each way; a narrow service road or track has one shared lane
    if (h === "service" || h === "track") return { forward: 0, backward: 0, bothWays: 1, tagged, oneway };
    fwd = 1;
    bwd = 1;
  }
  return { forward: fwd ?? 1, backward: bwd ?? 1, bothWays, tagged, oneway };
}

function perLane(tags: Tags, key: string, dir: "forward" | "backward", oneway: -1 | 0 | 1): string[] | null {
  const own = (oneway === 1 && dir === "forward") || (oneway === -1 && dir === "backward");
  return splitLanes(tags[`${key}:${dir}`] ?? (own ? tags[key] : undefined));
}

const BUS_VALUES = new Set(["designated", "only", "yes"]);

function busCount(tags: Tags, dir: "forward" | "backward", counts: LaneCounts): number {
  const own = parseInt10(tags[`lanes:bus:${dir}`] ?? tags[`lanes:psv:${dir}`]);
  if (own !== null) return own;
  const all = parseInt10(tags["lanes:bus"] ?? tags["lanes:psv"]);
  if (all === null) return 0;
  if (counts.oneway !== 0) return (counts.oneway === 1) === (dir === "forward") ? all : 0;
  // two-way without a split: half each way, the odd one forward
  return dir === "forward" ? all - Math.floor(all / 2) : Math.floor(all / 2);
}

/** The driving lanes of one direction in travel order (leftmost first). */
function directionLanes(tags: Tags, dir: "forward" | "backward", n: number, counts: LaneCounts, source: "tag" | "default", driveSide: DriveSide): Lane[] {
  const w = drivingWidth(tags);
  const turns = perLane(tags, "turn:lanes", dir, counts.oneway);
  const bus = perLane(tags, "bus:lanes", dir, counts.oneway) ?? perLane(tags, "psv:lanes", dir, counts.oneway);
  const widths = perLane(tags, "width:lanes", dir, counts.oneway);
  const lanes: Lane[] = [];
  for (let i = 0; i < n; i++) {
    const isBus = bus ? BUS_VALUES.has(bus[i] ?? "") : false;
    const width = parseLength(widths?.[i]) ?? (isBus ? WIDTH.bus : w);
    lanes.push({ use: isBus ? "bus" : "driving", dir, width, turn: turns?.[i] ?? "", source });
  }
  // lanes:bus (a count, part of `lanes`, NYC uses it a lot): the kerb-side lanes, unless bus:lanes says which
  if (!bus) {
    const k = busCount(tags, dir, counts);
    for (let j = 0; j < Math.min(k, n); j++) {
      const i = driveSide === 1 ? n - 1 - j : j;
      lanes[i] = { ...lanes[i], use: "bus", width: parseLength(widths?.[i]) ?? Math.max(lanes[i].width, WIDTH.bus) };
    }
  }
  return lanes;
}

/** Which way the traffic on a side of the road goes, before kerb-side lanes are added. */
function sideDir(side: Side, driveSide: DriveSide, oneway: -1 | 0 | 1): LaneDir {
  if (oneway === 1) return "forward";
  if (oneway === -1) return "backward";
  const rightSide = driveSide === 1 ? "right" : "left";
  return side === rightSide ? "forward" : "backward";
}

/** cycleway lanes on one side: [lane, track] variants, kerb-side lanes next to the traffic, tracks outside parking. */
function cycleOf(tags: Tags, side: Side, driveSide: DriveSide, oneway: -1 | 0 | 1): Lane | null {
  let v = sideValue(tags, "cycleway", side);
  let dir: LaneDir = sideDir(side, driveSide, oneway);
  const plain = tags.cycleway;
  if (v === undefined && plain !== undefined) {
    const kerbSide: Side = driveSide === 1 ? "right" : "left";
    if (plain === "opposite_lane" || plain === "opposite_track") {
      // contraflow on a oneway: on the side of the oncoming traffic
      if (side !== (driveSide === 1 ? "left" : "right")) return null;
      v = plain === "opposite_lane" ? "lane" : "track";
      dir = oneway === 1 ? "backward" : "forward";
    } else if (oneway === 0 || side === kerbSide) v = plain;
  }
  if (v === undefined || v === "no" || v === "none" || v === "separate" || v === "shared_lane" || v === "share_busway" || v === "opposite") return null;
  if (v === "opposite_lane") {
    v = "lane";
    dir = oneway === 1 ? "backward" : "forward";
  }
  if (v !== "lane" && v !== "track" && v !== "shoulder" && v !== "buffered_lane") return null;
  const ow = tags[`cycleway:${side}:oneway`] ?? tags["cycleway:both:oneway"];
  if (ow === "no") dir = "both";
  else if (ow === "-1") dir = dir === "forward" ? "backward" : "forward";
  const width = parseLength(tags[`cycleway:${side}:width`] ?? tags["cycleway:width"]) ?? (v === "track" ? WIDTH.bikeTrack : WIDTH.bikeLane);
  return { use: "bike", dir, width, turn: "", source: "tag", variant: v };
}

function parkingOf(tags: Tags, side: Side, driveSide: DriveSide, oneway: -1 | 0 | 1): Lane | null {
  const v = sideValue(tags, "parking", side);
  const old = sideValue(tags, "parking:lane", side);
  let orientation = tags[`parking:${side}:orientation`] ?? tags["parking:both:orientation"];
  let on = false;
  if (v !== undefined) on = v === "lane" || v === "street_side" || v === "half_on_kerb" || v === "shoulder";
  else if (old !== undefined) {
    on = ["parallel", "diagonal", "perpendicular", "marked", "yes"].includes(old);
    if (["parallel", "diagonal", "perpendicular"].includes(old)) orientation = old;
  }
  if (!on) return null;
  const o = orientation === "diagonal" || orientation === "perpendicular" ? orientation : "parallel";
  const width = parseLength(tags[`parking:${side}:width`]) ?? WIDTH[o];
  return { use: "parking", dir: sideDir(side, driveSide, oneway), width, turn: "", source: "tag", variant: o };
}

function sidewalkOf(tags: Tags, side: Side): Lane | null {
  const s = tags.sidewalk;
  const sv = sideValue(tags, "sidewalk", side);
  const on = sv !== undefined ? sv === "yes" : s === "both" || s === "yes" || s === side;
  if (!on) return null;
  const width = parseLength(tags[`sidewalk:${side}:width`] ?? tags["sidewalk:both:width"] ?? tags["sidewalk:width"]) ?? WIDTH.sidewalk;
  return { use: "sidewalk", dir: "both", width, turn: "", source: "tag" };
}

function shoulderOf(tags: Tags, side: Side): Lane | null {
  const s = tags.shoulder;
  const sv = sideValue(tags, "shoulder", side);
  const on = sv !== undefined ? sv === "yes" : s === "both" || s === "yes" || s === side;
  if (!on) return null;
  return { use: "shoulder", dir: "none", width: parseLength(tags[`shoulder:${side}:width`] ?? tags["shoulder:width"]) ?? WIDTH.shoulder, turn: "", source: "tag" };
}

/** busway=lane on one side: a bus lane on the kerb side of that side's traffic. */
function buswayOf(tags: Tags, side: Side, driveSide: DriveSide, oneway: -1 | 0 | 1): boolean {
  const v = sideValue(tags, "busway", side);
  if (v !== undefined) return v === "lane" || v === "opposite_lane";
  const plain = tags.busway;
  if (plain === undefined) return false;
  if (plain === "opposite_lane") return side === (driveSide === 1 ? "left" : "right");
  if (plain !== "lane") return false;
  return oneway === 0 || side === (driveSide === 1 ? "right" : "left");
}

/** The way's lanes, left to right along its direction; null for what is not drawn as a road. */
export function lanesOf(tags: Tags, driveSide: DriveSide = 1): Lane[] | null {
  if (!isDrawn(tags)) return null;
  const h = tags.highway!;
  const path = PATHS[h];
  if (path) {
    const use: LaneUse = h === "footway" && tags.footway === "sidewalk" ? "sidewalk" : path.use;
    const oneway = onewayOf(tags);
    const dir: LaneDir = oneway === 1 ? "forward" : oneway === -1 ? "backward" : "both";
    const width = parseLength(tags.width) ?? (h === "cycleway" && oneway !== 0 ? 1.6 : path.width);
    return [{ use, dir, width, turn: "", source: tags.width ? "tag" : "default" }];
  }
  const counts = laneCounts(tags);
  const src = counts.tagged ? "tag" : "default";
  const fwd = directionLanes(tags, "forward", counts.forward, counts, src, driveSide);
  const bwd = directionLanes(tags, "backward", counts.backward, counts, src, driveSide);
  // busway=lane: the kerb-side lane of that side's traffic becomes a bus lane when the road has lanes to spare
  for (const side of ["left", "right"] as const) {
    if (!buswayOf(tags, side, driveSide, counts.oneway)) continue;
    const dir = sideDir(side, driveSide, counts.oneway);
    const list = dir === "forward" ? fwd : bwd;
    const kerbIndex = driveSide === 1 ? list.length - 1 : 0;
    if (counts.tagged && list.length >= 2 && list[kerbIndex].use === "driving") list[kerbIndex] = { ...list[kerbIndex], use: "bus", width: Math.max(list[kerbIndex].width, WIDTH.bus) };
    else if (driveSide === 1) list.push({ use: "bus", dir, width: WIDTH.bus, turn: "", source: "tag" });
    else list.unshift({ use: "bus", dir, width: WIDTH.bus, turn: "", source: "tag" });
  }
  const centre: Lane[] = [];
  if (counts.bothWays > 0) {
    const turns = splitLanes(tags["turn:lanes:both_ways"]);
    centre.push({ use: counts.forward + counts.backward === 0 ? "driving" : "turn", dir: "both", width: counts.forward + counts.backward === 0 ? Math.max(drivingWidth(tags), 3.6) : WIDTH.turn, turn: turns?.[0] ?? "", source: src });
  }
  // way-view order: forward lanes in travel order, backward ones reversed
  const back = [...bwd].reverse();
  const driving = driveSide === 1 ? [...back, ...centre, ...fwd] : [...fwd, ...centre, ...back];
  scaleToWidth(driving, tags);

  const edge = (side: Side): Lane[] => {
    // from the carriageway outwards
    const out: Lane[] = [];
    const cycle = cycleOf(tags, side, driveSide, counts.oneway);
    if (cycle && cycle.variant !== "track") out.push(cycle);
    const parking = parkingOf(tags, side, driveSide, counts.oneway);
    if (parking) out.push(parking);
    const shoulder = shoulderOf(tags, side);
    if (shoulder) out.push(shoulder);
    if (cycle && cycle.variant === "track") out.push(cycle);
    const sidewalk = sidewalkOf(tags, side);
    if (sidewalk) out.push(sidewalk);
    return out;
  };
  return [...edge("left").reverse(), ...driving, ...edge("right")];
}

/** `width` is the carriageway: scale the driving lanes that have no width of their own so they fill it. */
function scaleToWidth(driving: Lane[], tags: Tags) {
  const total = parseLength(tags.width ?? tags["width:carriageway"]);
  if (total === null || tags["width:lanes"] || tags["width:lanes:forward"] || tags["width:lanes:backward"]) return;
  const sum = driving.reduce((s, l) => s + l.width, 0);
  if (sum <= 0) return;
  const k = Math.max(0.5, Math.min(2, total / sum));
  for (const l of driving) l.width *= k;
}

export function totalWidth(lanes: Lane[]): number {
  return lanes.reduce((s, l) => s + l.width, 0);
}

/** Offsets of each lane's centre from the way's centre line (metres, + to the right), the road centred on the way. */
export function laneOffsets(lanes: Lane[]): { left: number; right: number; centre: number }[] {
  // the way is the middle of the carriageway (driving + bus + turn + kerb-side cycle lanes), not of the sidewalks
  const isCarriage = (l: Lane) => l.use === "driving" || l.use === "bus" || l.use === "turn" || (l.use === "bike" && l.variant !== "track") || l.use === "footway" || l.use === "path" || l.use === "steps" || (l.use === "bike" && lanes.length === 1) || (l.use === "sidewalk" && lanes.length === 1);
  const first = lanes.findIndex(isCarriage);
  let last = -1;
  for (let i = lanes.length - 1; i >= 0; i--) if (isCarriage(lanes[i])) { last = i; break; }
  let x = 0;
  const edges = lanes.map((l) => {
    const left = x;
    x += l.width;
    return { left, right: x };
  });
  const mid = first < 0 ? x / 2 : (edges[first].left + edges[last].right) / 2;
  return edges.map((e) => ({ left: e.left - mid, right: e.right - mid, centre: (e.left + e.right) / 2 - mid }));
}
