import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EditSession, Junctions, buildMesh, clipProfile, coordKey, crossingsOf, densify, gradeRuns, heightAt, isLanding, jsonPatch, junctionRing, junctionShape,
  lanesOf, pinKey, sectionsOf, solveElevation, type Arm, type ElevationWorld, type HeightPin, type RawWay,
} from "../src/core/index";

const LAT = 40.75;
const lon = (m: number) => -73.98 + m / (111_320 * Math.cos((LAT * Math.PI) / 180));
const lat = (m: number) => LAT + m / 110_540;
const way = (id: number, tags: Record<string, string>, pts: [number, number][]): RawWay => ({ id, tags, coords: pts.map(([x, y]) => [lon(x), lat(y)]) });

function world(ways: RawWay[], pins: HeightPin[] = []): ElevationWorld {
  const j = new Junctions();
  const byId = new Map(ways.map((w) => [w.id, w]));
  for (const w of ways) j.add(w);
  const pinMap = new Map(pins.map((p) => [pinKey(p), p]));
  return { way: (id) => byId.get(id), tagsOf: (id) => byId.get(id)?.tags, waysAt: (c) => j.waysAt(c), pinAt: (k) => pinMap.get(k) };
}
const at = (p: { s: number[]; heights: number[] }, s: number) => heightAt(p as never, s);
const maxGrade = (p: { s: number[]; heights: number[] }) => p.s.reduce((m, s, i) => (i ? Math.max(m, Math.abs((p.heights[i] - p.heights[i - 1]) / (s - p.s[i - 1]))) : 0), 0);

// a 400 m bridge along x; a street crosses its west end (a junction), its east end just continues as a road
const bridge = way(1, { highway: "primary", bridge: "yes", layer: "1" }, [[0, 0], [100, 0], [200, 0], [300, 0], [400, 0]]);
const westStreet = way(2, { highway: "residential" }, [[0, -80], [0, 0], [0, 80]]);
const approach = way(3, { highway: "primary" }, [[400, 0], [500, 0], [700, 0]]);
const farStreet = way(4, { highway: "residential" }, [[700, -50], [700, 0], [700, 50]]);

test("densify keeps the vertices and adds a sample at least every step", () => {
  const d = densify(bridge.coords, 6);
  assert.equal(d.at.length, 5);
  assert.deepEqual(d.coords[d.at[2]], bridge.coords[2]);
  assert.ok(Math.abs(d.s[d.s.length - 1] - 400) < 0.5);
  for (let i = 1; i < d.s.length; i++) assert.ok(d.s[i] - d.s[i - 1] <= 6.01);
});

test("a junction with a street lands a deck; a plain continuation does not", () => {
  const w = world([bridge, westStreet, approach, farStreet]);
  assert.equal(isLanding(bridge.coords[0], w), true);
  assert.equal(isLanding(bridge.coords[4], w), false);
  assert.equal(isLanding(approach.coords[2], w), true);
});

test("the deck lands at its junction, keeps its height at the abutment, and the approach ramps down from it", () => {
  const out = solveElevation([1], world([bridge, westStreet, approach, farStreet]));
  const b = out.get(1)!;
  const a = out.get(3)!;
  assert.equal(b.heights[0], 0);
  assert.ok(Math.abs(at(b, 60) - 3) < 0.25, `ramp at 5 %: ${at(b, 60)}`);
  assert.ok(Math.abs(at(b, 250) - 6.5) < 0.05);
  // one node, one height: the bridge's east end is the approach's start
  assert.equal(b.heights[b.heights.length - 1], a.heights[0]);
  assert.ok(a.heights[0] > 6, `the abutment stays up: ${a.heights[0]}`);
  assert.ok(Math.abs(at(a, 60) - 3.5) < 0.4, `the approach comes down at 5 %: ${at(a, 60)}`);
  assert.equal(at(a, 200), 0);
  assert.equal(a.flat, false);
  // nothing steeper than the grade, and the street it lands on is not part of it
  assert.ok(maxGrade(b) <= 0.053 && maxGrade(a) <= 0.053); // heights are kept to the centimetre
  assert.equal(out.has(2), false);
});

test("grade changes are rounded, not kinked", () => {
  const b = solveElevation([1], world([bridge, westStreet, approach, farStreet])).get(1)!;
  // where the ramp reaches the deck (130 m) the grade changes over several samples
  let worst = 0;
  for (let i = 1; i < b.s.length - 1; i++) {
    const g0 = (b.heights[i] - b.heights[i - 1]) / (b.s[i] - b.s[i - 1]);
    const g1 = (b.heights[i + 1] - b.heights[i]) / (b.s[i + 1] - b.s[i]);
    if (b.s[i] > 60) worst = Math.max(worst, Math.abs(g1 - g0));
  }
  assert.ok(worst < 0.02, `largest grade change between samples ${worst}`);
});

