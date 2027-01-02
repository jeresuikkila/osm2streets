// The data model shared by every part of Lanework. Pure types, no dependencies.

export type Tags = Record<string, string>;
export type LonLat = [number, number];

/** An OSM way as a data source hands it over: tags and coordinates (node ids are not needed). */
export interface RawWay {
  id: number;
  tags: Tags;
  coords: LonLat[];
}

/** A tagged OSM node (crossing, traffic signals, stop sign, bus stop...): tags and where it is. */
export interface RawNode {
  id: number;
  tags: Tags;
  coord: LonLat;
}

/** 1: traffic keeps right, -1: keeps left. */
export type DriveSide = 1 | -1;

export type LaneUse =
  | "driving"
  | "turn" // a centre two-way turn lane (lanes:both_ways)
  | "bus"
  | "bike"
  | "parking"
  | "sidewalk"
  | "shoulder"
  | "footway"
  | "path"
  | "steps";

/** Direction of travel relative to the way's own direction. */
export type LaneDir = "forward" | "backward" | "both" | "none";

export interface Lane {
  use: LaneUse;
  dir: LaneDir;
  /** metres */
  width: number;
  /** turn:lanes values of this lane ("left", "through;right"...), "" when none */
  turn: string;
  /** where the lane came from: a tag, or a default the tags imply */
  source: "tag" | "default";
  /** for a cycle lane: lane, track, share_busway... */
  variant?: string;
}

/** Edge of the road: which side, in the way's own direction (left = to the left looking along the way). */
export type Side = "left" | "right";
