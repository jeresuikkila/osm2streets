// Tags -> a way's level (metres above the street), and which ways meet at a coordinate. Pure.
//
// A deck (bridge=*, layer > 0) stands at layer x LEVEL_M (a footbridge at FOOTBRIDGE_M). Tunnels and cuttings stay at
// the street level, flagged `covered` (drawn translucent). How decks ramp, land and meet each other is elevation.ts.
import { parseInt10 } from "./tags";
import type { RawWay, Tags } from "./types";

export const HEIGHTS = { levelM: 6.5, footbridgeM: 5.0, grade: 0.05 };

const PATHS = new Set(["footway", "pedestrian", "path", "bridleway", "corridor", "steps", "cycleway"]);

export function isPath(tags: Tags): boolean {
  return PATHS.has(tags.highway ?? "");
}

const on = (v: string | undefined) => v !== undefined && v !== "no";

/** The way's level: >0 a deck, <0 below the street, 0 on it. */
export function levelOf(tags: Tags): number {
  const layer = parseInt10(tags.layer);
  if (on(tags.bridge)) return Math.max(1, layer ?? 1);
  if (on(tags.tunnel) || tags.covered === "yes") return Math.min(-1, layer ?? -1);
  if (layer !== null) return layer;
  return 0;
}

export function isCovered(tags: Tags): boolean {
  return on(tags.tunnel) || tags.covered === "yes" || (parseInt10(tags.layer) ?? 0) < 0;
}

/** The deck height of a way (metres; 0 on or below the street level). */
export function deckHeight(tags: Tags): number {
  const level = levelOf(tags);
  if (level <= 0) return 0;
  return level * (isPath(tags) ? HEIGHTS.footbridgeM : HEIGHTS.levelM);
}

export const coordKey = (c: [number, number]) => `${c[0]},${c[1]}`;

/** Which ways meet at each coordinate. The extracts carry no node ids: a shared OSM node is a bit-identical point. */
export class Junctions {
  private at = new Map<string, number[]>();
  add(way: RawWay) {
    for (const c of way.coords) {
      const k = coordKey(c);
      const list = this.at.get(k);
      if (!list) this.at.set(k, [way.id]);
      else if (!list.includes(way.id)) list.push(way.id);
    }
  }
  remove(way: RawWay) {
    for (const c of way.coords) {
      const k = coordKey(c);
      const list = this.at.get(k);
      if (!list) continue;
      const i = list.indexOf(way.id);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) this.at.delete(k);
    }
  }
  waysAt(c: [number, number]): readonly number[] {
    return this.at.get(coordKey(c)) ?? [];
  }
}

/** Metres between two lon/lat points (equirectangular: exact enough along a road). */
export function metres(a: [number, number], b: [number, number]): number {
  const k = Math.cos(((a[1] + b[1]) / 2) * (Math.PI / 180));
  const dx = (b[0] - a[0]) * 111_320 * k;
  const dy = (b[1] - a[1]) * 110_540;
  return Math.hypot(dx, dy);
}