test("a lower deck climbs to the higher deck it joins", () => {
  const viaduct = way(10, { highway: "motorway", bridge: "yes", layer: "2" }, [[0, 0], [300, 0], [600, 0]]);
  const ramp = way(11, { highway: "motorway_link", bridge: "yes", layer: "1" }, [[300, 0], [300, -150], [300, -300]]);
  const out = solveElevation([11], world([viaduct, ramp]));
  assert.equal(out.get(11)!.heights[0], 13);
  assert.equal(out.get(10)!.heights.every((h) => h === 13), true);
  assert.ok(Math.abs(at(out.get(11)!, 300) - 6.5) < 0.05);
});

test("a pin is met exactly and what is connected follows at the grade", () => {
  const b0 = solveElevation([1], world([bridge, westStreet, approach, farStreet])).get(1)!;
  const i = b0.s.findIndex((s) => s >= 330);
  const pin: HeightPin = { way: 1, lon: b0.coords[i][0], lat: b0.coords[i][1], z: 12 };
  const out = solveElevation([1], world([bridge, westStreet, approach, farStreet], [pin]));
  const b = out.get(1)!;
  assert.equal(b.heights[i], 12);
  assert.equal(b.kind[i], 2);
  assert.equal(b.heights[0], 0);
  assert.ok(b.heights[b.heights.length - 1] > 6.5, "the abutment rises with the pin");
  assert.ok(maxGrade(b) <= 0.053);
});

test("a pin on a plain street makes a hump; a pin too close to a junction is steep, and says so", () => {
  const street = way(20, { highway: "residential" }, [[0, 0], [200, 0], [400, 0]]);
  const endA = way(21, { highway: "residential" }, [[0, -50], [0, 0], [0, 50]]);
  const endB = way(22, { highway: "residential" }, [[400, -50], [400, 0], [400, 50]]);
  const flat = solveElevation([20], world([street, endA, endB])).get(20)!;
  assert.equal(flat.flat, true);
  const mid = flat.at[1];
  const hump = solveElevation([20], world([street, endA, endB], [{ way: 20, lon: flat.coords[mid][0], lat: flat.coords[mid][1], z: 4 }])).get(20)!;
  assert.equal(hump.heights[mid], 4);
  assert.equal(hump.heights[0], 0);
  assert.ok(at(hump, 100) < 1e-6);
  assert.ok(maxGrade(hump) <= 0.053);
  // 10 m up, 24 m from the junction: straight down to it, far steeper than 5 %
  const near = flat.s.findIndex((s) => s >= 24);
  const steep = solveElevation([20], world([street, endA, endB], [{ way: 20, lon: flat.coords[near][0], lat: flat.coords[near][1], z: 10 }])).get(20)!;
  assert.equal(steep.heights[near], 10);
  assert.equal(steep.heights[0], 0);
  assert.ok(maxGrade(steep) > 0.3);
  assert.ok(gradeRuns(steep).some((r) => Math.abs(r.grade) > 0.08));
  // away from the junction it still falls at the grade
  assert.ok(Math.abs(at(steep, 24 + 100) - 5) < 0.6, `${at(steep, 124)}`);
});

test("crossings: what a road passes over, with both heights", () => {
  const under = way(30, { highway: "secondary" }, [[200.5, -60], [200.5, 60]]);
  const all = [bridge, westStreet, approach, farStreet, under];
  const out = solveElevation([1], world(all));
  const flatUnder = solveElevation([30], world(all)).get(30)!;
  const c = crossingsOf(out.get(1)!, [flatUnder, out.get(3)!]);
  assert.equal(c.length, 1);
  assert.equal(c[0].other, 30);
  assert.ok(Math.abs(c[0].s - 200.5) < 0.5);
  assert.ok(Math.abs(c[0].z - 6.5) < 0.05);
  assert.equal(c[0].otherZ, 0);
});

