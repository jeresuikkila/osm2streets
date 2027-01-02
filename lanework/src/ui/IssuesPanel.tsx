// What Lanework knows is wrong in the loaded roads (core/issues.ts), by kind, most serious first: click one to go
// there. Safe fixes are one click; the rest is for the user or the assistant. With a source that can scan, *Whole
// area* checks the tags of every road in the data, not only the loaded ones.
import { useState } from "react";
import { FINDING_KINDS, SCAN_KINDS, type Finding, type FindingKind } from "../core/issues";

const SHOWN = 40;
const MORE = 200;

export type IssueScope = "here" | "all";

/** The whole-area check as the editor runs it. */
export interface ScanState {
  state: "idle" | "running" | "done" | "error";
  /** ways read, when done */
  ways?: number;
  seconds?: number;
  error?: string;
}

export function IssuesPanel({ findings, current, ignored, loading, onGo, onFix, onFixAll, onIgnore, onRestore, onAsk, onStep, scope = "here", onScope, scan, onScan, canFix }: {
  findings: Finding[];
  /** the id of the problem the camera is on */
  current: string | null;
  /** how many the user marked "not a problem" */
  ignored: number;
  loading: boolean;
  onGo: (f: Finding) => void;
  onFix: (f: Finding) => void;
  onFixAll: (list: Finding[]) => void;
  onIgnore: (f: Finding) => void;
  onRestore: () => void;
  /** hand a problem to the assistant (left out: no assistant) */
  onAsk?: (f: Finding) => void;
  /** next (1) or previous (-1) problem */
  onStep: (d: 1 | -1) => void;
  /** which roads the list is about; `onScope` left out: the source cannot scan, no switch */
  scope?: IssueScope;
  onScope?: (s: IssueScope) => void;
  scan?: ScanState;
  onScan?: () => void;
  /** whether a fix can be applied now (its road is loaded); left out: always */
  canFix?: (f: Finding) => boolean;
}) {
  const [closed, setClosed] = useState<Set<FindingKind>>(() => new Set<FindingKind>(["lanes"]));
  const [more, setMore] = useState<Map<FindingKind, number>>(() => new Map());
  const serious = findings.filter((f) => f.level !== "info").length;
  const fixable = findings.filter((f) => f.fix && (!canFix || canFix(f)));
  const all = scope === "all";
  const switcher = onScope && (
    <div className="lw-seg lw-scope" role="radiogroup" aria-label="Which roads">
      <button role="radio" aria-checked={!all} className={!all ? "lw-on" : ""} onClick={() => onScope("here")}>Around here</button>
      <button role="radio" aria-checked={all} className={all ? "lw-on" : ""} onClick={() => onScope("all")}>Whole area</button>
    </div>
  );
  if (all && scan?.state !== "done") {
    return (
      <div className="lw-found">
        <div className="lw-section-title">Issues</div>
        {switcher}
        <p className="lw-muted">
          Checks the tags of every road in this area's data, loaded or not: tag errors, bridges and tunnels without a layer, lane counts
          assumed. Crossings, clearance and grades need the roads' shapes: they are in <i>Around here</i>.
        </p>
        {scan?.state === "running" ? (
          <p className="lw-scan-run" role="status"><span className="lw-spin" aria-hidden /> Reading every road… this can take a minute on a large area.</p>
        ) : (
          <>
            {scan?.state === "error" && <p className="lw-err">The check failed: {scan.error}</p>}
            <div className="lw-row"><button className="lw-primary" onClick={onScan}>Check every road</button></div>
          </>
        )}
      </div>
    );
  }
  const toggle = (set: Set<FindingKind>, k: FindingKind) => {
    const next = new Set(set);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    return next;
  };
  return (
    <div className="lw-found">
      <div className="lw-section-title">Issues</div>
      {switcher}
      {findings.length === 0 ? (
        <p className="lw-muted">
          {all ? "Nothing wrong in the tags of any road in this area." : loading ? "Looking through the roads as they load…" : "Nothing wrong in the roads loaded here. Move the map: every area is checked as it loads."}
        </p>
      ) : (
        <>
          <p className="lw-muted">
            {serious.toLocaleString("en-US")} to fix{findings.length > serious ? ` and ${(findings.length - serious).toLocaleString("en-US")} to check` : ""}{" "}
            {all ? `in the tags of ${scan?.ways?.toLocaleString("en-US")} roads of the whole area, nearest first` : "in the roads loaded around this view"}. Click one to go there.
            {all && <> <button className="lw-link" onClick={onScan} title="read every road again">Check again</button></>}
          </p>
          <div className="lw-row">
            <button onClick={() => onStep(-1)} title="previous problem (Shift+N)">◀ Previous</button>
            <button onClick={() => onStep(1)} title="next problem (N)">Next ▶</button>
            {fixable.length > 1 && (
              <button className="lw-primary" onClick={() => onFixAll(fixable)} title="every problem with a fix that needs no judgement, as one step">
                Fix {fixable.length} safely
              </button>
            )}
          </div>
        </>
      )}
      {FINDING_KINDS.map(({ kind, label, about }) => {
        if (all && !SCAN_KINDS.includes(kind)) return null;
        const list = findings.filter((f) => f.kind === kind);
        if (!list.length) return null;
        const open = !closed.has(kind);
        const shown = list.slice(0, more.get(kind) ?? SHOWN);
        return (
          <section key={kind} className="lw-issue-group">
            <button className="lw-issue-head" onClick={() => setClosed(toggle(closed, kind))} aria-expanded={open}>
              <span className={`lw-dot lw-${list[0].level}`} />
              <b>{label}</b>
              <span className="lw-count">{list.length.toLocaleString("en-US")}</span>
              <span className="lw-caret">{open ? "▾" : "▸"}</span>
            </button>
            {open && (
              <>
                <p className="lw-muted lw-about">{about}</p>
                <ul>
                  {shown.map((f) => (
                    <li key={f.id} className={f.id === current ? "lw-now" : ""}>
                      <button className="lw-issue" onClick={() => onGo(f)}>
                        <span className="lw-issue-title">{f.title}</span>
                        {f.id === current && <span className="lw-issue-detail">{f.detail}</span>}
                      </button>
                      {f.id === current && (
                        <div className="lw-row lw-issue-acts">
                          {f.fix && (!canFix || canFix(f)) && <button className="lw-primary" onClick={() => onFix(f)}>{f.fix.label}</button>}
                          {f.fix && canFix && !canFix(f) && <span className="lw-muted">Loading the road…</span>}
                          {onAsk && <button onClick={() => onAsk(f)} title="hand this to the assistant">Ask the assistant</button>}
                          <button onClick={() => onIgnore(f)} title="hide it: kept in this browser">Not a problem</button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {list.length > shown.length && (
                  <button className="lw-link" onClick={() => setMore(new Map(more).set(kind, shown.length + MORE))}>
                    Show {Math.min(MORE, list.length - shown.length)} more of {list.length.toLocaleString("en-US")}
                  </button>
                )}
              </>
            )}
          </section>
        );
      })}
      {ignored > 0 && (
        <p className="lw-muted">
          {ignored} marked "not a problem". <button className="lw-link" onClick={onRestore}>Show them again</button>
        </p>
      )}
    </div>
  );
}
