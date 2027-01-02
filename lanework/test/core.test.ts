import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
import {
  EditSession, Junctions, addLane, buildMesh, cycleOneway, deckHeight, diffTags, josmUrl, laneCounts, lanesOf, osmChange,
  removeLane, setBusLane, setCycleway, setParking, setSidewalk, setTurn, shiftLayer, toggleBridge, validate, vertexHeights,
  withTags, type RawWay, type Tags,
} from "../src/core/index";
import { rowToWay, tileSql } from "../src/data/geoparquet";
import { tileBounds, tileOf, tilesInView } from "../src/data/source";
import { wkbLine } from "../src/data/wkb";

const uses = (t: Tags, side: 1 | -1 = 1) => lanesOf(t, side)!.map((l) => `${l.use}:${l.dir}`);
const apply = (t: Tags, c: Record<string, string | null>) => withTags(t, c);

test("defaults: two-way residential is one lane each way, backward on the left where traffic keeps right", () => {
  assert.deepEqual(uses({ highway: "residential" }), ["driving:backward", "driving:forward"]);
  assert.deepEqual(uses({ highway: "residential" }, -1), ["driving:forward", "driving:backward"]);
  assert.equal(lanesOf({ highway: "residential" })![0].source, "default");
});

test("oneway and lanes", () => {
  assert.deepEqual(uses({ highway: "primary", oneway: "yes", lanes: "3" }), ["driving:forward", "driving:forward", "driving:forward"]);
  assert.deepEqual(uses({ highway: "motorway" }), ["driving:forward", "driving:forward"]);
  assert.deepEqual(uses({ highway: "primary", oneway: "-1", lanes: "2" }), ["driving:backward", "driving:backward"]);
  assert.deepEqual(laneCounts({ highway: "primary", lanes: "5" }), { forward: 3, backward: 2, bothWays: 0, tagged: true, oneway: 0 });
  assert.deepEqual(uses({ highway: "primary", lanes: "5", "lanes:both_ways": "1", "lanes:forward": "2" }), [
    "driving:backward", "driving:backward", "turn:both", "driving:forward", "driving:forward",
  ]);
});

test("turn lanes go to the lanes of their direction in travel order", () => {
  const l = lanesOf({ highway: "secondary", lanes: "4", "lanes:forward": "2", "lanes:backward": "2", "turn:lanes:forward": "left|through", "turn:lanes:backward": "left|through;right" })!;
  // backward lanes look reversed from the way's direction: its travel-left lane is the one next to the centre line
  assert.deepEqual(l.map((x) => x.turn), ["through;right", "left", "left", "through"]);
});

test("bus lanes from bus:lanes, lanes:bus and busway", () => {
  assert.deepEqual(uses({ highway: "primary", oneway: "yes", lanes: "3", "bus:lanes": "||designated" }), ["driving:forward", "driving:forward", "bus:forward"]);
  // NYC: lanes:bus is a count among `lanes`, on the kerb side
  assert.deepEqual(uses({ highway: "primary", oneway: "yes", lanes: "3", "lanes:bus": "1" }), ["driving:forward", "driving:forward", "bus:forward"]);
  assert.deepEqual(uses({ highway: "primary", oneway: "yes", lanes: "2", busway: "lane" }), ["driving:forward", "bus:forward"]);
  assert.deepEqual(uses({ highway: "primary", oneway: "yes", busway: "lane" }), ["driving:forward", "bus:forward"]);
});

test("kerb side: cycle lane inside parking, track outside it, sidewalks outermost", () => {
  assert.deepEqual(uses({ highway: "residential", "cycleway:right": "lane", "parking:right": "lane", sidewalk: "both" }), [
    "sidewalk:both", "driving:backward", "driving:forward", "bike:forward", "parking:forward", "sidewalk:both",
  ]);
  assert.deepEqual(uses({ highway: "residential", "cycleway:right": "track", "parking:right": "lane" }).slice(-2), ["parking:forward", "bike:forward"]);
  assert.deepEqual(uses({ highway: "residential", oneway: "yes", cycleway: "opposite_lane" }), ["bike:backward", "driving:forward"]);
  assert.deepEqual(uses({ highway: "residential", "parking:lane:both": "parallel" }), ["parking:backward", "driving:backward", "driving:forward", "parking:forward"]);
});

