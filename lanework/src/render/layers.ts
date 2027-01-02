// The editor's deck.gl layers. Browser-only.
//
// Street-level roads are painted flat in data order (no depth test, no z-fighting between overlapping roads at a
// junction), then everything raised is drawn with depth: deck slabs as solids, their lanes and paint pulled towards
// the camera (depth bias) so they win over their own slab. Each loaded tile is its own set of layers, tessellated
// once; ways whose current mesh differs from the tile's (edited, or next to an edit) are hidden there by colour
// alone (only the colour attribute is re-uploaded) and drawn by the small `live` set instead.
import { LineLayer, PathLayer, ScatterplotLayer, SolidPolygonLayer } from "@deck.gl/layers";
import type { Layer } from "@deck.gl/core";
import { DECK_THICKNESS, type Arrow, type Deck, type JunctionMesh, type LanePoly, type PaintLine, type Pier, type Shadow, type Wall, type WayMesh } from "../core/mesh";
import type { LaneUse, RawNode } from "../core/types";
import { defaultStreetStyle, rgbaOf, paintOf, hexToRgb, type RenderStyle, type StreetKind, type StreetStyle } from "../core/streets-style";
import type { P3 } from "../core/geometry";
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
  flatArrows: Arrow[];
  flatJunctions: JunctionMesh[];
  raised: LanePoly[];
  raisedLines: PaintLine[];
  raisedArrows: Arrow[];
  raisedJunctions: JunctionMesh[];
  decks: Deck[];
  walls: Wall[];
  piers: Pier[];
  shadows: Shadow[];
}

