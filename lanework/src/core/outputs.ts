// The street model out of Lanework, in the shared street style: streets GeoJSON in the streets pipeline's schema (so
// the city map loads it with ?streets=<URL>), a GLB of lanes, paint, decks and piers, and an SVG plan. Pure: strings
// and bytes, no DOM.
import { Frame, type P3 } from "./geometry";
import { DECK_THICKNESS, type JunctionMesh, type LanePoly, type LineKind, type PaintLine, type WayMesh } from "./mesh";
import { hexToRgb, paintOf, type RenderStyle, type StreetKind, type StreetStyle } from "./streets-style";
import type { LaneUse, Tags } from "./types";

/** Which street kind each lane use and painted line is. */
export const KIND_OF_USE: Record<LaneUse, StreetKind> = {
  driving: "road", turn: "road", bus: "bus", bike: "bike", parking: "parking", sidewalk: "sidewalk", shoulder: "road",
  footway: "path", path: "path", steps: "path",
};
export const KIND_OF_LINE: Record<LineKind, StreetKind> = { lane: "white", centre: "yellow", edge: "white" };
const LINE_WIDTH: Record<LineKind, number> = { lane: 0.15, centre: 0.25, edge: 0.15 };
const LIFT = 0.02;

/** One output polygon: the same thing every format writes. */
export interface OutPoly {
  kind: StreetKind;
  way: number;
  hw?: string;
  /** closed ring, [lon, lat, height]: the top */
  ring: P3[];
  /** feature `z`: metres above the road it lies on (paint) */
  z: number;
  /** solids (decks, piers): metres from base to top */
  t?: number;
  /** lowest height under it */
  level: number;
}

/** A ring of a lane strip: left edge then right edge back, as quads along the way. */
function stripQuads(ring: P3[]): [P3, P3, P3, P3][] {
  const n = ring.length / 2;
  const out: [P3, P3, P3, P3][] = [];
  for (let i = 0; i < n - 1; i++) out.push([ring[i], ring[i + 1], ring[2 * n - 2 - i], ring[2 * n - 1 - i]]);
  return out;
}

/** A painted line as a thin strip `w` metres wide (a ring like a lane's). */
function lineRing(path: P3[], w: number): P3[] {
  if (path.length < 2) return [];
  const f = new Frame(path[0][0], path[0][1]);
  const xy = path.map((p) => f.toXY([p[0], p[1]]));
  const left: P3[] = [];
  const right: P3[] = [];
  for (let i = 0; i < xy.length; i++) {
    const a = xy[Math.max(0, i - 1)];
    const b = xy[Math.min(xy.length - 1, i + 1)];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l = Math.hypot(dx, dy) || 1;
    const nx = dy / l;
    const ny = -dx / l;
    const [x, y] = xy[i];
    const L = f.toLonLat(x - (nx * w) / 2, y - (ny * w) / 2);
    const R = f.toLonLat(x + (nx * w) / 2, y + (ny * w) / 2);
    left.push([L[0], L[1], path[i][2]]);
    right.push([R[0], R[1], path[i][2]]);
  }
  return [...left, ...right.reverse()];
}

const minZ = (r: P3[]) => r.reduce((m, p) => Math.min(m, p[2]), Infinity);