test("paths are one lane, width from the tag", () => {
  const l = lanesOf({ highway: "footway", width: "3" })!;
  assert.equal(l.length, 1);
  assert.equal(l[0].use, "footway");
  assert.equal(l[0].width, 3);
  assert.equal(lanesOf({ highway: "footway", footway: "sidewalk" })![0].use, "sidewalk");
  assert.equal(lanesOf({ highway: "proposed" }), null);
});

test("width scales the driving lanes to the carriageway", () => {
  const l = lanesOf({ highway: "residential", width: "8" })!;
  assert.ok(Math.abs(l.reduce((s, x) => s + x.width, 0) - 8) < 1e-9);
});

test("lane ops write consistent tags", () => {
  let t: Tags = { highway: "primary", lanes: "2" };
  t = apply(t, addLane(t, "forward"));
  assert.deepEqual([t.lanes, t["lanes:forward"], t["lanes:backward"]], ["3", "2", "1"]);
  assert.deepEqual(validate(t), []);
  t = apply(t, setTurn(t, "forward", 0, "left"));
  assert.equal(t["turn:lanes:forward"], "left|none");
  t = apply(t, addLane(t, "forward"));
  assert.equal(t["turn:lanes:forward"], "left|none|");
  assert.deepEqual(validate(t), []);
  t = apply(t, removeLane(t, "forward"));
  t = apply(t, removeLane(t, "forward"));
  assert.equal(t["lanes:forward"], "1");
  assert.equal(t["turn:lanes:forward"], "left");
  // never below one lane in total
  let o: Tags = { highway: "residential", oneway: "yes" };
  assert.deepEqual(removeLane(o, "forward"), {});
  o = apply(o, setBusLane(o, "forward", 0, true));
  assert.equal(o["bus:lanes"], "designated");
});

test("sidewalk, cycleway, parking side edits", () => {
  let t: Tags = { highway: "residential", sidewalk: "right" };
  t = apply(t, setSidewalk(t, "left", true));
  assert.equal(t.sidewalk, "both");
  t = apply(t, setSidewalk(t, "right", false));
  assert.equal(t.sidewalk, "left");
  let c: Tags = { highway: "residential", cycleway: "lane" };
  c = apply(c, setCycleway(c, "left", "no"));
  assert.equal(c.cycleway, undefined);
  assert.deepEqual([c["cycleway:left"], c["cycleway:right"]], ["no", "lane"]);
  c = apply(c, setCycleway(c, "left", "lane"));
  assert.equal(c["cycleway:both"], "lane");
  let p: Tags = { highway: "residential", "parking:lane:both": "parallel" };
  p = apply(p, setParking(p, "left", "no"));
  assert.equal(p["parking:lane:both"], undefined);
  assert.deepEqual([p["parking:left"], p["parking:right"]], ["no", "lane"]);
});

test("height ops: layer, bridge, tunnel, oneway", () => {
  let t: Tags = { highway: "primary" };
  t = apply(t, shiftLayer(t, 1));
  assert.deepEqual([t.layer, t.bridge], ["1", "yes"]);
  assert.equal(deckHeight(t), 6.5);
  t = apply(t, shiftLayer(t, -1));
  assert.deepEqual([t.layer, t.bridge], [undefined, undefined]);
  t = apply(t, toggleBridge(t));
  assert.deepEqual([t.layer, t.bridge], ["1", "yes"]);
  let o: Tags = { highway: "primary", lanes: "4", "turn:lanes:forward": "left|through" };
  o = apply(o, cycleOneway(o));
  assert.equal(o.oneway, "yes");
  assert.equal(o["turn:lanes"], "left|through");
  assert.equal(o["lanes:forward"], undefined);
});

