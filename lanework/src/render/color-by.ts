// "Colour roads by": what a way's lanes are painted with besides their lane use, and each mode's legend. Pure (no
// deck.gl), so the legend and the tests read the same table the layers do.
import { laneCounts } from "../core/lanes";
import { levelOf, isPath } from "../core/heights";
import { parseInt10 } from "../core/tags";
import type { Tags } from "../core/types";

export type Rgb = [number, number, number];
export type ColorBy = "lanes" | "highway" | "lanecount" | "maxspeed" | "surface" | "layer" | "tagging";

export interface LegendItem {
  label: string;
  color: Rgb;
}

export interface ColorMode {
  id: ColorBy;
  label: string;
  /** what the colours say, under the legend */
  note?: string;
  legend: LegendItem[];
  /** null: the lane's own colour (lanes mode, or a way the mode says nothing about) */
  colorOf: (tags: Tags) => Rgb | null;
}

const NONE: Rgb = [150, 154, 160];
const PATH: Rgb = [214, 190, 150];

const HIGHWAY: [string, string[], Rgb][] = [
  ["Motorway", ["motorway", "motorway_link"], [224, 70, 72]],
  ["Trunk", ["trunk", "trunk_link"], [238, 128, 54]],
  ["Primary", ["primary", "primary_link"], [240, 178, 46]],
  ["Secondary", ["secondary", "secondary_link"], [206, 204, 60]],
  ["Tertiary", ["tertiary", "tertiary_link"], [126, 190, 96]],
  ["Residential / unclassified", ["residential", "unclassified", "living_street", "road"], [104, 150, 200]],
  ["Service", ["service", "track"], [150, 132, 196]],
  ["Busway", ["busway", "bus_guideway"], [176, 64, 56]],
  ["Paths and footways", ["footway", "path", "pedestrian", "steps", "cycleway", "bridleway", "corridor"], PATH],
];
const HIGHWAY_OF = new Map(HIGHWAY.flatMap(([, keys, c]) => keys.map((k) => [k, c] as const)));

const RAMP: Rgb[] = [[198, 219, 239], [140, 186, 222], [82, 148, 204], [38, 110, 180], [16, 72, 140], [8, 40, 96]];

/** km/h from a maxspeed value ("50", "30 mph", "walk"...); null when it is not a number. */
export function speedKmh(v: string | undefined): number | null {
  if (!v) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh|knots)?/.exec(v);
  if (!m) return v === "walk" ? 6 : null;
  const n = Number(m[1]);
  return m[2] === "mph" ? n * 1.609 : m[2] === "knots" ? n * 1.852 : n;
}

const SPEEDS: [string, number, Rgb][] = [
  ["≤ 30 km/h (20 mph)", 32, RAMP[0]],
  ["40 km/h (25 mph)", 42, RAMP[1]],
  ["50 km/h (30 mph)", 52, RAMP[2]],
  ["60–70 km/h", 72, RAMP[3]],
  ["80–90 km/h", 92, RAMP[4]],
  ["≥ 100 km/h", Infinity, RAMP[5]],
];

const SURFACES: [string, string[], Rgb][] = [
  ["Asphalt", ["asphalt", "paved", "chipseal"], [92, 96, 104]],
  ["Concrete", ["concrete", "concrete:plates", "concrete:lanes"], [176, 178, 172]],
  ["Paving stones / sett", ["paving_stones", "sett", "cobblestone", "unhewn_cobblestone", "bricks", "brick"], [196, 120, 84]],
  ["Unpaved", ["unpaved", "gravel", "fine_gravel", "compacted", "dirt", "ground", "earth", "grass", "sand", "mud", "pebblestone"], [168, 136, 72]],
  ["Wood / metal", ["wood", "metal", "metal_grid"], [130, 96, 160]],
];
const SURFACE_OF = new Map(SURFACES.flatMap(([, keys, c]) => keys.map((k) => [k, c] as const)));
const SURFACE_OTHER: Rgb = [120, 170, 170];

