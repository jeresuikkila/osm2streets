// The assistant's wire shapes, without any SDK. The tool loop runs in the browser (./agent.ts) and every tool call
// acts on the editor in the page (./tools.ts); the host only forwards one model request per step, with this package's
// rules and tool definitions (./rules.ts, ./defs.ts), and hands the answer back. These are the Messages API's JSON
// shapes, kept loose so thinking blocks and new block types pass through intact.

export type ChatMode = "smart" | "fast";

export interface TextBlock { type: "text"; text: string }
export interface ToolUseBlock { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
export interface ToolResultBlock { type: "tool_result"; tool_use_id: string; content: TextBlock[]; is_error?: boolean }
export type Block = TextBlock | ToolUseBlock | ToolResultBlock | { type: string; [key: string]: unknown };

export interface Message {
  role: "user" | "assistant";
  content: Block[];
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
}

export interface Usage {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number | null;
}

/** One step: the conversation so far (ending with a user message), answered with one assistant message. */
export interface StepRequest {
  messages: Message[];
  mode: ChatMode;
  /** a conversation id: the host limits requests per conversation */
  session: string;
}

export interface StepResult {
  content: Block[];
  stop: string;
  usage?: Usage;
}

/** What a host's step route may stream (server-sent events, one JSON object each). */
export type StepEvent =
  | { type: "text"; delta: string }
  | { type: "message"; content: Block[]; stop: string; usage?: Usage }
  | { type: "error"; kind: string; message: string; retryAfterS?: number };

/** The host's model access: one step per call. Throw a StepError for what the user should read. */
export interface StepTransport {
  step(req: StepRequest, onText: (delta: string) => void, signal?: AbortSignal): Promise<StepResult>;
}

export class StepError extends Error {
  constructor(readonly kind: string, message: string, readonly retryAfterS?: number) {
    super(message);
  }
}

export const STEP_LIMITS = {
  /** model requests in one user turn */
  stepsPerTurn: 16,
  /** characters of conversation sent */
  historyChars: 160_000,
  /** a request body */
  bodyBytes: 1024 * 1024,
  /** the user's message */
  message: 4000,
};
