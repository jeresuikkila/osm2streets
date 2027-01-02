// The server-safe side of the assistant: wire shapes, the rules, the tool definitions and the scripted stand-in. No
// React, no WebGL: a host's server route imports this (`lanework/llm`).
export * from "./protocol";
export { SYSTEM_RULES } from "./rules";
export { TOOL_DEFS } from "./defs";
export { fakeStep } from "./fake";
