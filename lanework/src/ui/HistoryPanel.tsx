// Every step taken, oldest first: click one to go back (or forward) to right after it. Undone steps stay until the
// next edit replaces them.
import type { HistoryStep } from "../core/history";

export function HistoryPanel({ steps, onJump, onSelect }: { steps: HistoryStep[]; onJump: (done: number) => void; onSelect: (ways: number[]) => void }) {
  const done = steps.filter((s) => s.done).length;
  return (
    <div className="lw-history">
      <div className="lw-section-title">History</div>
      {steps.length === 0 && <p className="lw-muted">Nothing yet. Every edit lands here; Ctrl+Z steps back.</p>}
      <ol>
        <li className={done === 0 ? "lw-now" : ""}>
          <button className="lw-link" onClick={() => onJump(0)}>As loaded</button>
        </li>
        {steps.map((s, i) => (
          <li key={i} className={`${s.done ? "" : "lw-undone"}${i + 1 === done ? " lw-now" : ""}`}>
            <button className="lw-link" onClick={() => onJump(i + 1)} title={s.done ? "go back to right after this step" : "redo up to this step"}>
              {s.label}
            </button>
            {s.ways.length > 0 && (
              <button className="lw-x" onClick={() => onSelect(s.ways)} title="show these roads">
                {s.ways.length === 1 ? "1 road" : `${s.ways.length} roads`}
              </button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
