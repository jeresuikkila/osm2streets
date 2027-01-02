// A junction, edited in one place: its arms around the node as a plan, the lanes arriving on each arm with their turn
// arrows (click a lane to change what it may do), what controls it, and its height (pin it to move every arm at once).
import { useMemo } from "react";
import { coordKey } from "../core/heights";
import { ELEVATION } from "../core/elevation";
import { setTurn } from "../core/lane-ops";
import { lanesOf } from "../core/lanes";
import type { DriveSide, Lane } from "../core/types";
import { travelIndex } from "./CrossSection";
import type { EditorEngine, JunctionInfo } from "./engine";

const LETTERS = "ABCDEFGHJKLMNP";
/** What a click on an arriving lane cycles through. */
const TURNS = ["", "left", "through;left", "through", "through;right", "right", "left;right"];
const GLYPH: Record<string, string> = { "": "·", left: "↰", "through;left": "↰↑", through: "↑", "through;right": "↑↱", right: "↱", "left;right": "↰↱" };
const NAME: Record<string, string> = { "": "no arrow", left: "left only", "through;left": "through or left", through: "through only", "through;right": "through or right", right: "right only", "left;right": "left or right" };
const CONTROL: Record<string, string> = { traffic_signals: "Traffic signals", stop: "Stop sign", give_way: "Give way", crossing: "Pedestrian crossing", mini_roundabout: "Mini roundabout", turning_circle: "Turning circle", motorway_junction: "Motorway exit" };

const normal = (t: string) => {
  const parts = t.split(";").filter((x) => x && x !== "none").map((x) => x.replace("slight_", "").replace("sharp_", "")).sort();
  const key = [...new Set(parts)].sort((a, b) => ["through", "left", "right"].indexOf(a) - ["through", "left", "right"].indexOf(b)).join(";");
  return key === "left;through" ? "through;left" : key === "right;through" ? "through;right" : key;
};

interface ArmView {
  letter: string;
  way: number;
  name: string;
  dir: 1 | -1;
  bearing: number;
  width: number;
  arriving: { lane: Lane; dir: "forward" | "backward"; index: number }[];
  leaving: number;
}

