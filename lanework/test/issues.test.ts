import assert from "node:assert/strict";
import { test } from "node:test";
import { countFindings, crossingPairs, findIssues, flatProfile, scanFindings, SCAN_KINDS, type RawWay, type WayProfile } from "../src/core/index";
import { rowToScanned, scanSql } from "../src/data/geoparquet";

const LAT = 40.75;
const lon = (m: number) => -73.98 + m / (111_320 * Math.cos((LAT * Math.PI) / 180));
const lat = (m: number) => LAT + m / 110_540;
const way = (id: number, tags: Record<string, string>, pts: [number, number][]): RawWay => ({ id, tags, coords: pts.map(([x, y]) => [lon(x), lat(y)]) });
const find = (ways: RawWay[], profileOf?: (id: number) => WayProfile | undefined) => findIssues({ ways, pairs: crossingPairs(ways), tagsOf: (id) => ways.find((w) => w.id === id)?.tags, profileOf });

test("roads that cross without a shared node are found once, and a junction is not", () => {
  const a = way(1, { highway: "primary", lanes: "2" }, [[-100, 0], [0, 0], [100, 0]]);
  const through = way(2, { highway: "residential" }, [[0, -80], [0, 0], [0, 80]]); // shares the node at 0,0
  const over = way(3, { highway: "residential" }, [[50, -80], [50, 80]]); // no node on way 1
  const pairs = crossingPairs([a, through, over]);
  assert.equal(pairs.length, 1);
  assert.deepEqual([pairs[0].a, pairs[0].b], [1, 3]);
  assert.ok(Math.abs(pairs[0].ta - 0.5) < 0.01 && pairs[0].ia === 1);
  const f = find([a, through, over]).filter((x) => x.kind === "crossing");
  assert.equal(f.length, 1);
  assert.equal(f[0].level, "error");
  assert.equal(f[0].other, 3);
});

test("a tagged bridge clears the crossing; a bridge without a layer is a finding with a fix", () => {
  const a = way(1, { highway: "primary", lanes: "2" }, [[-100, 0], [100, 0]]);
  const bridge = way(3, { highway: "residential", bridge: "yes" }, [[50, -80], [50, 80]]);
  const f = find([a, bridge]);
  assert.equal(f.some((x) => x.kind === "crossing"), false);
  const level = f.find((x) => x.kind === "level")!;
  assert.equal(level.way, 3);
  assert.deepEqual(level.fix?.set, { layer: "1" });
  bridge.tags.layer = "1";
  assert.equal(find([a, bridge]).some((x) => x.kind === "level"), false);
});

test("paths and roads under construction do not count as crossings", () => {
  const a = way(1, { highway: "primary", lanes: "2" }, [[-100, 0], [100, 0]]);
  const path = way(2, { highway: "footway" }, [[20, -50], [20, 50]]);
  const site = way(3, { highway: "construction" }, [[60, -50], [60, 50]]);
  assert.equal(find([a, path, site]).some((x) => x.kind === "crossing"), false);
});

test("a low deck over a road is a clearance finding, a high one is not", () => {
  const a = way(1, { highway: "primary", lanes: "2" }, [[-100, 0], [100, 0]]);
  const ramp = way(3, { highway: "primary_link", bridge: "yes", layer: "1", lanes: "1" }, [[50, -80], [50, 80]]);
  const at = (z: number) => (id: number) => (id === 3 ? { ...flatProfile(ramp), heights: [z, z], flat: false } : undefined);
  const low = find([a, ramp], at(2.5)).filter((x) => x.kind === "clearance");
  assert.equal(low.length, 1);
  assert.equal(low[0].way, 3);
  assert.equal(low[0].other, 1);
  assert.match(low[0].title, /1\.6 m/);
  assert.equal(find([a, ramp], at(6.5)).some((x) => x.kind === "clearance"), false);
});

test("tag errors, assumed lanes and steep runs, counted by kind", () => {
  const bad = way(1, { highway: "primary", lanes: "3", "lanes:forward": "1", "lanes:backward": "1" }, [[0, 0], [100, 0]]);
  const bare = way(2, { highway: "secondary" }, [[0, 200], [100, 200]]);
  const steep = way(3, { highway: "residential" }, [[0, 400], [100, 400]]);
  const f = find([bad, bare, steep], (id) => (id === 3 ? { ...flatProfile(steep), heights: [0, 15], kind: [0, 2] as never, flat: false } : undefined));
  const n = countFindings(f);
  assert.equal(n.tags, 1);
  assert.equal(n.lanes, 1);
  assert.equal(n.grade, 1);
  assert.equal(f[0].level, "error"); // errors first
  assert.equal(new Set(f.map((x) => x.id)).size, f.length);
});

test("the whole-area check finds the same tag problems, with the same ids, from tags and a point alone", () => {
  const ways = [
    way(1, { highway: "primary" }, [[0, 0], [100, 0]]),
    way(2, { highway: "secondary", bridge: "yes" }, [[0, 50], [100, 50]]),
    way(3, { highway: "residential", lanes: "2", "lanes:forward": "2", "lanes:backward": "2" }, [[0, 100], [100, 100]]),
    way(4, { highway: "residential" }, [[0, 150], [100, 150]]),
  ];
  const loaded = find(ways).filter((f) => SCAN_KINDS.includes(f.kind));
  const scanned = scanFindings(ways.map((w) => ({ id: w.id, tags: w.tags, at: w.coords[0] })));
  assert.deepEqual(scanned.map((f) => f.id).sort(), loaded.map((f) => f.id).sort());
  assert.equal(scanned[0].level, "error"); // most serious first
  // the edited tags win over the scanned ones
  const fixed = scanFindings(ways.map((w) => ({ id: w.id, tags: w.tags, at: w.coords[0] })), (id) => (id === 2 ? { highway: "secondary", bridge: "yes", layer: "1" } : undefined));
  assert.ok(!fixed.some((f) => f.id === "level:2:bridge"));
});

test("the GeoParquet scan asks only for what a tag check can flag, and reads its rows", () => {
  const sql = scanSql("https://x/roads.parquet");
  assert.match(sql, /osm_type = 'way'/);
  assert.match(sql, /LIKE '%lanes%'/);
  assert.match(sql, /LIMIT \d+/);
  assert.ok(!/geometry/.test(sql));
  const w = rowToScanned({ id: 5n, k: ["highway", "lanes"], v: ["primary", "2"], x: -73.9, y: 40.7 });
  assert.deepEqual(w, { id: 5, tags: { highway: "primary", lanes: "2" }, at: [-73.9, 40.7] });
  assert.equal(rowToScanned({ id: 1, k: [], v: [], x: null, y: 1 }), null);
});
