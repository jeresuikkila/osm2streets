import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STREET_KINDS, buildMesh, defaultStreetStyle, diffStreetStyle, lanesOf, mergeStreetStyle, outputPolys, paintOf, parseStreetStyle,
  rgbaOf, streetsGeoJson, streetsGlb, streetsSvg, validateStreetStyle, type RawWay,
} from "../src/core/index";

const style = defaultStreetStyle();

test("street style: defaults are the city map's colours, overrides merge, render styles fall back", () => {
  assert.equal(paintOf(style, "bus").fill, "#b85246");
  assert.deepEqual(rgbaOf(style, "road"), [98, 101, 110, 255]);
  const s = mergeStreetStyle(style, { name: "Mine", paint: { default: { bus: { fill: "#ff0000" } }, iso: { road: { opacity: 0.5 } } }, geometry: { deckThicknessM: 1.5 } });
  assert.equal(paintOf(s, "bus").fill, "#ff0000");
  assert.equal(paintOf(s, "road", "iso").opacity, 0.5);
  assert.equal(paintOf(s, "road", "iso").fill, "#62656e");
  assert.equal(paintOf(s, "sidewalk", "night").fill !== paintOf(s, "sidewalk").fill, true);
  // the smallest override back, and round trip through JSON
  const d = diffStreetStyle(style, s);
  assert.deepEqual(d, { name: "Mine", geometry: { deckThicknessM: 1.5 }, paint: { default: { bus: { fill: "#ff0000" } }, iso: { road: { opacity: 0.5 } } } });
  assert.deepEqual(parseStreetStyle(JSON.stringify(d)), s);
  assert.deepEqual(validateStreetStyle({ paint: { default: { road: { fill: "red" }, lava: {} } }, geometry: { zebraBarM: -1 } }), [
    "paint.default.road.fill: not #rrggbb", "paint.default.lava: unknown kind", "geometry.zebraBarM: not a number ≥ 0",
  ]);
  assert.throws(() => parseStreetStyle("{\"version\": 2}"), /version 2/);
  // markings merge field by field (the pipeline's us.json shape)
  const us = mergeStreetStyle(style, { geometry: { markings: { centreLine: { pattern: "double-solid", widthM: 0.15 } } } });
  assert.deepEqual(us.geometry.markings.centreLine, { pattern: "double-solid", widthM: 0.15, dashM: 2, gapM: 1, spacingM: 0.2 });
  assert.equal(us.geometry.markings.stopLineWidthM, 0.5);
  // night without its own paint dims the default by night.gain
  assert.equal(paintOf(style, "road", "night").fill, "#1f2023");
  // hidden: alpha 0
  assert.equal(rgbaOf(mergeStreetStyle(style, { paint: { default: { path: { visible: false } } } }), "path")[3], 0);
  assert.equal(Object.keys(style.paint.default).length, STREET_KINDS.length);
});

function bridgeMesh() {
  const way: RawWay = { id: 7, tags: { highway: "primary", lanes: "2", bridge: "yes", layer: "1", sidewalk: "both" }, coords: [[-73.98, 40.75], [-73.979, 40.7505], [-73.978, 40.751]] };
  const lanes = lanesOf(way.tags)!;
  return buildMesh(way, lanes, [6.5, 6.5, 6.5])!;
}

test("outputs: streets GeoJSON in the pipeline's schema, GLB, SVG", () => {
  const m = bridgeMesh();
  const polys = outputPolys([m], () => ({ highway: "primary" }), style);
  const kinds = new Set(polys.map((p) => p.kind));
  for (const k of ["deck", "pier", "road", "sidewalk", "yellow"]) assert.ok(kinds.has(k as never), k);
  const fc = JSON.parse(streetsGeoJson(polys, { source: "test" }));
  const deck = fc.features.find((f: { properties: { k: string } }) => f.properties.k === "deck");
  assert.equal(deck.properties.t, 0.9); // the mesh's own deck (Lanework's heights), not the pipeline's geometry
  assert.equal(deck.properties.way, 7);
  assert.equal(deck.properties.hw, "primary");
  assert.equal(deck.geometry.coordinates[0][0].length, 3);
  assert.equal(deck.geometry.coordinates[0][0][2], 6.5);
  const ring = deck.geometry.coordinates[0];
  assert.deepEqual(ring[0], ring[ring.length - 1]);
  // hidden kinds are left out
  assert.ok(!outputPolys([m], () => undefined, mergeStreetStyle(style, { paint: { default: { pier: { visible: false } } } })).some((p) => p.kind === "pier"));

  const glb = streetsGlb(polys, style);
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  assert.equal(dv.getUint32(0, true), 0x46546c67);
  assert.equal(dv.getUint32(8, true), glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
  assert.ok(gltf.meshes.some((x: { name: string }) => x.name === "deck"));
  assert.equal(gltf.buffers[0].byteLength % 4, 0);
  const bus = gltf.materials.find((x: { name: string }) => x.name === "road");
  assert.ok(bus.pbrMetallicRoughness.baseColorFactor[0] < 0.2); // linear, not sRGB

  const svg = streetsSvg(polys, style);
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 [\d.]+ [\d.]+"/);
  assert.match(svg, /class="road" data-way="7"[^>]*fill="#62656e"/);
  assert.doesNotMatch(svg, /class="pier"/);
});