test("validation", () => {
  assert.equal(validate({ highway: "primary", lanes: "3", "lanes:forward": "1", "lanes:backward": "1" })[0].key, "lanes");
  assert.equal(validate({ highway: "primary", oneway: "yes", lanes: "2", "turn:lanes": "left" })[0].key, "turn:lanes");
  assert.deepEqual(validate({ highway: "primary", oneway: "yes", lanes: "2", "turn:lanes": "left|through;right" }), []);
});

test("heights: a deck ramps down to the street-level roads it meets", () => {
  // a 400 m bridge along x, meeting ground roads at both ends
  const lon = (m: number) => -73.98 + m / (111_320 * Math.cos((40.75 * Math.PI) / 180));
  const bridge: RawWay = { id: 1, tags: { highway: "primary", bridge: "yes", layer: "1" }, coords: [0, 50, 100, 200, 300, 350, 400].map((m) => [lon(m), 40.75]) };
  const west: RawWay = { id: 2, tags: { highway: "primary" }, coords: [[lon(-100), 40.75], bridge.coords[0]] };
  const east: RawWay = { id: 3, tags: { highway: "primary" }, coords: [bridge.coords[6], [lon(500), 40.75]] };
  const j = new Junctions();
  const all = new Map([bridge, west, east].map((w) => [w.id, w]));
  for (const w of all.values()) j.add(w);
  const h = vertexHeights(bridge, bridge.tags, j, (id) => all.get(id)?.tags);
  assert.equal(h[0], 0);
  assert.ok(Math.abs(h[1] - 2.5) < 0.05);
  assert.equal(h[3], 6.5);
  assert.equal(h[6], 0);
  // a footway does not ground a road deck
  const foot: RawWay = { id: 4, tags: { highway: "footway" }, coords: [bridge.coords[3], [lon(200), 40.751]] };
  all.set(4, foot);
  j.add(foot);
  assert.equal(vertexHeights(bridge, bridge.tags, j, (id) => all.get(id)?.tags)[3], 6.5);
  const mesh = buildMesh(bridge, lanesOf(bridge.tags)!, h)!;
  assert.ok(mesh.raised && mesh.deck && mesh.stems.length > 0);
  assert.equal(mesh.polys.length, 2);
  assert.equal(mesh.lines[0].kind, "centre");
});

test("edit session: apply, undo, redo, changes, drafts", () => {
  const s = new EditSession();
  s.addWays([{ id: 7, tags: { highway: "primary", lanes: "2" }, coords: [[0, 0], [0.001, 0]] }]);
  assert.ok(s.apply("Add lane", [7], (t) => addLane(t, "forward")));
  assert.equal(s.tagsOf(7)!.lanes, "3");
  const ch = s.changes();
  assert.equal(ch.length, 1);
  assert.deepEqual(ch[0].set, { lanes: "3", "lanes:forward": "2", "lanes:backward": "1" });
  const draft = s.draft("test");
  s.undo();
  assert.equal(s.changes().length, 0);
  s.redo();
  assert.equal(s.tagsOf(7)!.lanes, "3");
  // a no-op is not an undo step
  assert.equal(s.apply("Nothing", [7], () => ({ lanes: "3" })), false);
  const fresh = new EditSession();
  fresh.addWays([{ id: 7, tags: { highway: "primary", lanes: "2", name: "New" }, coords: [[0, 0], [0.001, 0]] }]);
  assert.deepEqual(fresh.restore(draft), [7]);
  assert.equal(fresh.tagsOf(7)!.name, "New");
  assert.equal(fresh.tagsOf(7)!.lanes, "3");
});