/** Every polygon of these meshes, in draw order (structures, surfaces, paint), hidden kinds left out. */
export function outputPolys(meshes: Iterable<WayMesh>, tagsOf: (way: number) => Tags | undefined, style?: StreetStyle, render: RenderStyle = "default", junctions: Iterable<JunctionMesh> = []): OutPoly[] {
  const shown = (k: StreetKind) => !style || paintOf(style, k, render).visible;
  const piers: OutPoly[] = [];
  const decks: OutPoly[] = [];
  const surfaces: OutPoly[] = [];
  const paint: OutPoly[] = [];
  for (const m of meshes) {
    const hw = tagsOf(m.way)?.highway;
    const lane = (p: LanePoly): OutPoly => ({ kind: KIND_OF_USE[p.use], way: m.way, hw, ring: p.ring, z: 0, level: minZ(p.ring) });
    for (const p of m.polys) if (shown(KIND_OF_USE[p.use])) surfaces.push(lane(p));
    for (const l of m.lines as PaintLine[]) {
      const k = KIND_OF_LINE[l.kind];
      const ring = lineRing(l.path, LINE_WIDTH[l.kind]);
      if (ring.length && shown(k)) paint.push({ kind: k, way: m.way, hw, ring, z: LIFT, level: minZ(ring) });
    }
    if (shown("white")) for (const a of m.arrows) paint.push({ kind: "white", way: m.way, hw, ring: a.ring, z: LIFT, level: minZ(a.ring) });
    if (shown("deck")) for (const d of m.decks) decks.push({ kind: "deck", way: m.way, hw, ring: d.ring, z: 0, t: d.thickness, level: minZ(d.ring) });
    if (shown("pier")) for (const p of m.piers) piers.push({ kind: "pier", way: m.way, hw, ring: p.ring.map(([x, y]) => [x, y, p.height] as P3), z: 0, t: p.height, level: 0 });
  }
  for (const j of junctions) {
    if (!shown("junction")) break;
    surfaces.unshift({ kind: "junction", way: j.ways[0], ring: j.ring, z: 0, level: minZ(j.ring) });
    if (j.raised && j.structure && shown("deck")) decks.push({ kind: "deck", way: j.ways[0], ring: j.ring, z: 0, t: DECK_THICKNESS, level: minZ(j.ring) });
  }
  return [...piers, ...decks, ...surfaces, ...paint];
}

// ---- GeoJSON (the streets pipeline's schema: k, z, t, way, hw, level; 3D coordinates where off the street level)

const r7 = (v: number) => Math.round(v * 1e7) / 1e7;
const r2 = (v: number) => Math.round(v * 100) / 100;

export function streetsGeoJson(polys: OutPoly[], meta: { source: string; style?: string; generator?: string }): string {
  const features = polys.map((p) => {
    const raised = p.ring.some((c) => Math.abs(c[2]) > 0.05) || p.t !== undefined;
    const ring = [...p.ring, p.ring[0]].map((c) => (raised ? [r7(c[0]), r7(c[1]), r2(c[2])] : [r7(c[0]), r7(c[1])]));
    const props: Record<string, unknown> = { k: p.kind, z: p.z, way: p.way, level: r2(p.level) };
    if (p.t !== undefined) props.t = r2(p.t);
    if (p.hw) props.hw = p.hw;
    return { type: "Feature", properties: props, geometry: { type: "Polygon", coordinates: [ring] } };
  });
  return JSON.stringify({ type: "FeatureCollection", generator: meta.generator ?? "Lanework", source: meta.source, style: meta.style, attribution: "© OpenStreetMap contributors (ODbL)", features });
}

// ---- GLB: one mesh per kind, flat shaded, metres around the area's centre (x east, y up, z south)

function triangles(p: OutPoly): P3[][] {
  const out: P3[][] = [];
  const ring = p.ring;
  const strip = ring.length >= 4 && ring.length % 2 === 0;
  const top: [P3, P3, P3, P3][] = strip ? stripQuads(ring) : [];
  if (strip) for (const [a, b, c, d] of top) out.push([a, b, c], [a, c, d]);
  else for (let i = 1; i < ring.length - 1; i++) out.push([ring[0], ring[i], ring[i + 1]]);
  if (p.t !== undefined && p.t > 0) {
    // a solid: walls down to its base, and its underside
    const down = (q: P3): P3 => [q[0], q[1], q[2] - p.t!];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      out.push([a, down(a), down(b)], [a, down(b), b]);
    }
    if (strip) for (const [a, b, c, d] of top) out.push([down(a), down(c), down(b)], [down(a), down(d), down(c)]);
    else for (let i = 1; i < ring.length - 1; i++) out.push([down(ring[0]), down(ring[i + 1]), down(ring[i])]);
  }
  return out;
}

