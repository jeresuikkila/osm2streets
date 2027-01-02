// The assistant's tools, run in the page on the editor's engine: reads are plain text the model can scan, edits are
// ordinary steps of the edit session (undo, the change set and the draft need nothing special).
import { coordKey, levelOf, metres } from "../core/heights";
import { type Finding } from "../core/issues";
import { lanesOf, onewayOf } from "../core/lanes";
import type { DriveSide, Tags } from "../core/types";
import { validate } from "../core/validate";
import type { EditorEngine } from "../ui/engine";
import type { TextBlock } from "./protocol";

export interface ToolEnv {
  engine: EditorEngine;
  driveSide: DriveSide;
  /** the view as [w, s, e, n], or null before the map is there */
  bounds(): [number, number, number, number] | null;
  /** the problems the editor shows (those the user marked "not a problem" left out) */
  findings(): Finding[];
  /** select these ways and bring them into view */
  show(ways: number[]): void;
}

export interface ToolOutput {
  content: TextBlock[];
  isError?: boolean;
}

const text = (t: string): ToolOutput => ({ content: [{ type: "text", text: t }] });
const fail = (t: string): ToolOutput => ({ content: [{ type: "text", text: t }], isError: true });

/** Tags the assistant may change: how a road is laid out and which level it is on. Never what or where the road is. */
const EDITABLE = /^(lanes|turn|oneway|layer|bridge|tunnel|covered|width|maxspeed|surface|lit|bus|psv|busway|cycleway|sidewalk|shoulder|parking|placement|change|embankment|cutting|junction|access|vehicle|motor_vehicle|bicycle|foot|hov|taxi|destination|overtaking|smoothness|incline)(:|$)/;

const inBox = (c: [number, number], b: [number, number, number, number] | null) => !b || (c[0] >= b[0] && c[0] <= b[2] && c[1] >= b[1] && c[1] <= b[3]);
const nameOf = (t: Tags) => t.name ?? t.ref ?? "";
const lengthOf = (coords: [number, number][]) => coords.reduce((s, c, i) => (i ? s + metres(coords[i - 1], c) : 0), 0);
const where = (c: [number, number]) => `${c[0].toFixed(5)},${c[1].toFixed(5)}`;

export function issueLine(f: Finding): string {
  return `${f.id} | ${f.level} | ${f.kind} | ${f.way} | ${f.other ?? "-"} | ${where(f.at)} | ${f.title}. ${f.detail}${f.fix ? ` [fix: ${f.fix.label}]` : ""}`;
}

function roadLine(env: ToolEnv, id: number): string {
  const w = env.engine.session.way(id)!;
  const t = env.engine.session.tagsOf(id)!;
  const ow = onewayOf(t);
  return `${id} | ${nameOf(t) || "(no name)"} | ${t.highway} | ${t.lanes ?? "lanes not tagged"} | ${ow === 0 ? "two-way" : ow === 1 ? "oneway" : "oneway reversed"} | level ${levelOf(t)}${t.bridge && t.bridge !== "no" ? " bridge" : ""}${t.tunnel && t.tunnel !== "no" ? " tunnel" : ""} | ${lengthOf(w.coords).toFixed(0)} m`;
}

