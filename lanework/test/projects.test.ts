// Projects: the draft a server accepts, street search, and the engine's draft store (scratch -> project -> another).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataSource, Draft, RawWay } from "../src/index";
import { cleanName, describeCounts, draftPatch, findStreets, parseDraft, parseView, sameDraft, sentRecord } from "../src/core/index";
import { EditorEngine, type DraftStore } from "../src/ui/engine";

const LON = -73.98, LAT = 40.75;
const lon = (m: number) => LON + m / (111_320 * Math.cos((LAT * Math.PI) / 180));
const lat = (m: number) => LAT + m / 110_540;
const way = (id: number, tags: Record<string, string>, pts: [number, number][]): RawWay => ({ id, tags, coords: pts.map(([x, y]) => [lon(x), lat(y)]) });

const WAYS = [
  way(1, { highway: "primary", lanes: "2", name: "Main Street" }, [[-100, 0], [0, 0]]),
  way(2, { highway: "primary", lanes: "3", name: "Main Street" }, [[0, 0], [100, 0]]),
  way(3, { highway: "residential", name: "Side Street" }, [[0, -80], [0, 0], [0, 80]]),
  way(4, { highway: "secondary", name: "Old Main Road", ref: "NY 9A" }, [[50, -80], [50, 80]]),
];

test("parseDraft keeps what a draft is and refuses the rest", () => {
  const ok = parseDraft({ version: 2, source: "s", ways: [{ id: 5, base: { a: "1" }, tags: { a: "2" }, extra: 1 }], pins: [{ way: 5, lon: 1, lat: 2, z: 6.5 }], evil: true });
  assert.deepEqual(ok, { version: 2, source: "s", ways: [{ id: 5, base: { a: "1" }, tags: { a: "2" } }], pins: [{ way: 5, lon: 1, lat: 2, z: 6.5 }] });
  assert.equal(typeof parseDraft({ version: 3, source: "s", ways: [] }), "string");
  assert.equal(typeof parseDraft({ version: 2, source: "s", ways: [{ id: -1, base: {}, tags: {} }] }), "string");
  assert.equal(typeof parseDraft({ version: 2, source: "s", ways: [{ id: 1, base: {}, tags: { a: 3 } }] }), "string");
  assert.equal(typeof parseDraft({ version: 2, source: "s", ways: [], pins: [{ way: 1, lon: 500, lat: 0, z: 0 }] }), "string");
  assert.equal(parseView(null), null);
  assert.deepEqual(parseView({ longitude: 1, latitude: 2, zoom: 16, pitch: 99, bearing: -90 }), { longitude: 1, latitude: 2, zoom: 16, pitch: 85, bearing: 270 });
  assert.equal(cleanName("  Midtown   bus lanes "), "Midtown bus lanes");
  assert.equal(cleanName("   "), null);
  assert.equal(describeCounts(1, 2), "1 road · 2 pins");
  assert.equal(describeCounts(0, 0), "No changes yet");
});

test("sameDraft ignores the order of ways and pins", () => {
  const a: Draft = { version: 2, source: "s", ways: [{ id: 1, base: {}, tags: { x: "1" } }, { id: 2, base: {}, tags: {} }], pins: [] };
  const b: Draft = { version: 2, source: "s", ways: [{ id: 2, base: {}, tags: {} }, { id: 1, base: {}, tags: { x: "1" } }] };
  assert.ok(sameDraft(a, b));
  assert.ok(!sameDraft(a, { ...b, ways: [{ id: 1, base: {}, tags: { x: "2" } }] }));
});

test("findStreets answers with streets, not their pieces", () => {
  const ways = WAYS.map((w) => [w.id, w.tags] as [number, Record<string, string>]);
  const main = findStreets("main", ways);
  assert.deepEqual(main.map((h) => [h.label, h.ways]), [["Main Street", [1, 2]], ["Old Main Road", [4]]]);
  assert.deepEqual(findStreets("ny 9a", ways).map((h) => h.label), ["Old Main Road"]);
  const byId = findStreets("w3", ways);
  assert.equal(byId[0].exact, true);
  assert.deepEqual(byId[0].ways, [3]);
  assert.deepEqual(findStreets("x", ways), []);
});

function memoryStore(initial: Draft | null): DraftStore & { last: Draft | null | undefined; writes: number } {
  const s = {
    last: undefined as Draft | null | undefined,
    writes: 0,
    read: () => initial,
    write(d: Draft | null) {
      s.last = d;
      s.writes++;
    },
  };
  return s;
}

