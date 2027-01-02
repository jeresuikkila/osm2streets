// The assistant: a chat that reads the roads in view and the problems Lanework found there, and fixes them through
// the editor's own edits (llm/tools.ts). Every turn can be undone as a whole. The host hands in the transport (its
// model access); without one the editor has no assistant.
import { useCallback, useEffect, useRef, useState } from "react";
import { runTurn, textOf, type TurnEvent } from "../llm/agent";
import type { ChatMode, Message, StepTransport } from "../llm/protocol";
import { contextBlock, type ToolEnv } from "../llm/tools";

export interface AssistantConfig {
  /** the host's model access, one request per step (llm/protocol.ts) */
  transport: StepTransport;
  /** shown when the host's model access is not set up: the chat is disabled */
  unavailable?: string;
}

interface Activity {
  id: string;
  label: string;
  state: "start" | "done" | "error";
  detail?: string;
}

interface Turn {
  user: string;
  text: string;
  tools: Activity[];
  /** history steps done before the turn, and after it: undo goes back to `from` */
  from: number;
  to: number;
  state: "running" | "done" | "error" | "stopped";
  error?: string;
}

const randomId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

const SUGGESTIONS = ["Fix the problems in view", "What is wrong here?", "Fix the selected road"];

export function AssistantPanel({ config, env, selection, place, ask, onAsked }: {
  config: AssistantConfig;
  env: ToolEnv;
  selection: number[];
  /** what the data is, for the context ("OSM extract new-york") */
  place: string;
  /** a message to send as soon as the panel can (from "Ask the assistant" on a problem) */
  ask: string | null;
  onAsked: () => void;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<ChatMode>("smart");
  const history = useRef<Message[]>([]);
  const session = useRef(randomId());
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const busy = turns.at(-1)?.state === "running";
  const done = () => env.engine.session.history().filter((s) => s.done).length;

  const send = useCallback(
    async (words: string) => {
      const text = words.trim();
      if (!text || abort.current) return;
      const from = done();
      const patch = (fn: (t: Turn) => Turn) => setTurns((all) => all.map((t, i) => (i === all.length - 1 ? fn(t) : t)));
      setTurns((all) => [...all, { user: text, text: "", tools: [], from, to: from, state: "running" }]);
      setDraft("");
      const ctl = new AbortController();
      abort.current = ctl;
      const emit = (e: TurnEvent) => {
        if (e.type === "text") patch((t) => ({ ...t, text: t.text + e.delta }));
        else if (e.type === "step" && e.n > 1) patch((t) => ({ ...t, text: "" }));
        else if (e.type === "tool")
          patch((t) => ({ ...t, tools: e.state === "start" ? [...t.tools, { id: e.id, label: e.label, state: "start" }] : t.tools.map((a) => (a.id === e.id ? { ...a, state: e.state, detail: e.detail } : a)) }));
      };
      const out = await runTurn({ transport: config.transport, env, history: history.current, text, context: contextBlock(env, selection, place), mode, session: session.current, emit, signal: ctl.signal });
      abort.current = null;
      history.current = out.messages;
      env.engine.session.seal();
      const last = [...out.messages].reverse().find((m) => m.role === "assistant");
      patch((t) => ({
        ...t,
        to: done(),
        text: out.stop === "error" ? t.text : (last ? textOf(last) : t.text) || t.text,
        state: out.stop === "error" ? "error" : out.stop === "aborted" ? "stopped" : "done",
        error: out.stop === "error" ? out.error?.message : out.stop === "max_steps" ? "Stopped after many steps: ask again to carry on." : undefined,
      }));
    },
    [config.transport, env, selection, place, mode], // eslint-disable-line react-hooks/exhaustive-deps
  );

  useEffect(() => {
    if (ask && !abort.current && !config.unavailable) {
      onAsked();
      void send(ask);
    }
  }, [ask, send, onAsked, config.unavailable]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [turns]);
  useEffect(() => () => abort.current?.abort(), []);

  return (
    <div className="lw-assistant">
      <div className="lw-section-title">Assistant</div>
      {config.unavailable && <p className="lw-err">{config.unavailable}</p>}
      {turns.length === 0 && (
        <>
          <p className="lw-muted">
            Ask for fixes in the area you are looking at. It reads the roads and the problems found here and edits them like you would: every answer is one group of steps you can undo, and nothing goes to OpenStreetMap until you export or upload it yourself.
          </p>
          <div className="lw-suggest">
            {SUGGESTIONS.filter((s) => selection.length || !s.includes("selected")).map((s) => (
              <button key={s} disabled={!!config.unavailable} onClick={() => void send(s)}>{s}</button>
            ))}
          </div>
        </>
      )}
      <div className="lw-chat">
        {turns.map((t, i) => (
          <div key={i} className="lw-turn">
            <div className="lw-said">{t.user}</div>
            {t.tools.length > 0 && (
              <ul className="lw-acts">
                {t.tools.map((a) => (
                  <li key={a.id} className={`lw-act lw-${a.state}`} title={a.detail}>
                    <span className="lw-act-mark">{a.state === "start" ? "…" : a.state === "error" ? "!" : "✓"}</span>
                    {a.label}
                  </li>
                ))}
              </ul>
            )}
            {t.text && <div className="lw-answer">{t.text}</div>}
            {t.state === "running" && !t.text && <div className="lw-muted">Thinking…</div>}
            {t.error && <div className="lw-err">{t.error}</div>}
            {t.state !== "running" && t.to > t.from && (
              <div className="lw-row">
                <span className="lw-muted">{t.to - t.from} step{t.to - t.from === 1 ? "" : "s"} in the history</span>
                {done() >= t.to && <button onClick={() => env.engine.session.jumpTo(t.from)} title="back to before this answer">Undo these</button>}
              </div>
            )}
          </div>
        ))}
        <div ref={end} />
      </div>
      <form
        className="lw-ask"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <textarea
          value={draft}
          rows={2}
          maxLength={4000}
          placeholder={selection.length ? "What should change on the selected road, or in this area?" : "What should be fixed in this area?"}
          disabled={!!config.unavailable}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(draft);
            }
          }}
        />
        <div className="lw-row">
          <select value={mode} onChange={(e) => setMode(e.target.value as ChatMode)} aria-label="model" title="Smart thinks longer; Fast answers sooner">
            <option value="smart">Smart</option>
            <option value="fast">Fast</option>
          </select>
          {busy ? (
            <button type="button" onClick={() => abort.current?.abort()}>Stop</button>
          ) : (
            <button type="submit" className="lw-primary" disabled={!draft.trim() || !!config.unavailable}>Send</button>
          )}
          {turns.length > 0 && !busy && (
            <button
              type="button"
              className="lw-link"
              onClick={() => {
                setTurns([]);
                history.current = [];
                session.current = randomId();
              }}
            >
              New conversation
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
