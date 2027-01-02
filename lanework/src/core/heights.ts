// Tags + junctions -> a height per vertex (metres above the street level). Pure.
//
// The reduced form of the sisumaps streets pipeline's rules: a deck
// (bridge=*, layer > 0) stands at layer x LEVEL_M; where it shares a node with a lower road of its kind (street,
// or path for footbridges) it lands there, ramping at GRADE within its own length and capped at its deck height. So a
// short bridge between two junctions is an arch, a long viaduct a flat deck with a ramp at each end. Tunnels and
// cuttings stay at the street level, flagged `covered` (drawn translucent).
import { isDrawn } from "./lanes";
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

/**
 * Heights of a way's vertices. `tagsOf` gives the current tags of another way (the junction's other roads), so an
 * edit of a neighbour's level moves this way's ramps too.
 */
export function vertexHeights(way: RawWay, tags: Tags, junctions: Junctions, tagsOf: (id: number) => Tags | undefined): number[] {
  const n = way.coords.length;
  const top = deckHeight(tags);
  if (top <= 0) return new Array(n).fill(0);
  const path = isPath(tags);
  // anchors: vertices shared with a lower road of the same kind, at that road's deck height
  const s: number[] = [0];
  for (let i = 1; i < n; i++) s.push(s[i - 1] + metres(way.coords[i - 1], way.coords[i]));
  const anchors: { s: number; h: number }[] = [];
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    for (const id of junctions.waysAt(way.coords[i])) {
      if (id === way.id) continue;
      const t = tagsOf(id);
      if (!t || !isDrawn(t)) continue;
      // a footpath never lowers a road deck; a road can land a footbridge
      if (isPath(t) && !path) continue;
      const h = deckHeight(t);
      if (h < top) best = Math.min(best, h);
    }
    if (best < Infinity) anchors.push({ s: s[i], h: best });
  }
  if (!anchors.length) return new Array(n).fill(top);
  return s.map((si) => {
    let h = top;
    for (const a of anchors) h = Math.min(h, a.h + HEIGHTS.grade * Math.abs(si - a.s));
    return h;
  });
}