export function JunctionPanel({ engine, info, driveSide, tick, onSelectWay, onHoverWay, liveWeb }: {
  engine: EditorEngine;
  info: JunctionInfo;
  driveSide: DriveSide;
  tick: number;
  onSelectWay: (id: number) => void;
  onHoverWay?: (id: number | null) => void;
  liveWeb: string;
}) {
  const arms = useMemo<ArmView[]>(() => {
    // clockwise from north, as a person reads a plan
    const sorted = [...info.arms].sort((a, b) => ((a.bearing + 360) % 360) - ((b.bearing + 360) % 360));
    return sorted.map((a, i) => {
      const tags = engine.session.tagsOf(a.way)!;
      const lanes = lanesOf(tags, driveSide) ?? [];
      const towards = a.dir === 1 ? "backward" : "forward";
      const arriving = lanes
        .map((lane, k) => ({ lane, ti: travelIndex(lanes, k) }))
        .filter((x) => x.ti && x.ti.dir === towards)
        .map((x) => ({ lane: x.lane, dir: x.ti!.dir, index: x.ti!.index }))
        .sort((p, q) => p.index - q.index);
      const leaving = lanes.filter((l) => (l.use === "driving" || l.use === "bus") && l.dir !== towards && l.dir !== "none").length;
      return { letter: LETTERS[i % LETTERS.length], way: a.way, name: tags.name ?? tags.ref ?? tags.highway ?? "road", dir: a.dir, bearing: a.bearing, width: a.left + a.right, arriving, leaving };
    });
  }, [engine, info, driveSide, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const control = info.node ? CONTROL[info.node.tags.highway ?? ""] ?? (info.node.tags.crossing ? "Pedestrian crossing" : info.node.tags.highway) : undefined;
  // the junction's pin, if any: on the node itself
  const pin = engine.session.pinAt(info.key);
  const arm0 = info.arms[0];
  const pinIndex = () => {
    const p = engine.profile(arm0.way);
    return p ? p.coords.findIndex((c) => coordKey(c) === info.key) : -1;
  };
  const setHeight = (z: number) => {
    const i = pinIndex();
    if (i >= 0) engine.setPin(arm0.way, i, z);
  };

  const R = 78;
  return (
    <div className="lw-junction">
      <div className="lw-road-title">
        <div>
          <strong>Junction</strong>
          <span className="lw-muted"> · {arms.length} arms{control ? ` · ${control}` : ""}</span>
        </div>
        {info.node && (
          <a className="lw-muted" href={`${liveWeb}/node/${info.node.id}`} target="_blank" rel="noreferrer">
            n{info.node.id}
          </a>
        )}
      </div>
      <svg viewBox="-100 -100 200 200" className="lw-jn-plan" role="img" aria-label="Plan of the junction, north up">
        <circle r={96} className="lw-jn-bg" />
        {arms.map((a) => {
          const rad = (a.bearing * Math.PI) / 180;
          const dx = Math.sin(rad);
          const dy = -Math.cos(rad);
          const w = Math.max(7, Math.min(30, a.width * 1.5));
          return (
            <g key={a.letter} onPointerEnter={() => onHoverWay?.(a.way)} onPointerLeave={() => onHoverWay?.(null)} onClick={() => onSelectWay(a.way)} className="lw-jn-arm">
              <line x1={0} y1={0} x2={dx * R} y2={dy * R} strokeWidth={w} />
              <text x={dx * (R + 11)} y={dy * (R + 11) + 4} textAnchor="middle">{a.letter}</text>
              {a.arriving.length > 0 && (
                // an arrow into the junction on the side traffic keeps to
                <path d={`M ${dx * (R - 8) + -dy * -driveSide * w * 0.22} ${dy * (R - 8) + dx * -driveSide * w * 0.22} L ${dx * 30 + -dy * -driveSide * w * 0.22} ${dy * 30 + dx * -driveSide * w * 0.22}`} markerEnd="url(#lw-jn-head)" className="lw-jn-flow" />
              )}
            </g>
          );
        })}
        <defs>
          <marker id="lw-jn-head" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="lw-jn-headfill" />
          </marker>
        </defs>
        <circle r={Math.max(8, Math.min(22, Math.max(...arms.map((a) => a.width)) * 0.8))} className="lw-jn-core" />
        <text x={88} y={-84} textAnchor="end" className="lw-jn-north">N ↑</text>
      </svg>
      <div className="lw-section">
        <div className="lw-section-title">Arriving lanes</div>
        {arms.map((a) => (
          <div key={a.letter} className="lw-jn-row" onPointerEnter={() => onHoverWay?.(a.way)} onPointerLeave={() => onHoverWay?.(null)}>
            <button className="lw-link lw-jn-name" onClick={() => onSelectWay(a.way)} title="select this road">
              <span className="lw-jn-letter">{a.letter}</span> {a.name}
            </button>
            <span className="lw-jn-lanes">
              {a.arriving.length === 0 && <span className="lw-muted">{a.leaving ? "leaves only" : "no lanes"}</span>}
              {a.arriving.map((l) => {
                const cur = normal(l.lane.turn);
                const at = TURNS.indexOf(cur);
                const next = TURNS[(at + 1) % TURNS.length];
                return (
                  <button
                    key={l.index}
                    className={`lw-jn-lane${l.lane.use === "bus" ? " lw-bus" : ""}`}
                    title={`${NAME[cur] ?? l.lane.turn}: click for ${NAME[next]}`}
                    aria-label={`arm ${a.letter} lane ${l.index + 1}: ${NAME[cur] ?? l.lane.turn}`}
                    onClick={() => engine.apply(`Turn lane, ${a.name}`, [a.way], (tags) => setTurn(tags, l.dir, l.index, next))}
                  >
                    {GLYPH[cur] ?? "?"}
                  </button>
                );
              })}
            </span>
          </div>
        ))}
        <p className="lw-muted lw-jn-note">Lanes are listed from the driver's left. A click cycles what a lane may do (turn:lanes).</p>
      </div>
      <div className="lw-section">
        <div className="lw-section-title">Height</div>
        <div className="lw-row">
          <span className="lw-label">Node</span>
          <input className="lw-num lw-pf-z" type="number" min={0} max={ELEVATION.maxZ} step={0.5} value={Number((pin?.z ?? info.z).toFixed(1))} onChange={(e) => Number.isFinite(e.target.valueAsNumber) && setHeight(e.target.valueAsNumber)} aria-label="junction height in metres" />
          <span className="lw-muted">m{pin ? " · pinned" : info.z > 0.05 ? " · from its roads" : " · street level"}</span>
          {pin && <button onClick={() => engine.removePins([info.key])}>Unpin</button>}
        </div>
        <p className="lw-muted lw-jn-note">Every road meeting here shares this height: set it and their ramps follow.</p>
      </div>
    </div>
  );
}