test("exports: JOSM URL escapes lane lists, osmChange applies on current tags and finds conflicts", () => {
  const change = { id: 5, base: { highway: "primary", lanes: "2" }, tags: { highway: "primary", lanes: "3", "turn:lanes": "left|through" }, ...diffTags({ highway: "primary", lanes: "2" }, { highway: "primary", lanes: "3", "turn:lanes": "left|through" }) };
  const url = josmUrl(change);
  assert.match(url, /objects=w5/);
  assert.match(url, /addtags=lanes%3D3\|turn%3Alanes%3Dleft%7Cthrough/);
  const ok = osmChange([change], [{ id: 5, version: 9, nodes: [1, 2], tags: { highway: "primary", lanes: "2", name: "A & B" } }]);
  assert.equal(ok.conflicts.length, 0);
  assert.match(ok.xml, /<way id="5" version="9">/);
  assert.match(ok.xml, /<tag k="name" v="A &amp; B"\/>/);
  assert.match(ok.xml, /<tag k="turn:lanes" v="left\|through"\/>/);
  const clash = osmChange([change], [{ id: 5, version: 10, nodes: [1, 2], tags: { highway: "primary", lanes: "4" } }]);
  assert.equal(clash.conflicts[0].key, "lanes");
  assert.doesNotMatch(clash.xml, /<way/);
});

test("data: tiles, SQL, WKB rows", () => {
  const [x, y] = tileOf(14, -73.985, 40.754);
  const [w, s, e, n] = tileBounds(14, x, y);
  assert.ok(w <= -73.985 && e >= -73.985 && s <= 40.754 && n >= 40.754);
  assert.equal(tilesInView(14, [w + 1e-6, s + 1e-6, e - 1e-6, n - 1e-6]).length, 1);
  assert.match(tileSql("https://x/roads.parquet", [w, s, e, n]), /bbox\.xmax >= -7\d\.\d+ AND/);
  // little-endian LINESTRING (0 0, 1 2)
  const buf = new ArrayBuffer(1 + 4 + 4 + 32);
  const v = new DataView(buf);
  v.setUint8(0, 1);
  v.setUint32(1, 2, true);
  v.setUint32(5, 2, true);
  [0, 0, 1, 2].forEach((c, i) => v.setFloat64(9 + i * 8, c, true));
  assert.deepEqual(wkbLine(new Uint8Array(buf)), [[0, 0], [1, 2]]);
  assert.deepEqual(rowToWay({ id: 12n, k: ["highway"], v: ["primary"], geometry: new Uint8Array(buf) }), { id: 12, tags: { highway: "primary" }, coords: [[0, 0], [1, 2]] });
});

// A z14 tile of Midtown Manhattan from the New York extract, when present (scripts in README *Fixtures*): every way
// builds, and the whole tile builds well inside the budget.
const FIXTURE = new URL("./fixtures/midtown-tile.json", import.meta.url);
test("a real tile builds fast", { skip: !existsSync(FIXTURE) }, () => {
  const rows = JSON.parse(readFileSync(FIXTURE, "utf8")) as { id: number; tags: Tags; wkb: string }[];
  const ways = rows.map((r) => ({ id: r.id, tags: r.tags, coords: wkbLine(Uint8Array.from(Buffer.from(r.wkb, "hex")))! })).filter((w) => w.coords);
  const j = new Junctions();
  const byId = new Map(ways.map((w) => [w.id, w]));
  for (const w of ways) j.add(w);
  const t0 = performance.now();
  let polys = 0;
  for (const w of ways) {
    const lanes = lanesOf(w.tags);
    if (!lanes) continue;
    const m = buildMesh(w, lanes, vertexHeights(w, w.tags, j, (id) => byId.get(id)?.tags));
    polys += m?.polys.length ?? 0;
  }
  const ms = performance.now() - t0;
  console.log(`midtown tile: ${ways.length} ways, ${polys} lane polygons in ${ms.toFixed(1)} ms`);
  assert.ok(polys > ways.length);
  assert.ok(ms < 1500);
});
