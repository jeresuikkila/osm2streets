// What Lanework knows is wrong, with a place for each: tag errors, roads that cross at the same level without a
// shared node, bridges and tunnels without a layer, a deck with too little room over the road it crosses, runs
// steeper than a road can be, and major roads whose lane count is only assumed. Pure.
//
// Two steps, because geometry never changes in the editor and tags do all the time: `crossingPairs` finds every pair
// of ways whose lines cross away from a shared node (once per set of loaded ways), `findIssues` reads the current
// tags and profiles and is cheap enough to run after every edit.
import { ELEVATION, gradeRuns, heightAt, type WayProfile } from "./elevation";
import { isCovered, isPath, levelOf } from "./heights";
import { isDrawn, laneCounts, onewayOf } from "./lanes";
import { DECK_THICKNESS } from "./mesh";
import { parseInt10 } from "./tags";
import type { LonLat, RawWay, Tags } from "./types";
import { validate } from "./validate";

export type FindingKind = "tags" | "crossing" | "clearance" | "grade" | "level" | "lanes";

export interface Finding {
  /** stable across runs: the same problem keeps its id (for "not a problem" and the assistant) */
  id: string;
  kind: FindingKind;
  level: "error" | "warning" | "info";
  way: number;
  /** the other road of a crossing */
  other?: number;
  at: LonLat;
  title: string;
  detail: string;
  /** a fix that needs no judgement: tags to set (null removes) on `way` */
  fix?: { label: string; set: Record<string, string | null> };
}

export const FINDING_KINDS: { kind: FindingKind; label: string; about: string }[] = [
  { kind: "crossing", label: "Crossings with no junction", about: "Two roads cross on the same level and share no node: one needs a bridge or tunnel, or they need a junction." },
  { kind: "tags", label: "Tag errors", about: "Lane tags that contradict each other." },
  { kind: "clearance", label: "Low clearance", about: "A deck with less room than a road needs over what it crosses." },
  { kind: "grade", label: "Too steep", about: "A run steeper than a road can be." },
  { kind: "level", label: "Bridge or tunnel without a layer", about: "A bridge or tunnel that does not say which level it is on (level 1 or -1 is assumed), or a layer with neither." },
  { kind: "lanes", label: "Lane count assumed", about: "A major road with no lanes tag: the count drawn is a default." },
];

/** the room a road needs under a deck */
export const CLEARANCE_M = 4.5;

export interface CrossingPair {
  a: number;
  b: number;
  at: LonLat;
  /** segment index and position along it (0..1), on each way */
  ia: number;
  ta: number;
  ib: number;
  tb: number;
}

const CELL_M = 80;

