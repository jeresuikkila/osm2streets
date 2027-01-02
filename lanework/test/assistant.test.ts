// The assistant end to end without a model: the scripted stand-in drives the real tool loop and the real tools on an
// engine loaded from a small source.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataSource, RawWay } from "../src/index";
import { TOOL_DEFS, fakeStep, type Message, type StepTransport } from "../src/llm/index";
import { runTurn } from "../src/llm/agent";
import { contextBlock, runTool, type ToolEnv } from "../src/llm/tools";
import { EditorEngine } from "../src/ui/engine";

const LON = -73.98, LAT = 40.75;
const lon = (m: number) => LON + m / (111_320 * Math.cos((LAT * Math.PI) / 180));
const lat = (m: number) => LAT + m / 110_540;
const way = (id: number, tags: Record<string, string>, pts: [number, number][]): RawWay => ({ id, tags, coords: pts.map(([x, y]) => [lon(x), lat(y)]) });

const WAYS = [
  way(1, { highway: "primary", lanes: "2", name: "Main Street" }, [[-100, 0], [0, 0], [100, 0]]),
  way(2, { highway: "residential", name: "Side Street" }, [[0, -80], [0, 0], [0, 80]]),
  way(3, { highway: "residential", name: "Cross Street" }, [[50, -80], [50, 80]]), // crosses way 1, no node
  way(4, { highway: "secondary", bridge: "yes", lanes: "2", name: "Old Bridge" }, [[-60, 40], [-60, 120]]), // no layer
];

async function loaded(): Promise<{ engine: EditorEngine; env: ToolEnv; shown: number[][] }> {
  const source: DataSource = { id: "test", attribution: "", tileZoom: 14, loadTile: async () => ({ ways: WAYS }) };
  const engine = new EditorEngine(source, 1, null);
  engine.setView([lon(-150), lat(-150), lon(150), lat(150)], 16);
  for (let i = 0; i < 50 && !engine.stats().ways; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.stats().ways, 4);
  const shown: number[][] = [];
  const env: ToolEnv = { engine, driveSide: 1, bounds: () => [lon(-150), lat(-150), lon(150), lat(150)], findings: () => engine.findings(), show: (ids) => shown.push(ids) };
  return { engine, env, shown };
}

const fake: StepTransport = { step: async (req) => fakeStep(req) };

test("the engine finds the crossing and the bridge without a layer", async () => {
  const { engine } = await loaded();
  const f = engine.findings();
  assert.deepEqual(f.filter((x) => x.kind === "crossing").map((x) => [x.way, x.other]), [[1, 3]]);
  assert.equal(f.find((x) => x.kind === "level")?.way, 4);
});

test("tool definitions are well formed and every one runs", async () => {
  const { env } = await loaded();
  assert.equal(new Set(TOOL_DEFS.map((t) => t.name)).size, TOOL_DEFS.length);
  for (const t of TOOL_DEFS) {
    assert.equal(t.input_schema.additionalProperties, false);
    const out = await runTool(env, t.name, {});
    assert.ok(out.content[0].text.length > 0, t.name);
    assert.doesNotMatch(out.content[0].text, /Unknown tool/);
  }
  assert.match((await runTool(env, "get_road", { way: 1 })).content[0].text, /Main Street[\s\S]*meets: 2[\s\S]*crosses without meeting: 3/);
  assert.match(contextBlock(env, [1], "test data"), /problems in view: 2[\s\S]*crossing:1:3/);
});

test("edits are steps of the session; tags the assistant must not touch are refused", async () => {
  const { engine, env } = await loaded();
  const no = await runTool(env, "edit_tags", { ways: [3], set: { highway: "footway" }, label: "x" });
  assert.equal(no.isError, true);
  assert.equal(engine.session.history().length, 0);
  const yes = await runTool(env, "edit_tags", { ways: [3], set: { bridge: "yes", layer: "1" }, label: "Bridge over Main Street" });
  assert.equal(yes.isError, undefined);
  assert.equal(engine.session.tagsOf(3)!.layer, "1");
  assert.equal(engine.session.history()[0].label, "Assistant: Bridge over Main Street");
  assert.equal(engine.findings().some((f) => f.kind === "crossing"), false);
  // a pin where it crosses Main Street
  const pin = await runTool(env, "set_height", { way: 3, at_crossing_with: 1, z: 7 });
  assert.match(pin.content[0].text, /Pinned way 3 at 7 m/);
  assert.equal(engine.session.pinList().length, 1);
  assert.equal((await runTool(env, "edit_tags", { ways: [999], set: { layer: "1" }, label: "x" })).isError, true);
});

test("a turn: the scripted model lists the problems, applies the safe fixes and shows them", async () => {
  const { engine, env, shown } = await loaded();
  const events: string[] = [];
  const out = await runTurn({ transport: fake, env, history: [], text: "Fix the problems in view", context: contextBlock(env, [], "test"), mode: "fast", session: "test-session", emit: (e) => e.type === "tool" && e.state !== "start" && events.push(`${e.name}:${e.state}`) });
  assert.equal(out.stop, "done");
  assert.deepEqual(events, ["list_issues:done", "apply_fix:done", "show:done"]);
  assert.equal(engine.session.tagsOf(4)!.layer, "1");
  assert.deepEqual(shown, [[4]]);
  assert.equal(engine.session.history().length, 1);
  // the conversation is valid to send again: user, assistant, tool results, ..., assistant
  const roles = out.messages.map((m: Message) => m.role).join(" ");
  assert.equal(roles, "user assistant user assistant user assistant");
  // undo the turn
  engine.session.jumpTo(0);
  assert.equal(engine.session.tagsOf(4)!.layer, undefined);
});

test("a stopped turn leaves a conversation that can go on", async () => {
  const { env } = await loaded();
  const ctl = new AbortController();
  const slow: StepTransport = { step: async (req) => { const r = fakeStep(req); ctl.abort(); return r; } };
  const out = await runTurn({ transport: slow, env, history: [], text: "fix it", context: "", mode: "fast", session: "test-session", emit: () => {}, signal: ctl.signal });
  assert.equal(out.stop, "aborted");
  assert.equal(out.messages.at(-1)!.role, "user");
});