async function loaded(store: DraftStore | null) {
  const source: DataSource = { id: "test", attribution: "", tileZoom: 14, loadTile: async () => ({ ways: WAYS }) };
  const engine = new EditorEngine(source, 1, store);
  engine.setView([lon(-150), lat(-150), lon(150), lat(150)], 16);
  for (let i = 0; i < 50 && !engine.stats().ways; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.stats().ways, 4);
  return engine;
}

test("a project's draft is restored when its roads load, and edits are written to its store", async () => {
  const draft: Draft = { version: 2, source: "test", ways: [{ id: 3, base: { highway: "residential", name: "Side Street" }, tags: { highway: "residential", name: "Side Street", oneway: "yes" } }], pins: [] };
  const store = memoryStore(draft);
  const engine = await loaded(store);
  assert.equal(engine.session.tagsOf(3)?.oneway, "yes");
  engine.apply("lanes", [1], () => ({ lanes: "4" }));
  assert.deepEqual(store.last?.ways.map((w) => w.id).sort(), [1, 3]);
});

test("setDraftStore keeps the work on screen, or swaps it for another project's", async () => {
  const scratch = memoryStore(null);
  const engine = await loaded(scratch);
  engine.apply("lanes", [1], () => ({ lanes: "4" }));
  assert.equal(engine.session.canUndo(), true);
  // saved as a project: the edits move there
  const project = memoryStore(null);
  engine.setDraftStore(project, true);
  assert.deepEqual(project.last?.ways.map((w) => w.id), [1]);
  // another project opened: its edits replace the ones on screen, with no undo back into the old project
  const other: Draft = { version: 2, source: "test", ways: [{ id: 2, base: WAYS[1].tags, tags: { ...WAYS[1].tags, lanes: "1" } }], pins: [] };
  const second = memoryStore(other);
  engine.setDraftStore(second, false);
  assert.equal(engine.session.tagsOf(1)?.lanes, "2");
  assert.equal(engine.session.tagsOf(2)?.lanes, "1");
  assert.equal(engine.session.canUndo(), false);
  assert.deepEqual(engine.currentDraft().ways.map((w) => w.id), [2]);
});

test("an upload is remembered with the draft and stays in its patch, under the edits made since", () => {
  const d: Draft = {
    version: 2, source: "s",
    ways: [
      { id: 1, base: { highway: "primary", lanes: "2" }, tags: { highway: "primary", lanes: "3" } },
      { id: 2, base: { highway: "residential", oneway: "yes" }, tags: { highway: "residential" } },
    ],
  };
  const rec = sentRecord(d, [1, 2], 77, new Date("2026-12-02T10:00:00Z"));
  assert.deepEqual(rec, { changeset: 77, at: "2026-12-02T10:00:00.000Z", ways: [{ id: 1, set: { lanes: "3" }, remove: [] }, { id: 2, set: {}, remove: ["oneway"] }] });
  // after the upload way 1 is edited again on its new tags: the later edit wins, the removal of oneway stays
  const after: Draft = { version: 2, source: "s", ways: [{ id: 1, base: { highway: "primary", lanes: "3" }, tags: { highway: "primary", lanes: "4", "lanes:bus": "1" } }], sent: [rec] };
  const p = draftPatch(after, new Date("2026-12-02T11:00:00Z"));
  assert.deepEqual(p.ways, [{ id: 1, set: { lanes: "4", "lanes:bus": "1" }, remove: [] }, { id: 2, set: {}, remove: ["oneway"] }]);
  // it survives the server's check, and a bad record is refused
  const parsed = parseDraft(JSON.parse(JSON.stringify(after)));
  assert.ok(typeof parsed !== "string");
  assert.deepEqual(parsed.sent, [rec]);
  assert.equal(typeof parseDraft({ ...after, sent: [{ changeset: -1, at: "x", ways: [] }] }), "string");
  assert.equal(typeof parseDraft({ ...after, sent: [{ ...rec, ways: [{ id: 1, set: {}, remove: [3] }] }] }), "string");
  assert.ok(!sameDraft(after, { ...after, sent: [] }));
});

test("after an upload the engine keeps what was sent in the draft, also when the rest is discarded", async () => {
  const store = memoryStore(null);
  const engine = await loaded(store);
  engine.apply("lanes", [1, 3], () => ({ lanes: "4" }));
  engine.commitUploaded([1], 501);
  assert.deepEqual(store.last?.ways.map((w) => w.id), [3]);
  assert.deepEqual(store.last?.sent?.map((c) => [c.changeset, c.ways.map((w) => w.id)]), [[501, [1]]]);
  assert.deepEqual(draftPatch(store.last!).ways.map((w) => w.id).sort(), [1, 3]);
  engine.discardDraft();
  assert.deepEqual(store.last?.ways, []);
  assert.equal(store.last?.sent?.[0].changeset, 501);
});
