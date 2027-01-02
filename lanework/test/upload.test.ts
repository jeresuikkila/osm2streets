import assert from "node:assert/strict";
import { test } from "node:test";
import { EditSession, changesetTags, changesetXml, defaultComment, parseDiffResult, uploadChanges, type RawWay } from "../src/core/index";
import { rowToNode, rowToWay } from "../src/data/geoparquet";
import { wkbPoint } from "../src/data/wkb";
import { COLOR_MODES, colorMode, speedKmh } from "../src/render/color-by";

const way = (id: number, tags: Record<string, string>): RawWay => ({ id, tags, coords: [[0, 0], [0.001, 0]] });

function session() {
  const s = new EditSession();
  s.addWays([way(1, { highway: "primary", name: "Park Avenue", lanes: "2" }), way(2, { highway: "residential" })]);
  return s;
}

test("changeset tags: hashtags, source, limits", () => {
  const t = changesetTags({ comment: " Lanes on Park Avenue ", hashtags: "#lanework, maproulette", source: "survey", createdBy: "Lanework 0.1" });
  assert.deepEqual(t, { created_by: "Lanework 0.1", comment: "Lanes on Park Avenue", hashtags: "#lanework;#maproulette", source: "survey" });
  assert.equal(changesetTags({ comment: "x".repeat(300), createdBy: "L" }).comment.length, 255);
  assert.match(changesetXml({ comment: 'a "b" <c>' }), /<tag k="comment" v="a &quot;b&quot; &lt;c&gt;"\/>/);
});

test("default comment says what changed and where", () => {
  const s = session();
  s.apply("lanes", [1], () => ({ lanes: "3", "turn:lanes": "left||" }));
  s.apply("bridge", [2], () => ({ bridge: "yes", layer: "1" }));
  assert.equal(defaultComment(s.changes()), "Lanes and road levels on 2 roads (Park Avenue…)");
});

test("diffResult parsing", () => {
  const xml = `<diffResult version="0.6"><way old_id="1" new_id="1" new_version="8"/><way old_id="2" new_id="2" new_version="3"/></diffResult>`;
  assert.deepEqual(parseDiffResult(xml), [{ id: 1, version: 8 }, { id: 2, version: 3 }]);
});

