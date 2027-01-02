// A scripted stand-in for the model (development, browser tests, unit tests): it answers each step of a turn from a
// fixed script, reading the editor through the same tools, so the whole loop runs without an API key.
import type { Block, Message, StepRequest, StepResult, ToolResultBlock } from "./protocol";

const use = (id: string, name: string, input: Record<string, unknown>): Block => ({ type: "tool_use", id, name, input });
const say = (text: string): Block => ({ type: "text", text });
const isResults = (m: Message) => m.content.some((b) => b.type === "tool_result");

/** Steps since the turn's user message (0: the first answer of the turn). */
function stepOf(messages: Message[]): number {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && !isResults(m)) return n;
    if (m.role === "assistant") n++;
  }
  return n;
}

function userText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && !isResults(m)) return ((m.content.find((b) => b.type === "text") as { text: string } | undefined)?.text ?? "").split("</context>").pop()!.trim().toLowerCase();
  }
  return "";
}

/** The text of the newest tool results. */
function lastResults(messages: Message[]): string {
  const m = messages.at(-1);
  if (!m || !isResults(m)) return "";
  return (m.content.filter((b) => b.type === "tool_result") as ToolResultBlock[]).flatMap((r) => r.content.map((c) => c.text)).join("\n");
}

export function fakeStep(req: StepRequest): StepResult {
  const n = stepOf(req.messages);
  const words = userText(req.messages);
  const t = `t${req.messages.length}`;
  const usage = { model: "fake", input: 900, output: 120, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const tools = (...content: Block[]): StepResult => ({ content, stop: "tool_use", usage });
  const done = (text: string): StepResult => ({ content: [say(text)], stop: "end_turn", usage });
  if (/fix|repair|clean/.test(words)) {
    if (n === 0) return tools(say("Reading what is wrong here."), use(`${t}a`, "list_issues", { area: "view", limit: 60 }));
    if (n === 1) {
      const lines = lastResults(req.messages).split("\n");
      const fixable = lines.filter((l) => l.includes("[fix:")).map((l) => l.split(" | ")[0]);
      const ways = [...new Set(lines.filter((l) => l.includes("[fix:")).map((l) => Number(l.split(" | ")[3])))];
      if (!fixable.length) return done("Nothing here has a safe fix. The crossings need a look at each pair of roads: ask me about one.");
      return tools(use(`${t}b`, "apply_fix", { ids: fixable }), use(`${t}c`, "show", { ways: ways.slice(0, 20) }));
    }
    return done("I applied the safe fixes: the bridges and tunnels without a layer now have one. The crossings without a junction are left as they are: tags alone do not say which road goes over.");
  }
  if (/what|which|list|problem|issue|wrong/.test(words)) {
    if (n === 0) return tools(use(`${t}a`, "list_issues", { area: "view", limit: 20 }));
    const first = lastResults(req.messages).split("\n")[0];
    return done(`${first} Ask me to fix them, or click one in the Issues list to go there.`);
  }
  return done("I can list what is wrong in this area and fix it: try \"fix the problems here\".");
}