test("junction shape: a right-angle crossing cuts each arm back by the other road's half width", () => {
  const arm = (way: number, dx: number, dy: number, half: number): Arm => ({ way, s: 0, dir: 1, dx, dy, left: half, right: half, room: 100 });
  const shape = junctionShape([arm(1, 1, 0, 3), arm(2, 0, 1, 5), arm(1, -1, 0, 3), arm(2, 0, -1, 5)]);
  const byDir = (dx: number, dy: number) => shape.arms.find((a) => Math.abs(a.dx - dx) < 1e-9 && Math.abs(a.dy - dy) < 1e-9)!;
  assert.ok(Math.abs(byDir(1, 0).trim - 5) < 1e-9);
  assert.ok(Math.abs(byDir(0, 1).trim - 3) < 1e-9);
  assert.equal(shape.corners.filter(Boolean).length, 4);
  // an arm with little room is cut back by 45 % of it at most, and its corners are dropped
  const tight = junctionShape([arm(1, 1, 0, 3), { ...arm(2, 0, 1, 5), room: 4 }, arm(1, -1, 0, 3)]);
  assert.ok(Math.abs(tight.arms.find((a) => a.way === 2)!.trim - 1.8) < 1e-9);
  // a road passing straight through with a ramp peeling off at 10 degrees: no corners, no cuts between those two
  const merge = junctionShape([arm(1, 1, 0, 4), arm(1, -1, 0, 4), arm(3, Math.cos(0.17), Math.sin(0.17), 2)]);
  assert.equal(merge.corners.filter(Boolean).length, 0);
  const ring = junctionRing(shape, (a) => ({ left: [a.dx * a.trim - a.dy * a.left, a.dy * a.trim + a.dx * a.left, 0], right: [a.dx * a.trim + a.dy * a.right, a.dy * a.trim - a.dx * a.right, 0] }), ([x, y]) => [x, y, 0]);
  assert.equal(ring!.length, 12);
  // the surface is the 10 x 6 m box where the two roads overlap
  let area = 0;
  for (let i = 0; i < ring!.length; i++) {
    const p = ring![i];
    const q = ring![(i + 1) % ring!.length];
    area += p[0] * q[1] - q[0] * p[1];
  }
  assert.ok(Math.abs(Math.abs(area) / 2 - 60) < 1e-6, `area ${area / 2}`);
});

test("mesh sections: a way is drawn between its junction cuts, with kerb ends for the junction to meet", () => {
  assert.deepEqual(sectionsOf(100, [{ s: 0, before: 0, after: 5 }, { s: 60, before: 4, after: 6 }, { s: 100, before: 3, after: 0 }]), [[5, 56], [66, 97]]);
  const w = way(40, { highway: "residential" }, [[0, 0], [50, 0], [100, 0]]);
  const prof = { coords: w.coords, heights: [0, 0, 0], s: [0, 50, 100] };
  const cut = clipProfile(prof, 5, 56);
  assert.deepEqual(cut.s, [5, 50, 56]);
  const m = buildMesh(w, lanesOf(w.tags)!, prof, { cuts: [{ s: 0, before: 0, after: 5 }, { s: 60, before: 4, after: 6 }] })!;
  assert.equal(m.polys.length, 4);
  assert.deepEqual(m.ends.map((e) => [Math.round(e.s), e.dir]), [[5, 1], [56, -1], [66, 1], [100, -1]]);
  // an arrow per lane and section, pointing along its lane
  assert.ok(m.arrows.length >= 4);
  // an approach (no structure) stands on walls, not on a slab
  const ramp = buildMesh(w, lanesOf(w.tags)!, { ...prof, heights: [0, 2.5, 5] }, { structure: false })!;
  assert.ok(ramp.walls.length > 0 && ramp.decks.length === 0 && ramp.piers.length === 0);
});

test("pins are undo steps: a drag is one, undo takes it away, the patch carries them", () => {
  const s = new EditSession();
  s.addWays([bridge]);
  const changed: number[][] = [];
  s.onChange((ids) => changed.push(ids));
  const key = coordKey(bridge.coords[2]);
  const pin = (z: number): HeightPin => ({ way: 1, lon: bridge.coords[2][0], lat: bridge.coords[2][1], z });
  s.applyPins("Pin height", [{ key, pin: pin(7) }], "drag-1");
  s.applyPins("Pin height", [{ key, pin: pin(8) }], "drag-1");
  s.applyPins("Pin height", [{ key, pin: pin(9) }], "drag-1");
  s.seal();
  assert.equal(s.history().length, 1);
  assert.equal(s.pinAt(key)!.z, 9);
  s.applyPins("Move height pin", [{ key, pin: pin(11) }]);
  assert.deepEqual(s.history().map((h) => h.label), ["Pin height", "Move height pin"]);
  s.undo();
  assert.equal(s.pinAt(key)!.z, 9);
  s.jumpTo(0);
  assert.equal(s.pinAt(key), undefined);
  assert.deepEqual(s.history().map((h) => h.done), [false, false]);
  s.jumpTo(2);
  assert.equal(s.pinAt(key)!.z, 11);
  assert.ok(changed.every((ids) => ids.length === 1 && ids[0] === 1));
  const patch = jsonPatch(s.changes(), "test", new Date(0), s.pinList());
  assert.equal(patch.version, 2);
  assert.deepEqual(patch.heights, [{ way: 1, lon: bridge.coords[2][0], lat: bridge.coords[2][1], z: 11 }]);
  assert.equal(jsonPatch([], "test", new Date(0)).version, 1);
  // a draft keeps them, and a fresh session takes them back
  const draft = s.draft("test");
  const t = new EditSession();
  t.addWays([bridge]);
  assert.deepEqual(t.restorePins(draft.pins!), [1]);
  assert.equal(t.pinAt(key)!.z, 11);
});