const srgbToLinear = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

export function streetsGlb(polys: OutPoly[], style: StreetStyle, render: RenderStyle = "default"): Uint8Array {
  let lon0 = 0;
  let lat0 = 0;
  let n = 0;
  for (const p of polys) for (const c of p.ring) {
    lon0 += c[0];
    lat0 += c[1];
    n++;
  }
  const frame = new Frame(n ? lon0 / n : 0, n ? lat0 / n : 0);
  const byKind = new Map<StreetKind, OutPoly[]>();
  for (const p of polys) {
    if (!byKind.has(p.kind)) byKind.set(p.kind, []);
    byKind.get(p.kind)!.push(p);
  }
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const gltf = {
    asset: { version: "2.0", generator: "Lanework" },
    scene: 0,
    scenes: [{ nodes: [] as number[] }],
    nodes: [] as unknown[],
    meshes: [] as unknown[],
    materials: [] as unknown[],
    accessors: [] as unknown[],
    bufferViews: [] as unknown[],
    buffers: [{ byteLength: 0 }],
    extras: { origin: [frame.lon0, frame.lat0], units: "metres, x east, y up, z south" },
  };
  for (const [kind, list] of byKind) {
    const pos: number[] = [];
    const nrm: number[] = [];
    // paint and lanes sit a few cm over what is under them, so nothing z-fights in a viewer
    const lift = kind === "white" || kind === "yellow" || kind === "zebra" ? 0.03 : kind === "deck" || kind === "pier" ? 0 : 0.01;
    for (const p of list)
      for (const tri of triangles(p)) {
        const v = tri.map((c) => {
          const [x, y] = frame.toXY([c[0], c[1]]);
          return [x, c[2] + lift, -y];
        });
        const ux = v[1][0] - v[0][0], uy = v[1][1] - v[0][1], uz = v[1][2] - v[0][2];
        const wx = v[2][0] - v[0][0], wy = v[2][1] - v[0][1], wz = v[2][2] - v[0][2];
        let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
        const l = Math.hypot(nx, ny, nz);
        if (l < 1e-9) continue;
        nx /= l; ny /= l; nz /= l;
        // surfaces face up whatever their ring's winding
        const flip = (p.t === undefined && ny < 0) ? -1 : 1;
        const order = flip < 0 ? [0, 2, 1] : [0, 1, 2];
        for (const i of order) {
          pos.push(...v[i]);
          nrm.push(nx * flip, ny * flip, nz * flip);
        }
      }
    if (!pos.length) continue;
    const add = (data: number[], type: "VEC3") => {
      const bytes = new Uint8Array(new Float32Array(data).buffer);
      const view = gltf.bufferViews.length;
      gltf.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength, target: 34962 });
      chunks.push(bytes);
      offset += bytes.byteLength;
      let min = [Infinity, Infinity, Infinity];
      let max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < data.length; i += 3) {
        min = min.map((m, j) => Math.min(m, data[i + j]));
        max = max.map((m, j) => Math.max(m, data[i + j]));
      }
      gltf.accessors.push({ bufferView: view, componentType: 5126, count: data.length / 3, type, min, max });
      return gltf.accessors.length - 1;
    };
    const P = add(pos, "VEC3");
    const N = add(nrm, "VEC3");
    const paint = paintOf(style, kind, render);
    const rgb = hexToRgb(paint.fill).map(srgbToLinear);
    gltf.materials.push({
      name: kind,
      pbrMetallicRoughness: { baseColorFactor: [...rgb, paint.opacity], metallicFactor: 0, roughnessFactor: 0.9 },
      ...(paint.opacity < 1 ? { alphaMode: "BLEND" } : {}),
      doubleSided: true,
    });
    gltf.meshes.push({ name: kind, primitives: [{ attributes: { POSITION: P, NORMAL: N }, material: gltf.materials.length - 1 }] });
    gltf.nodes.push({ name: kind, mesh: gltf.meshes.length - 1 });
    gltf.scenes[0].nodes.push(gltf.nodes.length - 1);
  }
  gltf.buffers[0].byteLength = offset;
  if (!offset) delete (gltf as { buffers?: unknown }).buffers;
  const pad = (b: Uint8Array, fill: number) => {
    const out = new Uint8Array(Math.ceil(b.byteLength / 4) * 4).fill(fill);
    out.set(b);
    return out;
  };
  const json = pad(new TextEncoder().encode(JSON.stringify(gltf)), 0x20);
  const bin = new Uint8Array(Math.ceil(offset / 4) * 4);
  let o = 0;
  for (const c of chunks) {
    bin.set(c, o);
    o += c.byteLength;
  }
  const total = 12 + 8 + json.byteLength + (offset ? 8 + bin.byteLength : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, json.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(json, 20);
  if (offset) {
    const at = 20 + json.byteLength;
    dv.setUint32(at, bin.byteLength, true);
    dv.setUint32(at + 4, 0x004e4942, true); // BIN
    out.set(bin, at + 8);
  }
  return out;
}