export function meshSet(key: string, meshes: Iterable<WayMesh>, junctions: Iterable<JunctionMesh> = []): MeshSet {
  const s: MeshSet = { key, flat: [], flatLines: [], flatArrows: [], flatJunctions: [], raised: [], raisedLines: [], raisedArrows: [], raisedJunctions: [], decks: [], walls: [], piers: [], shadows: [] };
  for (const m of meshes) {
    if (m.raised) {
      s.raised.push(...m.polys);
      s.raisedLines.push(...m.lines);
      s.raisedArrows.push(...m.arrows);
      s.decks.push(...m.decks);
      s.walls.push(...m.walls);
      s.piers.push(...m.piers);
      s.shadows.push(...m.shadows);
    } else {
      // tunnels first, so roads on the street level cover them
      if (m.covered) s.flat.unshift(...m.polys);
      else s.flat.push(...m.polys);
      s.flatLines.push(...m.lines);
      s.flatArrows.push(...m.arrows);
    }
  }
  for (const j of junctions) {
    if (j.raised) {
      s.raisedJunctions.push(j);
      if (j.structure) s.decks.push({ way: j.ways[0], ring: j.ring, thickness: DECK_THICKNESS });
    } else s.flatJunctions.push(j);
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
  /** junctions (node keys) drawn by the live set */
  hiddenNodes?: ReadonlySet<string>;
  /** arrows on the lanes (default true; the editor turns them off when zoomed out) */
  arrows?: boolean;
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

const SHADOW: Rgba = [18, 22, 30, 46];

function setLayers(s: MeshSet, opts: LayerOptions, live: boolean): { flat: Layer[]; shadow: Layer[]; raised: Layer[] } {
  const hidden = live ? null : opts.hidden;
  const hiddenNodes = live ? null : opts.hiddenNodes ?? null;
  const trig = `${live ? 0 : opts.hiddenVersion}:${opts.colorVersion ?? 0}`;
  const colorOf = opts.colorOf;
  const paint = opts.paint !== false;
  const arrows = paint && opts.arrows !== false;
  const pal = opts.palette ?? DEFAULT_PALETTE;
  const none: Rgba = [0, 0, 0, 0];
  const gone = (d: { way: number }) => !!hidden?.has(d.way);
  const lineColor = (d: PaintLine): Rgba => (gone(d) ? none : pal.kind[KIND_OF_LINE[d.kind]]);
  const arrowColor = (d: Arrow): Rgba => (gone(d) ? none : [pal.kind.white[0], pal.kind.white[1], pal.kind.white[2], Math.round(pal.kind.white[3] * 0.82)]);
  const junctionColor = (d: JunctionMesh): Rgba => {
    if (hiddenNodes?.has(d.node)) return none;
    const by = colorOf?.(d.ways[0]);
    const c = pal.kind.junction;
    return by ? [by[0], by[1], by[2], c[3]] : [c[0], c[1], c[2], Math.round(c[3] * (d.covered ? 0.28 : 1))];
  };
  const deckColor = (d: { way: number }): Rgba => (gone(d) ? none : pal.kind.deck);
  // an embankment is earth, not concrete: a step towards the ground from the deck's colour
  const bank: Rgba = [Math.round(pal.kind.deck[0] * 0.55 + 168 * 0.45), Math.round(pal.kind.deck[1] * 0.55 + 164 * 0.45), Math.round(pal.kind.deck[2] * 0.55 + 154 * 0.45), 235];
  const wallColor = (d: { way: number }): Rgba => (gone(d) ? none : bank);
  const outlined = Object.keys(pal.outline).length > 0;
  const outlineOf = (d: LanePoly): Rgba => (gone(d) ? none : pal.outline[KIND_OF_USE[d.use]]?.color ?? none);
  const id = (part: string) => `lw-${live ? "live" : "tile"}-${part}-${s.key}`;
  const before = opts.beforeId ? { beforeId: opts.beforeId } : {};
  const material = { ambient: 0.55, diffuse: 0.5, shininess: 8, specularColor: [40, 40, 40] };
  const flat: Layer[] = [];
  const shadow: Layer[] = [];
  const raised: Layer[] = [];
  if (s.flatJunctions.length)
    flat.push(new SolidPolygonLayer<JunctionMesh>({
      id: id("junctions"), data: s.flatJunctions, getPolygon: (d: JunctionMesh) => d.ring, getFillColor: junctionColor,
      updateTriggers: { getFillColor: trig }, pickable: opts.pickable, parameters: FLAT, ...before,
    } as never));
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
  if (s.flatArrows.length)
    flat.push(new SolidPolygonLayer<Arrow>({
      id: id("arrows"), data: s.flatArrows, visible: arrows, getPolygon: (d: Arrow) => d.ring, getFillColor: arrowColor,
      updateTriggers: { getFillColor: trig }, parameters: FLAT, ...before,
    } as never));
  if (s.shadows.length)
    shadow.push(new SolidPolygonLayer<Shadow>({
      id: id("shadows"), data: s.shadows, getPolygon: (d: Shadow) => d.ring, getFillColor: (d: Shadow) => (gone(d) ? none : SHADOW),
      updateTriggers: { getFillColor: trig }, parameters: FLAT, ...before,
    } as never));
  if (s.decks.length)
    raised.push(new SolidPolygonLayer<Deck>({
      id: id("decks"), data: s.decks, extruded: true,
      getPolygon: (d: Deck) => d.ring.map(([x, y, z]: number[]) => [x, y, z - d.thickness]), getElevation: (d: Deck) => d.thickness,
      getFillColor: deckColor, updateTriggers: { getFillColor: trig }, material, pickable: opts.pickable, parameters: SOLID, ...before,
    } as never));
  if (s.piers.length)
    raised.push(new SolidPolygonLayer<Pier>({
      id: id("piers"), data: s.piers, extruded: true, getPolygon: (d: Pier) => d.ring, getElevation: (d: Pier) => d.height,
      getFillColor: (d: Pier) => (gone(d) ? none : pal.kind.pier), updateTriggers: { getFillColor: trig }, material, parameters: SOLID, ...before,
    } as never));
  if (s.walls.length)
    raised.push(new SolidPolygonLayer<Wall>({
      id: id("walls"), data: s.walls, _full3d: true, getPolygon: (d: Wall) => d.ring, getFillColor: wallColor,
      updateTriggers: { getFillColor: trig }, parameters: SOLID, ...before,
    } as never));
  if (s.raisedJunctions.length)
    raised.push(new SolidPolygonLayer<JunctionMesh>({
      id: id("raised-junctions"), data: s.raisedJunctions, getPolygon: (d: JunctionMesh) => d.ring, getFillColor: junctionColor,
      updateTriggers: { getFillColor: trig }, pickable: opts.pickable, parameters: ON_DECK, ...before,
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
  if (s.raisedArrows.length)
    raised.push(new SolidPolygonLayer<Arrow>({
      id: id("raised-arrows"), data: s.raisedArrows, visible: arrows, getPolygon: (d: Arrow) => d.ring, getFillColor: arrowColor,
      updateTriggers: { getFillColor: trig }, parameters: PAINT_ON_DECK, ...before,
    } as never));
  return { flat, shadow, raised };
}

export interface Highlight {
  hover: WayMesh | null;
  selected: WayMesh[];
  /** ways with validation errors */
  issues: WayMesh[];
  /** the picked junction and the one under the pointer */
  junction?: JunctionMesh | null;
  hoverJunction?: JunctionMesh | null;
}

const SELECT: [number, number, number] = [24, 132, 255];
const HOVER: [number, number, number] = [255, 176, 32];

// Selection reads as a thick line with a light wash of its colour over the road: a white casing under the line keeps
// it visible on dark asphalt and on the basemap alike.
function outlineLayers(h: Highlight): Layer[] {
  const out: Layer[] = [];
  const closed = (m: { outline?: P3[]; ring?: P3[] }) => {
    const r = (m.outline ?? m.ring)!;
    return [...r, r[0]];
  };
  const stroke = (id: string, data: unknown[], color: number[], width: number) =>
    new PathLayer({ id, data, getPath: closed, getColor: color, getWidth: width, widthUnits: "pixels", jointRounded: true, capRounded: true, parameters: OVERLAY } as never);
  const wash = (id: string, data: unknown[], color: number[]) =>
    new SolidPolygonLayer({ id, data, getPolygon: (m: { outline?: P3[]; ring?: P3[] }) => m.outline ?? m.ring, getFillColor: color, parameters: OVERLAY } as never);
  if (h.issues.length) out.push(stroke("lw-issues", h.issues, [230, 60, 40, 230], 2.5));
  if (h.selected.length) {
    out.push(wash("lw-selected-fill", h.selected, [...SELECT, 44]));
    out.push(stroke("lw-selected-case", h.selected, [255, 255, 255, 235], 7));
    out.push(stroke("lw-selected", h.selected, [...SELECT, 255], 4));
  }
  if (h.junction) {
    out.push(wash("lw-junction-fill", [h.junction], [...SELECT, 60]));
    out.push(stroke("lw-junction-case", [h.junction], [255, 255, 255, 235], 7));
    out.push(stroke("lw-junction", [h.junction], [...SELECT, 255], 4));
  }
  if (h.hover) {
    out.push(wash("lw-hover-fill", [h.hover], [...HOVER, 34]));
    out.push(stroke("lw-hover", [h.hover], [...HOVER, 255], 3));
  }
  if (h.hoverJunction) {
    out.push(wash("lw-hoverj-fill", [h.hoverJunction], [...HOVER, 46]));
    out.push(stroke("lw-hoverj", [h.hoverJunction], [...HOVER, 255], 3));
  }
  return out;
}

function nodeLayers(nodes: RawNode[] | undefined, opts: LayerOptions, selectedNode: number | null): Layer[] {
  if (!nodes?.length) return [];
  const before = opts.beforeId ? { beforeId: opts.beforeId } : {};
  return [
    new ScatterplotLayer<RawNode>({
      id: "lw-nodes", data: nodes, getPosition: (n: RawNode) => n.coord, getFillColor: (n: RawNode) => NODE_KINDS[nodeKind(n)].color,
      getLineColor: (n: RawNode) => (n.id === selectedNode ? [30, 150, 255, 255] : [30, 32, 36, 150]),
      getRadius: (n: RawNode) => (n.tags.highway === "street_lamp" ? 0.7 : n.tags.highway === "crossing" ? 1.1 : 1.5), radiusUnits: "meters", radiusMinPixels: 2, radiusMaxPixels: 10,
      stroked: true, getLineWidth: (n: RawNode) => (n.id === selectedNode ? 3 : 1), lineWidthUnits: "pixels",
      updateTriggers: { getLineColor: selectedNode, getLineWidth: selectedNode },
      pickable: opts.pickable, parameters: FLAT, ...before,
    } as never),
  ];
}

/**
 * Every layer, in drawing order: the street level of every tile, its tagged nodes, the shadows of what is raised, the
 * raised roads and what holds them up, the outlines, then the editor's own overlays (height handles...).
 */
export function editorLayers(tiles: MeshSet[], live: MeshSet, opts: LayerOptions, highlight: Highlight, selectedNode: number | null = null, overlays: Layer[] = []): Layer[] {
  const parts = tiles.map((t) => setLayers(t, opts, false));
  const l = setLayers(live, opts, true);
  return [
    ...parts.flatMap((p) => p.flat), ...l.flat, ...nodeLayers(opts.nodes, opts, selectedNode),
    ...parts.flatMap((p) => p.shadow), ...l.shadow, ...parts.flatMap((p) => p.raised), ...l.raised, ...outlineLayers(highlight), ...overlays,
  ];
}
