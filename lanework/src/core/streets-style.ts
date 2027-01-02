// The street style: one JSON file that styles lane-level streets everywhere they are drawn or written. Shared with the
// sisumaps streets pipeline (osm2streets → streets-pack, whose JSON Schema is the source of truth) and its city map.
// Two parts: `geometry`, baked in when the streets are built (bands, zebra bars, deck thickness, which kinds exist),
// and `paint`, applied when they are drawn (per kind: fill, opacity, outline, visibility), per render style, the
// non-default render styles partial over `default`. A city or a user overrides it with a partial file. Pure.

/** The kinds of street surface, in draw order (the streets pipeline's `k`). */
export const STREET_KINDS = ["pier", "deck", "sidewalk", "path", "curb", "road", "parking", "rail", "bus", "bike", "junction", "white", "yellow", "zebra"] as const;
export type StreetKind = (typeof STREET_KINDS)[number];

export const RENDER_STYLES = ["default", "clay", "night", "iso"] as const;
export type RenderStyle = (typeof RENDER_STYLES)[number];

export interface KindPaint {
  /** #rrggbb */
  fill: string;
  /** 0..1, default 1 */
  opacity?: number;
  outline?: { color: string; widthPx: number };
  /** default true */
  visible?: boolean;
}

export type LinePattern = "solid" | "dashed" | "double-solid" | "solid-dashed" | "dashed-solid" | "none";

export interface LineMarking {
  pattern: LinePattern;
  widthM: number;
  dashM?: number;
  gapM?: number;
  /** between the two lines of a double line */
  spacingM?: number;
}

export interface Markings {
  centreLine: LineMarking;
  laneSeparator: LineMarking;
  arrows: { placement: "interval" | "stop-line" | "none"; intervalM?: number; endsM?: number; lengthM?: number; fill?: "outline" | "solid" };
  stopLineWidthM: number;
}

export interface StreetGeometry {
  sidewalkBandM: number;
  zebraBarM: number;
  zebraGapM: number;
  simplifyM: number;
  curbZ: number;
  paintZ: number;
  deckThicknessM: number;
  pierSpacingM: number;
  pierWidthM: number;
  pierMinHeightM: number;
  /** level rules (metres per layer, ramp grade...), as the pipeline's cities.json `levels` */
  levels: Record<string, number>;
  markings: Markings;
  /** the kinds the build emits */
  kinds: StreetKind[];
}

export interface StreetStyle {
  $schema?: string;
  version: 1;
  name: string;
  geometry: StreetGeometry;
  paint: { default: Record<StreetKind, KindPaint> } & Partial<Record<Exclude<RenderStyle, "default">, Partial<Record<StreetKind, Partial<KindPaint>>>>>;
  /** night without its own paint: every fill times `gain` */
  night: { gain: number };
}

/** A partial style (a city's or a user's override). */
export type StreetStyleOverride = {
  $schema?: string;
  version?: 1;
  name?: string;
  geometry?: Partial<Omit<StreetGeometry, "markings">> & { markings?: { [K in keyof Markings]?: Partial<Markings[K]> | Markings[K] } };
  night?: { gain: number };
  paint?: Partial<Record<RenderStyle, Partial<Record<StreetKind, Partial<KindPaint>>>>>;
};

// The city map's day colours (asphalt roads, NYC's red bus and green bike lanes, pale concrete sidewalks).
const DAY: Record<StreetKind, string> = {
  pier: "#96928c",
  deck: "#807d79",
  sidewalk: "#e0d9cc",
  path: "#d8ceba",
  curb: "#c6beb0",
  road: "#62656e",
  parking: "#70737b",
  rail: "#76685c",
  bus: "#b85246",
  bike: "#549e68",
  junction: "#62656e",
  white: "#f0f0ec",
  yellow: "#e8c33a",
  zebra: "#f0f0ec",
};

export const NIGHT_GAIN = 0.32;

