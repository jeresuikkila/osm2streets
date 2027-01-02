// The selected road across, left to right looking along its direction: one box per lane, sized by its width. Click a
// lane to edit it; the side columns switch the kerb-side features; +/- add or remove driving lanes per direction.
import { useState } from "react";
import {
  addLane, removeLane, setBusLane, setBusway, setCycleway, setParking, setSidewalk, setTurn, toggleCentreTurn, type TagChanges,
} from "../core/lane-ops";
import { laneCounts } from "../core/lanes";
import { sideValue } from "../core/tags";
import type { DriveSide, Lane, Side, Tags } from "../core/types";
import { DEFAULT_PALETTE, laneRgb, type Palette } from "../render/layers";

export type Edit = (label: string, changes: (tags: Tags) => TagChanges) => void;

const TURN_ORDER = ["reverse", "sharp_left", "left", "slight_left", "through", "slight_right", "right", "sharp_right", "merge_to_left", "merge_to_right"];
const TURN_GLYPH: Record<string, string> = {
  reverse: "↶", sharp_left: "↰", left: "↰", slight_left: "↖", through: "↑", slight_right: "↗", right: "↱", sharp_right: "↱",
  merge_to_left: "⇖", merge_to_right: "⇗",
};
const TURN_CHOICES = ["left", "slight_left", "through", "slight_right", "right", "reverse"];

const LABEL: Record<Lane["use"], string> = {
  driving: "Lane", turn: "Turn", bus: "Bus", bike: "Bike", parking: "Parking", sidewalk: "Sidewalk", shoulder: "Shoulder",
  footway: "Footway", path: "Path", steps: "Steps",
};

function glyphs(turn: string): string {
  if (!turn || turn === "none") return "";
  return turn
    .split(";")
    .sort((a, b) => TURN_ORDER.indexOf(a) - TURN_ORDER.indexOf(b))
    .map((t) => TURN_GLYPH[t] ?? "?")
    .join("");
}

const isDriving = (l: Lane) => (l.use === "driving" || l.use === "bus") && (l.dir === "forward" || l.dir === "backward");

/** A driving lane's place in its direction's travel-order list (what the per-lane tags index). */
export function travelIndex(lanes: Lane[], i: number): { dir: "forward" | "backward"; index: number } | null {
  const l = lanes[i];
  if (!isDriving(l)) return null;
  const same = lanes.map((x, k) => (isDriving(x) && x.dir === l.dir ? k : -1)).filter((k) => k >= 0);
  const pos = same.indexOf(i);
  return { dir: l.dir as "forward" | "backward", index: l.dir === "forward" ? pos : same.length - 1 - pos };
}

function sideOf(lanes: Lane[], i: number): Side {
  const first = lanes.findIndex((l) => l.use === "driving" || l.use === "bus" || l.use === "turn");
  return first >= 0 && i < first ? "left" : "right";
}

