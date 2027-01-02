// The vertical profile of the selected road, editable: height against distance along the way, with the grade of every
// run, what the road passes over or under and the room between them, the landings that hold it at the street and the
// height pins. Grab the line anywhere and pull: that point becomes a pin and everything connected follows.
import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { coordKey } from "../core/heights";
import { ELEVATION, gradeRuns, type Crossing, type WayProfile } from "../core/elevation";
import { CLEARANCE_M } from "../core/issues";
import { DECK_THICKNESS } from "../core/mesh";
import type { EditorEngine } from "./engine";

const W = 356;
const H = 168;
const PAD = { l: 30, r: 10, t: 16, b: 22 };

const pct = (g: number) => `${g >= 0 ? "+" : "−"}${(Math.abs(g) * 100).toFixed(1)} %`;

export function ProfileEditor({ engine, id, tick, structure, onMarker, onSelect }: {
  engine: EditorEngine;
  id: number;
  /** the engine's update counter: a new profile after every edit */
  tick: number;
  /** a bridge or viaduct (drawn as a slab) or a road on the ground / an embankment */
  structure: boolean;
  /** the sample under the pointer, for a marker on the map */
  onMarker?: (p: { lon: number; lat: number; z: number } | null) => void;
  onSelect?: (way: number) => void;
}) {
  const profile = useMemo(() => engine.profile(id), [engine, id, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const crossings = useMemo<Crossing[]>(() => engine.crossings(id), [engine, id, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const pins = useMemo(() => engine.pinsOn(id), [engine, id, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ index: number; merge: string } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  if (!profile || profile.s.length < 2) return null;
  const p: WayProfile = profile;
  const length = p.s[p.s.length - 1];
  const top = Math.max(...p.heights, ...crossings.map((c) => c.otherZ));
  const zMax = Math.max(12, Math.ceil((top + 3) / 4) * 4);
  const x = (s: number) => PAD.l + (s / length) * (W - PAD.l - PAD.r);
  const y = (z: number) => H - PAD.b - (z / zMax) * (H - PAD.t - PAD.b);
  const line = p.s.map((s, i) => `${x(s).toFixed(1)},${y(p.heights[i]).toFixed(1)}`).join(" ");
  const under = structure
    ? `${p.s.map((s, i) => `${x(s).toFixed(1)},${y(p.heights[i]).toFixed(1)}`).join(" ")} ${[...p.s].reverse().map((s, i) => `${x(s).toFixed(1)},${y(Math.max(0, p.heights[p.s.length - 1 - i] - DECK_THICKNESS)).toFixed(1)}`).join(" ")}`
    : `${x(0)},${y(0)} ${line} ${x(length)},${y(0)}`;
  const runs = gradeRuns(p).filter((r) => p.s[r.to] - p.s[r.from] > length * 0.12 && Math.abs(r.grade) >= 0.004);
  const steepest = p.s.reduce((m, s, i) => (i ? Math.max(m, Math.abs((p.heights[i] - p.heights[i - 1]) / (s - p.s[i - 1] || 1))) : 0), 0);

  const sampleAt = (clientX: number): number => {
    const r = svg.current!.getBoundingClientRect();
    const s = (((clientX - r.left) / r.width) * W - PAD.l) / (W - PAD.l - PAD.r) * length;
    let best = 0;
    for (let i = 1; i < p.s.length; i++) if (Math.abs(p.s[i] - s) < Math.abs(p.s[best] - s)) best = i;
    return best;
  };
  const zAt = (clientY: number): number => {
    const r = svg.current!.getBoundingClientRect();
    const py = ((clientY - r.top) / r.height) * H;
    return Math.max(0, Math.min(ELEVATION.maxZ, ((H - PAD.b - py) / (H - PAD.t - PAD.b)) * zMax));
  };
  const mark = (i: number | null) => {
    setHover(i);
    onMarker?.(i === null ? null : { lon: p.coords[i][0], lat: p.coords[i][1], z: p.heights[i] });
  };

  const down = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    let index = sampleAt(e.clientX);
    // an existing pin within reach wins over a new one beside it
    const px = (((e.clientX - svg.current!.getBoundingClientRect().left) / svg.current!.getBoundingClientRect().width) * W);
    const near = pins.find((q) => Math.abs(x(p.s[q.index]) - px) < 9);
    if (near) index = near.index;
    else if (p.kind[index] === 1) return; // a landing is held by its junction: pin the junction instead
    drag.current = { index, merge: `profile:${id}:${index}:${Date.now()}` };
    setPicked(index);
    svg.current!.setPointerCapture(e.pointerId);
    if (!near) engine.setPin(id, index, p.heights[index], drag.current.merge);
  };
  const move = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return mark(sampleAt(e.clientX));
    engine.setPin(id, d.index, zAt(e.clientY), d.merge);
    mark(d.index);
  };
  const up = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (!drag.current) return;
    drag.current = null;
    engine.session.seal();
    svg.current?.releasePointerCapture(e.pointerId);
  };

  const pickedPin = picked !== null ? pins.find((q) => q.index === picked) : undefined;
  const ticks: number[] = [];
  for (let z = 0; z <= zMax; z += zMax > 24 ? 8 : 4) ticks.push(z);

  return (
    <div className="lw-profile">
      <div className="lw-xs-head">
        <span>Profile, along the way ▶</span>
        <span>
          {length.toFixed(0)} m · top {Math.max(...p.heights).toFixed(1)} m · steepest <span className={steepest > ELEVATION.maxGrade + 0.002 ? "lw-err" : ""}>{(steepest * 100).toFixed(1)} %</span>
        </span>
      </div>
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="lw-profile-svg" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => !drag.current && mark(null)} role="img" aria-label="Vertical profile of the selected road">
        {ticks.map((z) => (
          <g key={z}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(z)} y2={y(z)} className={z === 0 ? "lw-pf-ground" : "lw-pf-grid"} />
            <text x={PAD.l - 5} y={y(z) + 3} textAnchor="end" className="lw-pf-axis">{z}</text>
          </g>
        ))}
        <text x={PAD.l - 5} y={10} textAnchor="end" className="lw-pf-axis">m</text>
        {crossings.map((c, i) => {
          const over = c.z >= c.otherZ;
          const room = over ? c.z - DECK_THICKNESS - c.otherZ : c.otherZ - DECK_THICKNESS - c.z;
          const clash = room < CLEARANCE_M;
          const name = engine.session.tagsOf(c.other)?.name ?? engine.session.tagsOf(c.other)?.highway ?? "road";
          return (
            <g key={i} className={`lw-pf-cross${clash ? " lw-pf-clash" : ""}`} onPointerDown={(e) => { e.stopPropagation(); onSelect?.(c.other); }}>
              <title>{`${over ? "over" : "under"} ${name}: ${Math.max(0, room).toFixed(1)} m of room`}</title>
              <line x1={x(c.s)} x2={x(c.s)} y1={y(c.z)} y2={y(c.otherZ)} />
              <rect x={x(c.s) - 6} y={y(c.otherZ) - 2} width={12} height={4} rx={1.5} />
              {clash && <text x={x(c.s)} y={y(Math.max(c.z, c.otherZ)) - 6} textAnchor="middle">{Math.max(0, room).toFixed(1)}</text>}
            </g>
          );
        })}
        <polygon points={under} className={structure ? "lw-pf-slab" : "lw-pf-fill"} />
        <polyline points={line} className="lw-pf-wash" />
        <polyline points={line} className="lw-pf-line" />
        {runs.map((r, i) => {
          const mid = (p.s[r.from] + p.s[r.to]) / 2;
          const zm = (p.heights[r.from] + p.heights[r.to]) / 2;
          return (
            <text key={i} x={x(mid)} y={y(zm) - 7} textAnchor="middle" className={`lw-pf-grade${Math.abs(r.grade) > ELEVATION.maxGrade + 0.002 ? " lw-pf-steep" : ""}`}>
              {pct(r.grade)}
            </text>
          );
        })}
        {p.at.map((i, k) => (p.kind[i] === 1 ? <rect key={k} x={x(p.s[i]) - 3.5} y={y(0) - 3.5} width={7} height={7} className="lw-pf-landing"><title>street junction: held at 0 m</title></rect> : null))}
        {pins.map((q) => (
          <g key={q.index} className={`lw-pf-pin${picked === q.index ? " lw-on" : ""}`}>
            <line x1={x(p.s[q.index])} x2={x(p.s[q.index])} y1={y(0)} y2={y(q.pin.z)} />
            <circle cx={x(p.s[q.index])} cy={y(q.pin.z)} r={6} />
            <text x={x(p.s[q.index])} y={y(q.pin.z) - 9} textAnchor="middle">{q.pin.z.toFixed(1)}</text>
          </g>
        ))}
        {hover !== null && !pins.some((q) => q.index === hover) && <circle cx={x(p.s[hover])} cy={y(p.heights[hover])} r={4.5} className="lw-pf-ghost" />}
      </svg>
      <div className="lw-row lw-pf-row">
        {pickedPin ? (
          <>
            <span className="lw-label">Pin</span>
            <input
              className="lw-num lw-pf-z"
              type="number"
              min={0}
              max={ELEVATION.maxZ}
              step={0.5}
              value={pickedPin.pin.z}
              onChange={(e) => Number.isFinite(e.target.valueAsNumber) && engine.setPin(id, pickedPin.index, e.target.valueAsNumber)}
              aria-label="pin height in metres"
            />
            <span className="lw-muted">m at {p.s[pickedPin.index].toFixed(0)} m</span>
            <button onClick={() => { engine.removePins([coordKey(p.coords[pickedPin.index])]); setPicked(null); }}>Remove pin</button>
          </>
        ) : hover !== null ? (
          <span className="lw-muted">
            {p.s[hover].toFixed(0)} m along · {p.heights[hover].toFixed(1)} m up{p.kind[hover] === 1 ? " · street junction" : ""}
          </span>
        ) : (
          <span className="lw-muted">Drag the line to set a height. Squares are street junctions, bars are roads it crosses.</span>
        )}
        {pins.length > 0 && !pickedPin && <button onClick={() => engine.removePins(pins.map((q) => coordKey(p.coords[q.index])))}>Clear {pins.length} pin{pins.length === 1 ? "" : "s"}</button>}
      </div>
    </div>
  );
}