export function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [255, 0, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(c: readonly number[]): string {
  return `#${c.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

const scale = (hex: string, k: number) => rgbToHex(hexToRgb(hex).map((v) => v * k));

function defaultPaint(): Record<StreetKind, KindPaint> {
  return Object.fromEntries(STREET_KINDS.map((k) => [k, { fill: DAY[k] }])) as Record<StreetKind, KindPaint>;
}

/** The streets pipeline's style/default.json (what streets-pack writes today). */
export function defaultStreetStyle(): StreetStyle {
  return {
    version: 1,
    name: "default",
    geometry: {
      sidewalkBandM: 5.5,
      zebraBarM: 0.6,
      zebraGapM: 0.6,
      simplifyM: 0.05,
      curbZ: 0.15,
      paintZ: 0.03,
      deckThicknessM: 1.2,
      pierSpacingM: 30,
      pierWidthM: 1.2,
      pierMinHeightM: 3,
      levels: { bridge_layer_m: 6.5, overpass_m: 6.5, cutting_m: 6, ramp_grade: 0.05, max_grade: 0.08, level_m: 0.3 },
      markings: {
        centreLine: { pattern: "dashed", widthM: 0.25, dashM: 2, gapM: 1, spacingM: 0.2 },
        laneSeparator: { pattern: "dashed", widthM: 0.25, dashM: 1, gapM: 1.5 },
        arrows: { placement: "interval", intervalM: 20, endsM: 5, lengthM: 1.75, fill: "outline" },
        stopLineWidthM: 0.5,
      },
      kinds: [...STREET_KINDS],
    },
    paint: { default: defaultPaint() },
    night: { gain: NIGHT_GAIN },
  };
}

const isHex = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

/** Problems in a style or override (empty: fine). */
export function validateStreetStyle(v: unknown): string[] {
  const out: string[] = [];
  const o = v as StreetStyleOverride & { version?: unknown };
  if (!o || typeof o !== "object") return ["not an object"];
  if (o.version !== undefined && o.version !== 1) out.push(`version ${String(o.version)} is not 1`);
  for (const [rs, kinds] of Object.entries(o.paint ?? {})) {
    if (!(RENDER_STYLES as readonly string[]).includes(rs)) out.push(`paint.${rs}: unknown render style`);
    for (const [k, p] of Object.entries(kinds ?? {})) {
      if (!(STREET_KINDS as readonly string[]).includes(k)) out.push(`paint.${rs}.${k}: unknown kind`);
      if (p?.fill !== undefined && !isHex(p.fill)) out.push(`paint.${rs}.${k}.fill: not #rrggbb`);
      if (p?.opacity !== undefined && !(typeof p.opacity === "number" && p.opacity >= 0 && p.opacity <= 1)) out.push(`paint.${rs}.${k}.opacity: not 0..1`);
      if (p?.outline && (!isHex(p.outline.color) || typeof p.outline.widthPx !== "number")) out.push(`paint.${rs}.${k}.outline: needs color and widthPx`);
    }
  }
  if (o.night !== undefined && !(typeof o.night?.gain === "number" && o.night.gain >= 0)) out.push("night.gain: not a number ≥ 0");
  for (const [k, n] of Object.entries(o.geometry ?? {})) {
    if (k === "levels" || k === "kinds" || k === "markings") continue;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) out.push(`geometry.${k}: not a number ≥ 0`);
  }
  if (o.geometry?.kinds) for (const k of o.geometry.kinds) if (!(STREET_KINDS as readonly string[]).includes(k)) out.push(`geometry.kinds: unknown kind ${k}`);
  return out;
}

/** A base style with an override on top (a city file, the user's edits). */
export function mergeStreetStyle(base: StreetStyle, o: StreetStyleOverride | null | undefined): StreetStyle {
  if (!o) return base;
  const paint = { ...base.paint } as StreetStyle["paint"];
  for (const rs of RENDER_STYLES) {
    const add = o.paint?.[rs];
    if (!add) continue;
    const cur = (paint[rs] ?? {}) as Record<string, Partial<KindPaint>>;
    const next: Record<string, Partial<KindPaint>> = { ...cur };
    for (const [k, p] of Object.entries(add)) next[k] = { ...cur[k], ...p };
    (paint as Record<string, unknown>)[rs] = next;
  }
  const bm = base.geometry.markings;
  const om = o.geometry?.markings;
  const markings: Markings = om
    ? {
        centreLine: { ...bm.centreLine, ...om.centreLine },
        laneSeparator: { ...bm.laneSeparator, ...om.laneSeparator },
        arrows: { ...bm.arrows, ...om.arrows },
        stopLineWidthM: om.stopLineWidthM ?? bm.stopLineWidthM,
      }
    : bm;
  return {
    ...base,
    name: o.name ?? base.name,
    geometry: { ...base.geometry, ...(o.geometry as Partial<StreetGeometry>), levels: { ...base.geometry.levels, ...o.geometry?.levels }, markings },
    paint,
    night: o.night ?? base.night,
  };
}

/** Parses a style file (complete or partial) over the default. Throws with the problems found. */
export function parseStreetStyle(json: string | unknown, base: StreetStyle = defaultStreetStyle()): StreetStyle {
  const v = typeof json === "string" ? JSON.parse(json) : json;
  const errs = validateStreetStyle(v);
  if (errs.length) throw new Error(`Not a street style: ${errs.slice(0, 4).join("; ")}`);
  return mergeStreetStyle(base, v as StreetStyleOverride);
}

/** The paint of one kind in one render style (that style's values over default's). */
export function paintOf(style: StreetStyle, kind: StreetKind, render: RenderStyle = "default"): Required<Pick<KindPaint, "fill" | "opacity" | "visible">> & Pick<KindPaint, "outline"> {
  const d = style.paint.default[kind] ?? { fill: DAY[kind] };
  const r = render === "default" ? undefined : style.paint[render]?.[kind];
  // night without paint of its own: the default fill in moonlight
  const dim = render === "night" && !r?.fill ? { fill: scale(d.fill, style.night?.gain ?? NIGHT_GAIN) } : undefined;
  const p = { ...d, ...dim, ...r };
  return { fill: p.fill, opacity: p.opacity ?? 1, visible: p.visible ?? true, outline: p.outline };
}