function describeRoad(env: ToolEnv, id: number): string {
  const e = env.engine;
  const w = e.session.way(id);
  const t = e.session.tagsOf(id);
  if (!w || !t) return `Way ${id} is not loaded.`;
  const lines: string[] = [`way ${id}: ${nameOf(t) || "(no name)"}, ${lengthOf(w.coords).toFixed(0)} m, from ${where(w.coords[0])} to ${where(w.coords[w.coords.length - 1])}`];
  lines.push(`tags: ${Object.entries(t).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  const lanes = lanesOf(t, env.driveSide);
  if (lanes) lines.push(`lanes drawn, left to right along the way: ${lanes.map((l) => `${l.use}${l.dir === "backward" ? "←" : l.dir === "forward" ? "→" : ""}${l.turn ? `(${l.turn})` : ""}${l.source === "default" ? "*" : ""}`).join(" ")}   (* = assumed, not tagged)`);
  const p = e.profile(id);
  if (p) {
    const top = Math.max(...p.heights);
    if (top > 0) {
      let steep = 0;
      for (let i = 1; i < p.s.length; i++) steep = Math.max(steep, Math.abs((p.heights[i] - p.heights[i - 1]) / (p.s[i] - p.s[i - 1] || 1)));
      lines.push(`height: starts at ${p.heights[0].toFixed(1)} m, top ${top.toFixed(1)} m, ends at ${p.heights[p.heights.length - 1].toFixed(1)} m, steepest ${(steep * 100).toFixed(1)} %`);
    } else lines.push("height: on the street (0 m)");
    const pins = e.pinsOn(id);
    if (pins.length) lines.push(`height pins: ${pins.map((q) => `${q.pin.z} m at ${p.s[q.index].toFixed(0)} m`).join(", ")}`);
  }
  const meets = e.neighbours(id).slice(0, 14);
  if (meets.length) lines.push(`meets: ${meets.map((n) => { const nt = e.session.tagsOf(n); return `${n} (${nt ? nameOf(nt) || nt.highway : "?"}${nt && levelOf(nt) ? `, level ${levelOf(nt)}` : ""})`; }).join(", ")}`);
  const cross = e.crossings(id).slice(0, 14);
  if (cross.length)
    lines.push(`crosses without meeting: ${cross.map((c) => { const ot = e.session.tagsOf(c.other); return `${c.other} (${ot ? nameOf(ot) || ot.highway : "?"}) at ${c.s.toFixed(0)} m: this road at ${c.z.toFixed(1)} m, the other at ${c.otherZ.toFixed(1)} m`; }).join("; ")}`);
  const own = env.findings().filter((f) => f.way === id || f.other === id);
  const tagIssues = validate(t);
  if (own.length) lines.push(`problems:\n${own.map((f) => `  ${issueLine(f)}`).join("\n")}`);
  else if (!tagIssues.length) lines.push("problems: none");
  return lines.join("\n");
}

export function describeCall(name: string, input: Record<string, unknown>): string {
  const n = (v: unknown) => (Array.isArray(v) ? (v.length === 1 ? `way ${v[0]}` : `${v.length} roads`) : `way ${v}`);
  switch (name) {
    case "list_issues": return `Reading the problems${input.kind ? ` (${input.kind})` : ""}`;
    case "find_roads": return `Looking for ${input.name ? `"${input.name}"` : input.highway ? `${input.highway} roads` : "roads"}`;
    case "get_road": return `Looking at way ${input.way}`;
    case "edit_tags": return typeof input.label === "string" && input.label ? input.label : `Editing ${n(input.ways)}`;
    case "apply_fix": return `Applying ${Array.isArray(input.ids) ? input.ids.length : 0} safe fix${Array.isArray(input.ids) && input.ids.length === 1 ? "" : "es"}`;
    case "set_height": return `Pinning way ${input.way} at ${input.z} m`;
    case "remove_heights": return `Removing the height pins of way ${input.way}`;
    case "show": return `Showing ${n(input.ways)}`;
    default: return name;
  }
}

const ints = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((x) => Number.isSafeInteger(x)) : []);

export async function runTool(env: ToolEnv, name: string, input: Record<string, unknown>): Promise<ToolOutput> {
  const e = env.engine;
  const box = input.area === "loaded" ? null : env.bounds();
  switch (name) {
    case "list_issues": {
      const limit = Math.max(1, Math.min(120, Number(input.limit) || 40));
      const all = env.findings().filter((f) => inBox(f.at, box) && (!input.kind || f.kind === input.kind));
      if (!all.length) return text(`No problems${input.kind ? ` of kind ${input.kind}` : ""} ${box ? "in view" : "in the loaded roads"}.`);
      return text(`${all.length} problem${all.length === 1 ? "" : "s"} ${box ? "in view" : "in the loaded roads"}${all.length > limit ? `, the first ${limit}` : ""}:\nid | level | kind | way | other way | where | what\n${all.slice(0, limit).map(issueLine).join("\n")}`);
    }
    case "find_roads": {
      const limit = Math.max(1, Math.min(80, Number(input.limit) || 30));
      const q = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
      const hw = typeof input.highway === "string" ? input.highway : "";
      const out: number[] = [];
      for (const m of e.meshesIn(box ?? undefined)) {
        const t = e.session.tagsOf(m.way);
        if (!t) continue;
        if (q && !(t.name ?? "").toLowerCase().includes(q) && (t.ref ?? "").toLowerCase() !== q) continue;
        if (hw && t.highway !== hw) continue;
        out.push(m.way);
      }
      if (!out.length) return text("No roads match.");
      return text(`${out.length} road${out.length === 1 ? "" : "s"}${out.length > limit ? `, the first ${limit}` : ""}:\nway | name | highway | lanes | direction | level | length\n${out.slice(0, limit).map((id) => roadLine(env, id)).join("\n")}`);
    }
    case "get_road":
      return text(describeRoad(env, Number(input.way)));
    case "edit_tags": {
      const ids = ints(input.ways);
      const missing = ids.filter((id) => !e.session.tagsOf(id));
      if (!ids.length || missing.length) return fail(missing.length ? `Not loaded: ${missing.join(", ")}. Use find_roads or list_issues for way ids.` : "ways is required.");
      const set = (input.set && typeof input.set === "object" ? input.set : {}) as Record<string, unknown>;
      const remove = Array.isArray(input.remove) ? input.remove.map(String) : [];
      const keys = [...Object.keys(set), ...remove];
      if (!keys.length) return fail("Nothing to change: give set or remove.");
      const refused = keys.filter((k) => !EDITABLE.test(k));
      if (refused.length) return fail(`The assistant does not change ${refused.join(", ")}: only lane, direction, level and surface tags. Nothing was changed.`);
      const changes: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(set)) {
        if (typeof v !== "string" || !v.trim() || v.length > 255) return fail(`set.${k} must be a short text value.`);
        changes[k] = v.trim();
      }
      for (const k of remove) changes[k] = null;
      const label = `Assistant: ${typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 80) : `edit ${ids.length} road${ids.length === 1 ? "" : "s"}`}`;
      const did = e.apply(label, ids, () => changes);
      if (!did) return text("Nothing changed: the ways already have these tags.");
      const after = ids.slice(0, 12).map((id) => {
        const t = e.session.tagsOf(id)!;
        const bad = validate(t);
        return `way ${id}: ${Object.keys(changes).map((k) => `${k}=${t[k] ?? "(removed)"}`).join(", ")}${bad.length ? `\n  still wrong: ${bad.map((i) => i.message).join("; ")}` : ""}`;
      });
      return text(`Done, one step in the history ("${label}").\n${after.join("\n")}`);
    }
    case "apply_fix": {
      const want = new Set(Array.isArray(input.ids) ? input.ids.map(String) : []);
      const fixes = env.findings().filter((f) => want.has(f.id) && f.fix);
      if (!fixes.length) return fail("None of these ids has a safe fix (only problems listed with [fix: ...] do).");
      const by = new Map<number, Record<string, string | null>>();
      for (const f of fixes) by.set(f.way, { ...(by.get(f.way) ?? {}), ...f.fix!.set });
      e.apply(`Assistant: ${fixes.length} safe fix${fixes.length === 1 ? "" : "es"}`, [...by.keys()], (_t, id) => by.get(id) ?? {});
      return text(`Applied ${fixes.length} fix${fixes.length === 1 ? "" : "es"} on ${by.size} road${by.size === 1 ? "" : "s"}: ${fixes.slice(0, 20).map((f) => `way ${f.way} ${f.fix!.label}`).join("; ")}${want.size > fixes.length ? `. ${want.size - fixes.length} id(s) had no safe fix.` : ""}`);
    }
    case "set_height": {
      const id = Number(input.way);
      const p = e.profile(id);
      if (!p) return fail(`Way ${id} is not loaded.`);
      const z = Number(input.z);
      if (!Number.isFinite(z) || z < 0 || z > 90) return fail("z must be 0 to 90 metres.");
      let s: number | null = typeof input.at_m === "number" ? input.at_m : null;
      if (input.at_crossing_with !== undefined) {
        const c = e.crossings(id).find((x) => x.other === Number(input.at_crossing_with));
        if (!c) return fail(`Way ${id} does not cross way ${input.at_crossing_with} (see get_road: "crosses without meeting").`);
        s = c.s;
      }
      if (s === null) return fail("Give at_m or at_crossing_with.");
      let index = 0;
      for (let i = 1; i < p.s.length; i++) if (Math.abs(p.s[i] - s) < Math.abs(p.s[index] - s)) index = i;
      if (p.kind[index] === 1) return fail("That point is a street junction, held at 0 m: pin a point further along the road.");
      if (!e.setPin(id, index, z)) return fail("The pin could not be set.");
      const q = e.profile(id)!;
      let steep = 0;
      for (let i = 1; i < q.s.length; i++) steep = Math.max(steep, Math.abs((q.heights[i] - q.heights[i - 1]) / (q.s[i] - q.s[i - 1] || 1)));
      return text(`Pinned way ${id} at ${z} m, ${q.s[index].toFixed(0)} m along. Its steepest grade is now ${(steep * 100).toFixed(1)} %${steep > 0.082 ? " (too steep: lower the pin or move it away from the junction)" : ""}.`);
    }
    case "remove_heights": {
      const id = Number(input.way);
      const pins = e.pinsOn(id);
      if (!pins.length) return text(`Way ${id} has no height pins.`);
      e.removePins([...new Set(pins.map((q) => coordKey([q.pin.lon, q.pin.lat])))]);
      return text(`Removed ${pins.length} pin${pins.length === 1 ? "" : "s"} from way ${id}.`);
    }
    case "show": {
      const ids = ints(input.ways).filter((id) => e.session.tagsOf(id));
      if (!ids.length) return fail("None of these ways is loaded.");
      env.show(ids);
      return text(`Showing ${ids.length} road${ids.length === 1 ? "" : "s"}.`);
    }
    default:
      return fail(`Unknown tool ${name}.`);
  }
}

/** The machine-written block in front of the user's words: where they are and what is wrong there. */
export function contextBlock(env: ToolEnv, selection: number[], place: string): string {
  const box = env.bounds();
  const inView = env.findings().filter((f) => inBox(f.at, box));
  const count: Record<string, number> = {};
  for (const f of inView) count[f.kind] = (count[f.kind] ?? 0) + 1;
  const roads = env.engine.meshesIn(box ?? undefined).length;
  const lines = [
    "<context>",
    `data: ${place}`,
    box ? `view: west ${box[0].toFixed(5)}, south ${box[1].toFixed(5)}, east ${box[2].toFixed(5)}, north ${box[3].toFixed(5)} (${roads} roads)` : "view: not ready",
    `traffic keeps ${env.driveSide === 1 ? "right" : "left"}`,
    selection.length ? `selected: ${selection.slice(0, 8).map((id) => roadLine(env, id)).join("\n          ")}` : "selected: nothing",
    `problems in view: ${inView.length}${inView.length ? ` (${Object.entries(count).map(([k, n]) => `${k} ${n}`).join(", ")})` : ""}`,
    ...inView.filter((f) => f.level !== "info").slice(0, 25).map((f) => `  ${issueLine(f)}`),
    "</context>",
  ];
  return lines.join("\n");
}