test("upload: reads current versions, opens, uploads into the changeset, closes; conflicts left out", async () => {
  const s = session();
  s.apply("lanes", [1], () => ({ lanes: "3" }));
  s.apply("oneway", [2], () => ({ oneway: "yes" }));
  const calls: { method: string; url: string; body?: string; auth?: string }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body as string | undefined, auth: (init?.headers as Record<string, string>)?.Authorization });
    if (url.includes("/ways.json"))
      return new Response(JSON.stringify({ elements: [
        { type: "way", id: 1, version: 7, nodes: [10, 11], tags: { highway: "primary", name: "Park Avenue", lanes: "2" } },
        // way 2 got a oneway tag in OSM since the extract: a conflict on the key we change
        { type: "way", id: 2, version: 4, nodes: [11, 12], tags: { highway: "residential", oneway: "-1" } },
      ] }));
    if (url.endsWith("/changeset/create")) return new Response("4242");
    if (url.endsWith("/changeset/4242/upload")) return new Response(`<diffResult><way old_id="1" new_id="1" new_version="8"/></diffResult>`);
    if (url.endsWith("/changeset/4242/close")) return new Response("");
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const r = await uploadChanges({ api: "https://dev", token: "tok", changes: s.changes(), meta: { comment: "Lanes", createdBy: "Lanework test" }, fetcher });
  assert.equal(r.changeset, 4242);
  assert.deepEqual(r.uploaded, [{ id: 1, version: 8 }]);
  assert.deepEqual(r.conflicts.map((c) => [c.id, c.key]), [[2, "oneway"]]);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.replace("https://dev/api/0.6", "")}`), [
    "GET /ways.json?ways=1,2", "PUT /changeset/create", "POST /changeset/4242/upload", "PUT /changeset/4242/close",
  ]);
  assert.ok(calls.every((c) => c.auth === "Bearer tok"));
  const osc = calls[2].body!;
  assert.match(osc, /<way id="1" version="7" changeset="4242">/);
  assert.match(osc, /<tag k="lanes" v="3"\/>/);
  assert.doesNotMatch(osc, /id="2"/);

  // after the upload the way's tags are its loaded tags: it leaves the change set, undo no longer reaches it
  s.commit([1]);
  assert.deepEqual(s.changes().map((c) => c.id), [2]);
  assert.equal(s.way(1)!.tags.lanes, "3");
  s.undo();
  assert.equal(s.tagsOf(1)!.lanes, "3");
});

test("upload: the changeset is closed when the upload fails", async () => {
  const s = session();
  s.apply("lanes", [1], () => ({ lanes: "3" }));
  const seen: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    seen.push(`${init?.method ?? "GET"} ${url.split("/api/0.6")[1]}`);
    if (url.includes("/ways.json")) return new Response(JSON.stringify({ elements: [{ type: "way", id: 1, version: 7, nodes: [1, 2], tags: { highway: "primary", name: "Park Avenue", lanes: "2" } }] }));
    if (url.endsWith("/create")) return new Response("9");
    if (url.endsWith("/upload")) return new Response("Version mismatch", { status: 409 });
    return new Response("");
  }) as typeof fetch;
  await assert.rejects(uploadChanges({ api: "https://dev", token: "t", changes: s.changes(), meta: { comment: "x", createdBy: "t" }, fetcher }), /409/);
  assert.equal(seen[seen.length - 1], "PUT /changeset/9/close");
});

test("nodes from the extract: WKB points, rows", () => {
  const buf = new ArrayBuffer(21);
  const v = new DataView(buf);
  v.setUint8(0, 1);
  v.setUint32(1, 1, true);
  v.setFloat64(5, -73.98, true);
  v.setFloat64(13, 40.75, true);
  assert.deepEqual(wkbPoint(new Uint8Array(buf)), [-73.98, 40.75]);
  const node = rowToNode({ t: "node", id: 5n, k: ["highway"], v: ["traffic_signals"], geometry: new Uint8Array(buf) });
  assert.deepEqual(node, { id: 5, tags: { highway: "traffic_signals" }, coord: [-73.98, 40.75] });
  assert.equal(rowToWay({ t: "node", id: 5n, k: [], v: [], geometry: new Uint8Array(buf) }), null);
});

test("colour by: every mode has a legend; values map to it", () => {
  for (const m of COLOR_MODES) assert.ok(m.legend.length > 0, m.id);
  assert.equal(speedKmh("30 mph")!.toFixed(0), "48");
  assert.equal(speedKmh("50"), 50);
  assert.equal(speedKmh("signals"), null);
  const legendHas = (id: Parameters<typeof colorMode>[0], tags: Record<string, string>) => {
    const m = colorMode(id);
    const c = m.colorOf(tags);
    return m.legend.find((i) => i.color === c)?.label;
  };
  assert.equal(legendHas("highway", { highway: "primary_link" }), "Primary");
  assert.equal(legendHas("lanecount", { highway: "primary", lanes: "4" }), "4");
  assert.equal(legendHas("lanecount", { highway: "primary" }), "not tagged");
  assert.equal(legendHas("maxspeed", { highway: "primary", maxspeed: "25 mph" }), "40 km/h (25 mph)");
  assert.equal(legendHas("layer", { highway: "primary", bridge: "yes" }), "Layer 1");
  assert.equal(legendHas("layer", { highway: "primary", tunnel: "yes" }), "Below the street (tunnel, layer < 0)");
  assert.equal(legendHas("tagging", { highway: "primary", lanes: "2", "turn:lanes": "left|" }), "lanes + turn or width tagged");
  assert.equal(colorMode("lanes").colorOf({ highway: "primary" }), null);
});