/** RGBA 0..255 for deck.gl. */
export function rgbaOf(style: StreetStyle, kind: StreetKind, render: RenderStyle = "default"): [number, number, number, number] {
  const p = paintOf(style, kind, render);
  return [...hexToRgb(p.fill), p.visible ? Math.round(p.opacity * 255) : 0];
}

/** What differs from a base: the smallest override that turns `base` into `style` (for "save as a city file"). */
export function diffStreetStyle(base: StreetStyle, style: StreetStyle): StreetStyleOverride {
  const out: StreetStyleOverride = {};
  if (style.name !== base.name) out.name = style.name;
  if (JSON.stringify(style.night) !== JSON.stringify(base.night)) out.night = style.night;
  const g: Partial<StreetGeometry> = {};
  for (const k of Object.keys(style.geometry) as (keyof StreetGeometry)[]) {
    if (JSON.stringify(style.geometry[k]) !== JSON.stringify(base.geometry[k])) (g as Record<string, unknown>)[k] = style.geometry[k];
  }
  if (Object.keys(g).length) out.geometry = g as StreetStyleOverride["geometry"];
  for (const rs of RENDER_STYLES) {
    const a = (base.paint[rs] ?? {}) as Record<string, Partial<KindPaint>>;
    const b = (style.paint[rs] ?? {}) as Record<string, Partial<KindPaint>>;
    const kinds: Record<string, Partial<KindPaint>> = {};
    for (const k of STREET_KINDS) {
      const d: Partial<KindPaint> = {};
      for (const f of ["fill", "opacity", "outline", "visible"] as const) if (JSON.stringify(b[k]?.[f]) !== JSON.stringify(a[k]?.[f]) && b[k]?.[f] !== undefined) (d as Record<string, unknown>)[f] = b[k]![f];
      if (Object.keys(d).length) kinds[k] = d;
    }
    if (Object.keys(kinds).length) (out.paint ??= {})[rs] = kinds as Partial<Record<StreetKind, Partial<KindPaint>>>;
  }
  return out;
}

/** Looks to start from. */
export const STREET_STYLE_PRESETS: { id: string; label: string; override: StreetStyleOverride }[] = [
  { id: "default", label: "Default", override: {} },
  {
    id: "us",
    label: "US markings",
    // the pipeline's style/us.json
    override: {
      name: "us",
      geometry: {
        markings: {
          centreLine: { pattern: "double-solid", widthM: 0.15, spacingM: 0.15 },
          laneSeparator: { pattern: "dashed", widthM: 0.15, dashM: 3, gapM: 9 },
          arrows: { placement: "stop-line", fill: "solid", lengthM: 5.5 },
          stopLineWidthM: 0.6,
        },
      },
    },
  },
  {
    id: "survey",
    label: "Lane survey",
    override: {
      name: "Lane survey",
      paint: { default: { road: { fill: "#4a5568" }, bus: { fill: "#e53e3e" }, bike: { fill: "#38a169" }, parking: { fill: "#805ad5" }, sidewalk: { fill: "#edf2f7" }, path: { fill: "#f6e05e" }, yellow: { fill: "#ffd000" } } },
    },
  },
  {
    id: "blueprint",
    label: "Blueprint",
    override: {
      name: "Blueprint",
      paint: {
        default: {
          ...Object.fromEntries(STREET_KINDS.map((k) => [k, { fill: "#1d4f91", outline: { color: "#cfe3ff", widthPx: 1 } }])),
          sidewalk: { fill: "#24599e", outline: { color: "#cfe3ff", widthPx: 1 } },
          white: { fill: "#e6f0ff" },
          yellow: { fill: "#e6f0ff" },
          zebra: { fill: "#e6f0ff" },
        },
      },
    },
  },
  {
    id: "print",
    label: "Print (greyscale)",
    override: {
      name: "Print",
      paint: {
        default: {
          road: { fill: "#8a8a8a" }, junction: { fill: "#8a8a8a" }, parking: { fill: "#a5a5a5" }, bus: { fill: "#5a5a5a" }, bike: { fill: "#b8b8b8" },
          sidewalk: { fill: "#e8e8e8" }, path: { fill: "#d9d9d9" }, curb: { fill: "#c8c8c8" }, deck: { fill: "#7a7a7a" }, pier: { fill: "#9a9a9a" },
          rail: { fill: "#6a6a6a" }, white: { fill: "#ffffff" }, yellow: { fill: "#ffffff" }, zebra: { fill: "#ffffff" },
        },
      },
    },
  },
  {
    id: "night",
    label: "Night",
    override: {
      name: "Night",
      paint: { default: Object.fromEntries(STREET_KINDS.map((k) => [k, { fill: scale(DAY[k], k === "white" || k === "yellow" || k === "zebra" ? 0.8 : 0.42) }])) },
    },
  },
];