// ---- SVG plan: top-down, in metres, north up

export function streetsSvg(polys: OutPoly[], style: StreetStyle, render: RenderStyle = "default", opts: { title?: string; background?: string } = {}): string {
  let w = Infinity, s = Infinity, e = -Infinity, nn = -Infinity;
  for (const p of polys) for (const c of p.ring) {
    w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); nn = Math.max(nn, c[1]);
  }
  if (!Number.isFinite(w)) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>`;
  const f = new Frame((w + e) / 2, (s + nn) / 2);
  const [x0, y0] = f.toXY([w, nn]);
  const [x1, y1] = f.toXY([e, s]);
  const margin = 5;
  const width = x1 - x0 + 2 * margin;
  const height = y0 - y1 + 2 * margin;
  const pt = (c: P3) => {
    const [x, y] = f.toXY([c[0], c[1]]);
    return `${(x - x0 + margin).toFixed(2)},${(y0 - y + margin).toFixed(2)}`;
  };
  // street level first, raised roads over it by height (a plan shows the top)
  const order = [...polys].sort((a, b) => Math.max(...a.ring.map((c) => c[2])) - Math.max(...b.ring.map((c) => c[2])));
  const body: string[] = [];
  for (const p of order) {
    if (p.kind === "pier") continue;
    const paint = paintOf(style, p.kind, render);
    const stroke = paint.outline ? ` stroke="${paint.outline.color}" stroke-width="${(paint.outline.widthPx * 0.1).toFixed(2)}"` : "";
    body.push(`<polygon class="${p.kind}" data-way="${p.way}" points="${p.ring.map(pt).join(" ")}" fill="${paint.fill}"${paint.opacity < 1 ? ` fill-opacity="${paint.opacity}"` : ""}${stroke}/>`);
  }
  // 4 px a metre, at most 4096 px on the long side (it is a vector: zoom in for detail)
  const px = Math.min(4, 4096 / Math.max(width, height));
  const title = opts.title ? `<title>${opts.title.replace(/[<&]/g, "")}</title>` : "";
  const bg = opts.background ? `<rect width="100%" height="100%" fill="${opts.background}"/>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width.toFixed(1)} ${height.toFixed(1)}" width="${Math.round(width * px)}" height="${Math.round(height * px)}">${title}<desc>Lanework street plan, 1 unit = 1 m, north up. © OpenStreetMap contributors (ODbL). Style: ${style.name}</desc>${bg}<g stroke-linejoin="round">${body.join("")}</g></svg>`;
}
