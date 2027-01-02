// The editor's deck.gl layers. Browser-only.
//
// Street-level roads are painted flat in data order (no depth test, no z-fighting between overlapping roads at a
// junction), then everything raised is drawn with depth: deck slabs as solids, their lanes and paint pulled towards
// the camera (depth bias) so they win over their own slab. Each loaded tile is its own set of layers, tessellated
// once; ways whose current mesh differs from the tile's (edited, or next to an edit) are hidden there by colour
// alone (only the colour attribute is re-uploaded) and drawn by the small `live` set instead.
import { LineLayer, PathLayer, ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";
import type { Layer } from "@deck.gl/core";
import type { LanePoly, PaintLine, Stem, WayMesh, Deck } from "../core/mesh";
import type { LaneUse, RawNode } from "../core/types";
import { defaultStreetStyle, rgbaOf, paintOf, hexToRgb, type RenderStyle, type StreetKind, type StreetStyle } from "../core/streets-style";
import type { Rgb } from "./color-by";
import { KIND_OF_LINE, KIND_OF_USE } from "../core/outputs";
export { KIND_OF_LINE, KIND_OF_USE };

type Rgba = [number, number, number, number];

/** The colours a style gives Lanework's lanes, lines and structures: looked up once per style, not per polygon. */
export interface Palette {
  style: StreetStyle;
  render: RenderStyle;
  kind: Record<StreetKind, Rgba>;
  outline: Partial<Record<StreetKind, { color: Rgba; widthPx: number }>>;
}

export function paletteOf(style: StreetStyle, render: RenderStyle = "default"): Palette {
  const kind = {} as Record<StreetKind, Rgba>;
  const outline: Palette["outline"] = {};
  for (const k of Object.keys(style.paint.default) as StreetKind[]) {
    kind[k] = rgbaOf(style, k, render);
    const o = paintOf(style, k, render).outline;
    if (o && o.widthPx > 0) outline[k] = { color: [...hexToRgb(o.color), 255], widthPx: o.widthPx };
  }
  return { style, render, kind, outline };
}

export const DEFAULT_PALETTE = paletteOf(defaultStreetStyle());

/** A lane use's colour in a palette (the cross-section, legends). */
export const laneRgb = (pal: Palette, use: LaneUse): [number, number, number] => {
  const c = pal.kind[KIND_OF_USE[use]];
  return [c[0], c[1], c[2]];
};

const FLAT = { depthCompare: "always", depthWriteEnabled: false } as const;
const SOLID = { depthCompare: "less-equal", depthWriteEnabled: true } as const;
const ON_DECK = { depthCompare: "less-equal", depthWriteEnabled: true, depthBias: -2, depthBiasSlopeScale: -2 } as const;
const PAINT_ON_DECK = { depthCompare: "less-equal", depthWriteEnabled: false, depthBias: -4, depthBiasSlopeScale: -4 } as const;
const OVERLAY = { depthCompare: "always", depthWriteEnabled: false } as const;

export interface MeshSet {
  key: string;
  flat: LanePoly[];
  flatLines: PaintLine[];
  raised: LanePoly[];
  raisedLines: PaintLine[];
  decks: Deck[];
  stems: Stem[];
}

export function meshSet(key: string, meshes: Iterable<WayMesh>): MeshSet {
  const s: MeshSet = { key, flat: [], flatLines: [], raised: [], raisedLines: [], decks: [], stems: [] };
  for (const m of meshes) {
    if (m.raised) {
      s.raised.push(...m.polys);
      s.raisedLines.push(...m.lines);
      if (m.deck) s.decks.push(m.deck);
      s.stems.push(...m.stems);
    } else {
      // tunnels first, so roads on the street level cover them
      if (m.covered) s.flat.unshift(...m.polys);
      else s.flat.push(...m.polys);
      s.flatLines.push(...m.lines);
    }
  }
  return s;
}

const SIDE_USES = new Set<LaneUse>(["sidewalk", "parking", "shoulder"]);

function laneColor(p: LanePoly, hidden: ReadonlySet<number> | null, colorOf: ((way: number) => Rgb | null) | undefined, pal: Palette): Rgba {
  if (hidden?.has(p.way)) return [0, 0, 0, 0];
  const base = pal.kind[KIND_OF_USE[p.use]];
  const a = Math.round(base[3] * (p.covered ? 0.28 : p.guessed ? 0.8 : 1));
  const by = colorOf?.(p.way);
  if (by) {
    // the kerb-side strips stay lighter, so the cross-section still reads under a "colour by" mode
    if (SIDE_USES.has(p.use)) return [(by[0] + 2 * 236) / 3, (by[1] + 2 * 233) / 3, (by[2] + 2 * 226) / 3, a];
    return [by[0], by[1], by[2], a];
  }
  return [base[0], base[1], base[2], a];
}

/** Tagged highway nodes, by kind. */
export const NODE_KINDS: { label: string; test: (n: RawNode) => boolean; color: Rgb }[] = [
  { label: "Traffic signals", test: (n) => n.tags.highway === "traffic_signals" || n.tags.crossing === "traffic_signals", color: [226, 52, 40] },
  { label: "Stop sign", test: (n) => n.tags.highway === "stop", color: [176, 20, 40] },
  { label: "Give way", test: (n) => n.tags.highway === "give_way", color: [242, 160, 30] },
  { label: "Crossing", test: (n) => n.tags.highway === "crossing" || n.tags.railway === "crossing", color: [250, 250, 250] },
  { label: "Bus stop", test: (n) => n.tags.highway === "bus_stop", color: [40, 110, 220] },
  { label: "Street lamp", test: (n) => n.tags.highway === "street_lamp", color: [250, 216, 80] },
  { label: "Other", test: () => true, color: [160, 120, 200] },
];
export const nodeKind = (n: RawNode) => NODE_KINDS.findIndex((k) => k.test(n));

export interface LayerOptions {
  /** ways drawn by the live set: hidden from the tiles */
  hidden: ReadonlySet<number>;
  hiddenVersion: number;
  beforeId?: string;
  pickable: boolean;
  /** "colour roads by": a way's colour, or null for its lanes' own */
  colorOf?: (way: number) => Rgb | null;
  /** bumps when colorOf changes */
  colorVersion?: number | string;
  /** lane paint (default true) */
  paint?: boolean;
  /** tagged nodes to draw */
  nodes?: RawNode[];
  /** the street style's colours (default: the default style) */
  palette?: Palette;
}

function setLayers(s: MeshSet, opts: LayerOptions, live: boolean): { flat: Layer[]; raised: Layer[] } {
  const hidden = live ? null : opts.hidden;
  const trig = `${live ? 0 : opts.hiddenVersion}:${opts.colorVersion ?? 0}`;
  const colorOf = opts.colorOf;
  const paint = opts.paint !== false;
  const pal = opts.palette ?? DEFAULT_PALETTE;
  const lineColor = (d: PaintLine): Rgba => (hidden?.has(d.way) ? [0, 0, 0, 0] : pal.kind[KIND_OF_LINE[d.kind]]);
  const outlined = Object.keys(pal.outline).length > 0;
  const outlineOf = (d: LanePoly): Rgba => (hidden?.has(d.way) ? [0, 0, 0, 0] : pal.outline[KIND_OF_USE[d.use]]?.color ?? [0, 0, 0, 0]);
  const id = (part: string) => `lw-${live ? "live" : "tile"}-${part}-${s.key}`;
  const before = opts.beforeId ? { beforeId: opts.beforeId } : {};
  const flat: Layer[] = [];
  const raised: Layer[] = [];
  if (s.flat.length)
    flat.push(new SolidPolygonLayer<LanePoly>({
      id: id("lanes"), data: s.flat, getPolygon: (d: LanePoly) => d.ring, getFillColor: (d: LanePoly) => laneColor(d, hidden, colorOf, pal),
      updateTriggers: { getFillColor: trig }, pickable: opts.pickable, parameters: FLAT, ...before,
    } as never));
  if (outlined && s.flat.length)
    flat.push(new PathLayer<LanePoly>({
      id: id("outline"), data: s.flat, getPath: (d: LanePoly) => [...d.ring, d.ring[0]], getColor: outlineOf,
      getWidth: (d: LanePoly) => pal.outline[KIND_OF_USE[d.use]]?.widthPx ?? 0, widthUnits: "pixels", updateTriggers: { getColor: trig, getWidth: trig },
      parameters: FLAT, ...before,
    } as never));
  if (paint && s.flatLines.length)
    flat.push(new PathLayer<PaintLine>({
      id: id("paint"), data: s.flatLines, getPath: (d: PaintLine) => d.path, getColor: lineColor,
      getWidth: (d: PaintLine) => (d.kind === "centre" ? 0.25 : 0.15), widthUnits: "meters", widthMinPixels: 0.5, updateTriggers: { getColor: trig },
      parameters: FLAT, ...before,
    } as never));
  if (s.decks.length)
    raised.push(new SolidPolygonLayer<Deck>({
      id: id("decks"), data: s.decks, extruded: true,
      getPolygon: (d: Deck) => d.ring.map(([x, y, z]: number[]) => [x, y, z - d.thickness]), getElevation: (d: Deck) => d.thickness,
      getFillColor: (d: Deck) => (hidden?.has(d.way) ? [0, 0, 0, 0] : pal.kind.deck), updateTriggers: { getFillColor: trig },
      material: { ambient: 0.55, diffuse: 0.5, shininess: 8, specularColor: [40, 40, 40] }, pickable: opts.pickable, parameters: SOLID, ...before,
    } as never));
  if (s.stems.length)
    raised.push(new LineLayer<Stem>({
      id: id("stems"), data: s.stems, getSourcePosition: (d: Stem) => d.from, getTargetPosition: (d: Stem) => d.to,
      getColor: (d: Stem) => (hidden?.has(d.way) ? [0, 0, 0, 0] : pal.kind.pier), getWidth: 3, widthUnits: "pixels",
      updateTriggers: { getColor: trig }, parameters: SOLID, ...before,
    } as never));
  if (s.raised.length)
    raised.push(new SolidPolygonLayer<LanePoly>({
      id: id("raised-lanes"), data: s.raised, getPolygon: (d: LanePoly) => d.ring, getFillColor: (d: LanePoly) => laneColor(d, hidden, colorOf, pal),
      updateTriggers: { getFillColor: trig }, pickable: opts.pickable, parameters: ON_DECK, ...before,
    } as never));
  if (outlined && s.raised.length)
    raised.push(new PathLayer<LanePoly>({
      id: id("raised-outline"), data: s.raised, getPath: (d: LanePoly) => [...d.ring, d.ring[0]], getColor: outlineOf,
      getWidth: (d: LanePoly) => pal.outline[KIND_OF_USE[d.use]]?.widthPx ?? 0, widthUnits: "pixels", updateTriggers: { getColor: trig, getWidth: trig },
      parameters: PAINT_ON_DECK, ...before,
    } as never));
  if (paint && s.raisedLines.length)
    raised.push(new PathLayer<PaintLine>({
      id: id("raised-paint"), data: s.raisedLines, getPath: (d: PaintLine) => d.path, getColor: lineColor,
      getWidth: (d: PaintLine) => (d.kind === "centre" ? 0.25 : 0.15), widthUnits: "meters", widthMinPixels: 0.5, updateTriggers: { getColor: trig },
      parameters: PAINT_ON_DECK, ...before,
    } as never));
  return { flat, raised };
}

export interface Highlight {
  hover: WayMesh | null;
  selected: WayMesh[];
  /** ways with validation errors */
  issues: WayMesh[];
}

function outlineLayers(h: Highlight): Layer[] {
  const out: Layer[] = [];
  const closed = (m: WayMesh) => [...m.outline, m.outline[0]];
  if (h.issues.length)
    out.push(new PathLayer<WayMesh>({ id: "lw-issues", data: h.issues, getPath: closed, getColor: [230, 60, 40, 220], getWidth: 2, widthUnits: "pixels", parameters: OVERLAY } as never));
  if (h.selected.length) {
    out.push(new SolidPolygonLayer<WayMesh>({ id: "lw-selected-fill", data: h.selected, getPolygon: (m: WayMesh) => m.outline, getFillColor: [40, 170, 255, 60], parameters: OVERLAY } as never));
    out.push(new PathLayer<WayMesh>({ id: "lw-selected", data: h.selected, getPath: closed, getColor: [30, 150, 255, 255], getWidth: 3, widthUnits: "pixels", parameters: OVERLAY } as never));
  }
  if (h.hover)
    out.push(new PathLayer<WayMesh>({ id: "lw-hover", data: [h.hover], getPath: closed, getColor: [255, 190, 40, 255], getWidth: 2.5, widthUnits: "pixels", parameters: OVERLAY } as never));
  return out;
}

function nodeLayers(nodes: RawNode[] | undefined, opts: LayerOptions, selectedNode: number | null): Layer[] {
  if (!nodes?.length) return [];
  const before = opts.beforeId ? { beforeId: opts.beforeId } : {};
  return [
    new ScatterplotLayer<RawNode>({
      id: "lw-nodes", data: nodes, getPosition: (n: RawNode) => n.coord, getFillColor: (n: RawNode) => NODE_KINDS[nodeKind(n)].color,
      getLineColor: (n: RawNode) => (n.id === selectedNode ? [30, 150, 255, 255] : [30, 32, 36, 230]),
      getRadius: (n: RawNode) => (n.tags.highway === "crossing" ? 1.4 : 1.8), radiusUnits: "meters", radiusMinPixels: 3, radiusMaxPixels: 14,
      stroked: true, getLineWidth: (n: RawNode) => (n.id === selectedNode ? 3 : 1), lineWidthUnits: "pixels",
      updateTriggers: { getLineColor: selectedNode, getLineWidth: selectedNode },
      pickable: opts.pickable, parameters: FLAT, ...before,
    } as never),
  ];
}

/** Every layer, in drawing order: the street level of every tile, its tagged nodes, the raised roads, the outlines. */
export function editorLayers(tiles: MeshSet[], live: MeshSet, opts: LayerOptions, highlight: Highlight, selectedNode: number | null = null): Layer[] {
  const parts = tiles.map((t) => setLayers(t, opts, false));
  const l = setLayers(live, opts, true);
  return [...parts.flatMap((p) => p.flat), ...l.flat, ...nodeLayers(opts.nodes, opts, selectedNode), ...parts.flatMap((p) => p.raised), ...l.raised, ...outlineLayers(highlight)];
}
