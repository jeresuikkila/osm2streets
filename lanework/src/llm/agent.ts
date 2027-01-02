// The assistant's tool loop, in the browser: send the conversation (one step through the host's transport), run every
// tool call the answer makes on the editor (./tools.ts), send the results, until the model answers without tools or
// the step cap is hit. The conversation kept between turns is the API's own messages, thinking blocks untouched.
import { STEP_LIMITS, StepError, type Block, type ChatMode, type Message, type StepTransport, type ToolResultBlock, type ToolUseBlock, type Usage } from "./protocol";
import { describeCall, runTool, type ToolEnv } from "./tools";

export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; id: string; name: string; label: string; state: "start" | "done" | "error"; detail?: string }
  | { type: "step"; n: number };

export interface TurnInput {
  transport: StepTransport;
  env: ToolEnv;
  /** the conversation so far (complete turns) */
  history: Message[];
  text: string;
  /** the machine-written context block (tools.ts contextBlock) */
  context: string;
  mode: ChatMode;
  session: string;
  emit: (e: TurnEvent) => void;
  signal?: AbortSignal;
  maxSteps?: number;
}

export interface TurnOutput {
  messages: Message[];
  stop: "done" | "max_steps" | "aborted" | "error";
  error?: { kind: string; message: string };
  usage: Usage | null;
}

const isToolUse = (b: Block): b is ToolUseBlock => b.type === "tool_use";

function addUsage(a: Usage | null, b: Usage | undefined): Usage | null {
  if (!b) return a;
  if (!a) return b;
  return { model: b.model, input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, cost: a.cost == null || b.cost == null ? null : a.cost + b.cost };
}

/** What is sent: the oldest whole turns dropped while the conversation is over the budget. */
export function trimForSend(messages: Message[], chars = STEP_LIMITS.historyChars): Message[] {
  let msgs = messages;
  while (JSON.stringify(msgs).length > chars) {
    const next = msgs.findIndex((m, i) => i > 0 && m.role === "user" && !m.content.some((b) => b.type === "tool_result"));
    if (next <= 0) break;
    msgs = msgs.slice(next);
  }
  return msgs;
}

export async function runTurn(i: TurnInput): Promise<TurnOutput> {
  const user: Message = { role: "user", content: [{ type: "text", text: `${i.context}\n\n${i.text.trim().slice(0, STEP_LIMITS.message)}` }] };
  let messages: Message[] = [...i.history, user];
  let usage: Usage | null = null;
  const max = i.maxSteps ?? STEP_LIMITS.stepsPerTurn;
  for (let n = 1; n <= max; n++) {
    if (i.signal?.aborted) return { messages: closeOpen(messages), stop: "aborted", usage };
    i.emit({ type: "step", n });
    let answer;
    try {
      answer = await i.transport.step({ messages: trimForSend(messages), mode: i.mode, session: i.session }, (delta) => i.emit({ type: "text", delta }), i.signal);
    } catch (e) {
      if (i.signal?.aborted) return { messages: closeOpen(messages), stop: "aborted", usage };
      const err = e instanceof StepError ? { kind: e.kind, message: e.message } : { kind: "network", message: (e as Error).message };
      // a failure before anything came back leaves the conversation as it was
      return { messages: n === 1 ? i.history : closeOpen(messages), stop: "error", error: err, usage };
    }
    usage = addUsage(usage, answer.usage);
    messages = [...messages, { role: "assistant", content: answer.content }];
    const calls = answer.content.filter(isToolUse);
    if (!calls.length) return { messages, stop: "done", usage };
    const results: ToolResultBlock[] = [];
    for (const c of calls) {
      const label = describeCall(c.name, c.input ?? {});
      i.emit({ type: "tool", id: c.id, name: c.name, label, state: "start" });
      let out;
      try {
        out = await runTool(i.env, c.name, c.input ?? {});
      } catch (e) {
        out = { content: [{ type: "text" as const, text: `The tool failed: ${(e as Error).message}` }], isError: true };
      }
      i.emit({ type: "tool", id: c.id, name: c.name, label, state: out.isError ? "error" : "done", detail: out.content[0]?.text.split("\n")[0] });
      results.push({ type: "tool_result", tool_use_id: c.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
    }
    messages = [...messages, { role: "user", content: results }];
  }
  return { messages: closeOpen(messages), stop: "max_steps", usage };
}

/** A conversation ending in tool calls without results is answered "not run", so the next request is valid. */
function closeOpen(messages: Message[]): Message[] {
  const last = messages.at(-1);
  if (!last) return messages;
  if (last.role === "user") return last.content.some((b) => b.type === "tool_result") ? messages : messages.slice(0, -1);
  const calls = last.content.filter(isToolUse);
  if (!calls.length) return messages;
  return [...messages, { role: "user", content: calls.map((c) => ({ type: "tool_result", tool_use_id: c.id, content: [{ type: "text", text: "Not run: the user stopped the turn." }], is_error: true }) as ToolResultBlock) }];
}

/** The text the assistant wrote in a message. */
export const textOf = (m: Message) => m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("");