/** Every pair of ways whose lines cross where they share no node. Ways are OSM ways: a shared node is a coordinate equal bit for bit. */
export function crossingPairs(ways: readonly RawWay[]): CrossingPair[] {
  if (!ways.length) return [];
  const [lon0, lat0] = ways[0].coords[0];
  const kx = 111_320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110_540;
  // segments as flat arrays: way index, segment index, x0 y0 x1 y1
  const sw: number[] = [];
  const si: number[] = [];
  const sx: number[] = [];
  const grid = new Map<number, number[]>();
  const cellKey = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768);
  ways.forEach((w, wi) => {
    for (let i = 1; i < w.coords.length; i++) {
      const x0 = (w.coords[i - 1][0] - lon0) * kx;
      const y0 = (w.coords[i - 1][1] - lat0) * ky;
      const x1 = (w.coords[i][0] - lon0) * kx;
      const y1 = (w.coords[i][1] - lat0) * ky;
      const s = sw.length;
      sw.push(wi);
      si.push(i - 1);
      sx.push(x0, y0, x1, y1);
      const cx0 = Math.floor(Math.min(x0, x1) / CELL_M);
      const cx1 = Math.floor(Math.max(x0, x1) / CELL_M);
      const cy0 = Math.floor(Math.min(y0, y1) / CELL_M);
      const cy1 = Math.floor(Math.max(y0, y1) / CELL_M);
      // a very long segment (a ferry, a bad way) would fill the grid: it is left out
      if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 400) continue;
      for (let cx = cx0; cx <= cx1; cx++)
        for (let cy = cy0; cy <= cy1; cy++) {
          const k = cellKey(cx, cy);
          const list = grid.get(k);
          if (list) list.push(s);
          else grid.set(k, [s]);
        }
    }
  });
  const out: CrossingPair[] = [];
  const seen = new Set<string>();
  for (const list of grid.values()) {
    for (let p = 0; p < list.length; p++) {
      const s = list[p];
      for (let q = p + 1; q < list.length; q++) {
        const t = list[q];
        if (sw[s] === sw[t]) continue;
        const ax = sx[s * 4], ay = sx[s * 4 + 1], bx = sx[s * 4 + 2], by = sx[s * 4 + 3];
        const cx = sx[t * 4], cy = sx[t * 4 + 1], dx = sx[t * 4 + 2], dy = sx[t * 4 + 3];
        const rx = bx - ax, ry = by - ay, qx = dx - cx, qy = dy - cy;
        const den = rx * qy - ry * qx;
        if (Math.abs(den) < 1e-9) continue;
        const u = ((cx - ax) * qy - (cy - ay) * qx) / den;
        const v = ((cx - ax) * ry - (cy - ay) * rx) / den;
        // strictly inside both segments: meeting at an end is a node (shared or a T that is mapped as one)
        if (u <= 0.001 || u >= 0.999 || v <= 0.001 || v >= 0.999) continue;
        const key = s < t ? `${s}:${t}` : `${t}:${s}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const wa = ways[sw[s]];
        const wb = ways[sw[t]];
        const at: LonLat = [lon0 + (ax + rx * u) / kx, lat0 + (ay + ry * u) / ky];
        const first = wa.id < wb.id;
        out.push(first
          ? { a: wa.id, b: wb.id, at, ia: si[s], ta: u, ib: si[t], tb: v }
          : { a: wb.id, b: wa.id, at, ia: si[t], ta: v, ib: si[s], tb: u });
      }
    }
  }
  return out;
}

const MAJOR = new Set(["motorway", "trunk", "primary", "secondary", "motorway_link", "trunk_link", "primary_link"]);
const on = (v: string | undefined) => v !== undefined && v !== "no";
const nameOf = (t: Tags) => t.name ?? t.ref ?? t.highway ?? "road";
const midOf = (w: RawWay): LonLat => w.coords[Math.floor(w.coords.length / 2)];

/** What is wrong with one way's tags alone (tag errors, levels, an assumed lane count): no geometry needed, so a
 * whole extract can be checked from its tags (`scanFindings`). */
export function wayFindings(id: number, t: Tags, at: LonLat): Finding[] {
  const out: Finding[] = [];
  if (!isDrawn(t)) return out;
  for (const i of validate(t)) out.push({ id: `tags:${id}:${i.key}:${i.message.length}`, kind: "tags", level: i.level, way: id, at, title: `${nameOf(t)}: ${i.key}`, detail: i.message });
  if (!isRoad(t)) return out;
  const layer = parseInt10(t.layer);
  if (on(t.bridge) && t.layer === undefined)
    out.push({ id: `level:${id}:bridge`, kind: "level", level: "info", way: id, at, title: `${nameOf(t)}: bridge without a layer`, detail: "bridge is set but layer is not: say which level the deck is on.", fix: { label: "Set layer=1", set: { layer: "1" } } });
  else if (on(t.tunnel) && t.layer === undefined)
    out.push({ id: `level:${id}:tunnel`, kind: "level", level: "info", way: id, at, title: `${nameOf(t)}: tunnel without a layer`, detail: "tunnel is set but layer is not.", fix: { label: "Set layer=-1", set: { layer: "-1" } } });
  else if (layer !== null && layer !== 0 && !on(t.bridge) && !on(t.tunnel) && t.covered !== "yes" && !t.embankment && !t.cutting && t.indoor !== "yes")
    out.push({ id: `level:${id}:layer`, kind: "level", level: "info", way: id, at, title: `${nameOf(t)}: layer ${layer} with no bridge or tunnel`, detail: `layer=${t.layer} on a road that is neither a bridge nor a tunnel (nor an embankment or cutting).` });
  if (MAJOR.has(t.highway) && t.lanes === undefined && t["lanes:forward"] === undefined && t["lanes:backward"] === undefined) {
    const c = laneCounts(t);
    const n = c.forward + c.backward;
    out.push({ id: `lanes:${id}`, kind: "lanes", level: "info", way: id, at, title: `${nameOf(t)}: lane count assumed`, detail: `No lanes tag on a ${t.highway}${onewayOf(t) ? " (oneway)" : ""}: ${n} drawn by default.` });
  }
  return out;
}

/** A way as an extract-wide check reads it: its tags and a point to go to (no geometry). */
export interface ScannedWay {
  id: number;
  tags: Tags;
  at: LonLat;
}

/** The kinds a check from tags alone can find (crossings, clearance and grades need the geometry loaded). */
export const SCAN_KINDS: readonly FindingKind[] = ["tags", "level", "lanes"];

/** Every way's tag findings, most serious first; `tagsOf` gives a way's edited tags where it has edits. */
export function scanFindings(ways: readonly ScannedWay[], tagsOf?: (id: number) => Tags | undefined): Finding[] {
  const out: Finding[] = [];
  for (const w of ways) out.push(...wayFindings(w.id, tagsOf?.(w.id) ?? w.tags, w.at));
  return unique(out).sort((x, y) => RANK[x.level] - RANK[y.level]);
}

const RANK = { error: 0, warning: 1, info: 2 };

/** chainage of a point on a way's segment, through the profile's vertex samples */
function chainage(p: WayProfile, seg: number, t: number): number {
  const a = p.s[p.at[seg]];
  const b = p.s[p.at[seg + 1] ?? p.at[seg]];
  return a + (b - a) * t;
}

export interface IssueInput {
  ways: readonly RawWay[];
  /** the current tags of a way (edits applied) */
  tagsOf: (id: number) => Tags | undefined;
  pairs: readonly CrossingPair[];
  /** the current profile of a way; left out or undefined: on the street */
  profileOf?: (id: number) => WayProfile | undefined;
}

/** Roads Lanework reasons about as roads for cars: drawn, not a path, not under construction or an area. */
function isRoad(t: Tags | undefined): t is Tags {
  return !!t && isDrawn(t) && !isPath(t) && t.area !== "yes" && t.highway !== "construction" && t.highway !== "proposed" && t.highway !== "platform";
}

export function findIssues(input: IssueInput): Finding[] {
  const out: Finding[] = [];
  const byId = new Map<number, RawWay>();
  for (const w of input.ways) byId.set(w.id, w);

  for (const w of input.ways) {
    const t = input.tagsOf(w.id);
    if (!t || !isDrawn(t)) continue;
    out.push(...wayFindings(w.id, t, midOf(w)));
    if (!isRoad(t)) continue;
    const p = input.profileOf?.(w.id);
    if (p && !p.flat) {
      let worst = 0;
      let where = 0;
      for (const r of gradeRuns(p)) if (Math.abs(r.grade) > worst) {
        worst = Math.abs(r.grade);
        where = (r.from + r.to) >> 1;
      }
      // without a pin the profile is Lanework's own: only a pin (or something far off) makes a run the user should look at
      if (worst > (p.kind.includes(2) ? ELEVATION.maxGrade + 0.002 : 0.1))
        out.push({ id: `grade:${w.id}`, kind: "grade", level: "warning", way: w.id, at: p.coords[where], title: `${nameOf(t)}: ${(worst * 100).toFixed(0)} % grade`, detail: `A run of ${(worst * 100).toFixed(1)} %, steeper than ${(ELEVATION.maxGrade * 100).toFixed(0)} %: move or remove a height pin, or lengthen the ramp.` });
    }
  }

  for (const c of input.pairs) {
    const ta = input.tagsOf(c.a);
    const tb = input.tagsOf(c.b);
    if (!isRoad(ta) || !isRoad(tb)) continue;
    const la = levelOf(ta);
    const lb = levelOf(tb);
    if (la === lb && isCovered(ta) === isCovered(tb)) {
      out.push({
        id: `crossing:${c.a}:${c.b}:${c.ia}`, kind: "crossing", level: "error", way: c.a, other: c.b, at: c.at,
        title: `${nameOf(ta)} × ${nameOf(tb)}`,
        detail: la === 0 ? "They cross on the street level and share no node: one is a bridge or tunnel that is not tagged, or the junction node is missing." : `Both are on level ${la} and share no node: their layers should differ, or they meet in a junction.`,
      });
      continue;
    }
    if (!input.profileOf || la < 0 || lb < 0) continue;
    const wa = byId.get(c.a);
    const wb = byId.get(c.b);
    const pa = input.profileOf(c.a);
    const pb = input.profileOf(c.b);
    if (!wa || !wb) continue;
    const za = pa ? heightAt(pa, chainage(pa, c.ia, c.ta)) : 0;
    const zb = pb ? heightAt(pb, chainage(pb, c.ib, c.tb)) : 0;
    const room = Math.abs(za - zb) - DECK_THICKNESS;
    if (room < CLEARANCE_M) {
      const [top, low, tt, tl] = za >= zb ? [c.a, c.b, ta, tb] : [c.b, c.a, tb, ta];
      out.push({
        id: `clearance:${c.a}:${c.b}:${c.ia}`, kind: "clearance", level: "warning", way: top, other: low, at: c.at,
        title: `${nameOf(tt)} over ${nameOf(tl)}: ${Math.max(0, room).toFixed(1)} m`,
        detail: `${Math.max(0, room).toFixed(1)} m of room under the deck where ${CLEARANCE_M} m is needed: the ramp is still coming down here. Raise it with a height pin, or check the layers.`,
      });
    }
  }
  return unique(out).sort((x, y) => RANK[x.level] - RANK[y.level]);
}

/** One finding per id (a road crossing the same segment of another twice is one problem). */
function unique(list: Finding[]): Finding[] {
  const seen = new Set<string>();
  return list.filter((f) => !seen.has(f.id) && !!seen.add(f.id));
}

/** Counts per kind, in the order of FINDING_KINDS. */
export function countFindings(list: readonly Finding[]): Record<FindingKind, number> {
  const n: Record<FindingKind, number> = { tags: 0, crossing: 0, clearance: 0, grade: 0, level: 0, lanes: 0 };
  for (const f of list) n[f.kind]++;
  return n;
}