const LAYERS: [string, (l: number) => boolean, Rgb][] = [
  ["Below the street (tunnel, layer < 0)", (l) => l < 0, [70, 120, 200]],
  ["Street level", (l) => l === 0, NONE],
  ["Layer 1", (l) => l === 1, [240, 170, 60]],
  ["Layer 2", (l) => l === 2, [226, 100, 60]],
  ["Layer 3 and up", (l) => l >= 3, [180, 40, 80]],
];

const TAGGING: [string, Rgb][] = [
  ["lanes + turn or width tagged", [36, 150, 90]],
  ["lanes tagged", [140, 200, 110]],
  ["no lanes tag (guessed)", [232, 160, 40]],
];

export const COLOR_MODES: ColorMode[] = [
  {
    id: "lanes",
    label: "Lane use",
    note: "Lanes drawn lighter are guesses: the road has no lane tags.",
    legend: [
      { label: "Driving", color: [84, 88, 96] },
      { label: "Bus", color: [176, 64, 56] },
      { label: "Bike", color: [52, 140, 86] },
      { label: "Parking", color: [124, 128, 138] },
      { label: "Sidewalk", color: [206, 201, 190] },
      { label: "Footway / path", color: PATH },
    ],
    colorOf: () => null,
  },
  {
    id: "highway",
    label: "Road class (highway=*)",
    legend: [...HIGHWAY.map(([label, , color]) => ({ label, color })), { label: "Other", color: NONE }],
    colorOf: (t) => HIGHWAY_OF.get(t.highway ?? "") ?? NONE,
  },
  {
    id: "lanecount",
    label: "Number of lanes",
    note: "Driving lanes both ways. Grey: no lanes tag.",
    legend: [...["1", "2", "3", "4", "5", "6+"].map((label, i) => ({ label, color: RAMP[i] })), { label: "not tagged", color: NONE }],
    colorOf: (t) => {
      if (isPath(t)) return PATH;
      const n = parseInt10(t.lanes);
      if (n === null) return NONE;
      const c = laneCounts(t);
      const total = Math.max(n, c.forward + c.backward + (c.bothWays ? 1 : 0));
      return RAMP[Math.max(0, Math.min(5, total - 1))];
    },
  },
  {
    id: "maxspeed",
    label: "Speed limit (maxspeed)",
    note: "Grey: no maxspeed tag.",
    legend: [...SPEEDS.map(([label, , color]) => ({ label, color })), { label: "not tagged", color: NONE }],
    colorOf: (t) => {
      if (isPath(t)) return PATH;
      const v = speedKmh(t.maxspeed ?? t["maxspeed:forward"] ?? t["maxspeed:backward"]);
      if (v === null) return NONE;
      return (SPEEDS.find(([, max]) => v <= max) ?? SPEEDS[SPEEDS.length - 1])[2];
    },
  },
  {
    id: "surface",
    label: "Surface",
    legend: [...SURFACES.map(([label, , color]) => ({ label, color })), { label: "Other value", color: SURFACE_OTHER }, { label: "not tagged", color: NONE }],
    colorOf: (t) => (t.surface ? SURFACE_OF.get(t.surface) ?? SURFACE_OTHER : NONE),
  },
  {
    id: "layer",
    label: "Level (layer, bridge, tunnel)",
    legend: LAYERS.map(([label, , color]) => ({ label, color })),
    colorOf: (t) => {
      const l = levelOf(t);
      return (LAYERS.find(([, test]) => test(l)) ?? LAYERS[1])[2];
    },
  },
  {
    id: "tagging",
    label: "Lane tagging",
    note: "Where lane tags are missing: the roads worth mapping next.",
    legend: TAGGING.map(([label, color]) => ({ label, color })),
    colorOf: (t) => {
      if (isPath(t)) return PATH;
      if (!t.lanes) return TAGGING[2][1];
      const detailed = Object.keys(t).some((k) => k.startsWith("turn:lanes") || k.startsWith("width") || k.startsWith("change:lanes"));
      return detailed ? TAGGING[0][1] : TAGGING[1][1];
    },
  },
];

export const colorMode = (id: ColorBy): ColorMode => COLOR_MODES.find((m) => m.id === id) ?? COLOR_MODES[0];