export function CrossSection({ tags, lanes, driveSide, edit, palette = DEFAULT_PALETTE }: { tags: Tags; lanes: Lane[]; driveSide: DriveSide; edit: Edit; palette?: Palette }) {
  const [picked, setPicked] = useState<number | null>(null);
  const total = lanes.reduce((s, l) => s + l.width, 0);
  const counts = laneCounts(tags);
  const isRoad = !!lanes.find((l) => l.use === "driving" || l.use === "bus" || l.use === "turn");
  const sel = picked !== null && picked < lanes.length ? picked : null;
  const lane = sel !== null ? lanes[sel] : null;
  const ti = sel !== null ? travelIndex(lanes, sel) : null;
  const leftDir: "forward" | "backward" = driveSide === 1 ? "backward" : "forward";
  const rightDir: "forward" | "backward" = driveSide === 1 ? "forward" : "backward";
  const dirCount = (d: "forward" | "backward") => (d === "forward" ? counts.forward : counts.backward);

  const sideCol = (side: Side) => {
    const sidewalk = (() => {
      const sv = sideValue(tags, "sidewalk", side);
      if (sv !== undefined) return sv === "yes";
      return tags.sidewalk === "both" || tags.sidewalk === "yes" || tags.sidewalk === side;
    })();
    const cycle = sideValue(tags, "cycleway", side) ?? (tags.cycleway && (counts.oneway === 0 || side === (driveSide === 1 ? "right" : "left")) ? tags.cycleway : "no");
    const parking = sideValue(tags, "parking", side) ?? (sideValue(tags, "parking:lane", side) ? "lane" : "no");
    const bus = (sideValue(tags, "busway", side) ?? (tags.busway === "lane" ? "lane" : "no")) === "lane";
    const next = <T extends string>(list: readonly T[], cur: string) => list[(Math.max(0, list.indexOf(cur as T)) + 1) % list.length];
    return (
      <div className="lw-xs-side">
        <button className={sidewalk ? "lw-on" : ""} onClick={() => edit(`Sidewalk ${side}`, (t) => setSidewalk(t, side, !sidewalk))} title="sidewalk">
          Sidewalk
        </button>
        <button className={parking !== "no" ? "lw-on" : ""} onClick={() => edit(`Parking ${side}`, (t) => setParking(t, side, next(["no", "lane", "street_side", "half_on_kerb"], parking)))} title={`parking:${side}=${parking}`}>
          Parking{parking !== "no" && parking !== "lane" ? ` (${parking.replace(/_/g, " ")})` : ""}
        </button>
        <button className={cycle !== "no" ? "lw-on" : ""} onClick={() => edit(`Cycleway ${side}`, (t) => setCycleway(t, side, next(["no", "lane", "track"], cycle)))} title={`cycleway:${side}=${cycle}`}>
          Bike{cycle !== "no" && cycle !== "lane" ? ` (${cycle})` : ""}
        </button>
        <button className={bus ? "lw-on" : ""} onClick={() => edit(`Bus lane ${side}`, (t) => setBusway(t, side, !bus))} title={`busway:${side}`}>
          Bus lane
        </button>
      </div>
    );
  };

  const plusMinus = (dir: "forward" | "backward") => (
    <div className="lw-xs-pm" title={`lanes:${dir}`}>
      <button onClick={() => edit(`Remove ${dir} lane`, (t) => removeLane(t, dir, driveSide))} disabled={dirCount(dir) === 0} aria-label={`remove a ${dir} lane`}>
        −
      </button>
      <span>
        {dirCount(dir)} {dir === "forward" ? "▲" : "▼"}
      </span>
      <button onClick={() => edit(`Add ${dir} lane`, (t) => addLane(t, dir, driveSide))} aria-label={`add a ${dir} lane`}>
        +
      </button>
    </div>
  );

  return (
    <div className="lw-xs">
      <div className="lw-xs-head">
        <span>Cross-section, looking along the way ▲</span>
        <span>{total.toFixed(1)} m</span>
      </div>
      <div className="lw-xs-strip" role="list">
        {lanes.map((l, i) => {
          const c = laneRgb(palette, l.use);
          const light = c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114 > 150;
          return (
            <button
              key={i}
              role="listitem"
              className={`lw-xs-lane ${l.source === "default" ? "lw-guessed" : ""} ${sel === i ? "lw-picked" : ""}`}
              style={{ flexGrow: l.width, background: `rgb(${c.join(",")})`, color: light ? "#222" : "#fff" }}
              onClick={() => setPicked(sel === i ? null : i)}
              title={`${LABEL[l.use]}${l.variant ? ` (${l.variant})` : ""}, ${l.dir}, ${l.width.toFixed(1)} m${l.source === "default" ? ", not tagged (default)" : ""}`}
            >
              <span className="lw-xs-arrow" style={{ transform: l.dir === "backward" ? "rotate(180deg)" : undefined }}>
                {glyphs(l.turn) || (l.dir === "forward" ? "↑" : l.dir === "backward" ? "↑" : l.dir === "both" ? "↕" : "")}
              </span>
              <span className="lw-xs-name">{LABEL[l.use]}</span>
              <span className="lw-xs-w">{l.width.toFixed(1)}</span>
            </button>
          );
        })}
      </div>
      {isRoad && (
        <div className="lw-xs-controls">
          {sideCol("left")}
          <div className="lw-xs-mid">
            {counts.oneway === 0 && plusMinus(leftDir)}
            {counts.oneway === 0 && (
              <button className={counts.bothWays ? "lw-on" : ""} onClick={() => edit("Centre turn lane", toggleCentreTurn)} title="lanes:both_ways">
                Centre turn
              </button>
            )}
            {counts.oneway === 0 ? plusMinus(rightDir) : plusMinus(counts.oneway === 1 ? "forward" : "backward")}
          </div>
          {sideCol("right")}
        </div>
      )}
      {lane && (
        <div className="lw-xs-lanepanel">
          <div className="lw-xs-lanetitle">
            {LABEL[lane.use]} {lane.dir !== "both" && lane.dir !== "none" ? `(${lane.dir})` : ""} · {lane.width.toFixed(2)} m{lane.source === "default" ? " · default, not tagged" : ""}
          </div>
          {ti && (
            <>
              <div className="lw-row">
                <span className="lw-label">Use</span>
                <button className={lane.use === "driving" ? "lw-on" : ""} onClick={() => edit("General lane", (t) => setBusLane(t, ti.dir, ti.index, false))}>
                  General
                </button>
                <button className={lane.use === "bus" ? "lw-on" : ""} onClick={() => edit("Bus lane", (t) => setBusLane(t, ti.dir, ti.index, true))}>
                  Bus
                </button>
              </div>
              <div className="lw-row">
                <span className="lw-label">Turns</span>
                {TURN_CHOICES.map((t) => {
                  const cur = lane.turn && lane.turn !== "none" ? lane.turn.split(";") : [];
                  const on = cur.includes(t);
                  const nextTurn = (on ? cur.filter((x) => x !== t) : [...cur, t]).sort((a, b) => TURN_ORDER.indexOf(a) - TURN_ORDER.indexOf(b)).join(";");
                  return (
                    <button key={t} className={on ? "lw-on" : ""} title={t} onClick={() => edit(`Turn ${t}`, (tg) => setTurn(tg, ti.dir, ti.index, nextTurn))}>
                      {TURN_GLYPH[t]}
                    </button>
                  );
                })}
              </div>
              <div className="lw-row">
                <button onClick={() => { edit(`Remove ${ti.dir} lane`, (t) => removeLane(t, ti.dir, driveSide, ti.index)); setPicked(null); }}>Remove this lane</button>
                <button onClick={() => edit(`Add ${ti.dir} lane`, (t) => addLane(t, ti.dir, driveSide, ti.index))}>Add a lane left of it</button>
              </div>
            </>
          )}
          {!ti && (lane.use === "parking" || lane.use === "bike" || lane.use === "sidewalk" || lane.use === "shoulder") && (
            <div className="lw-row lw-muted">On the {sideOf(lanes, sel!)} side: switch it with the buttons above.</div>
          )}
        </div>
      )}
    </div>
  );
}
