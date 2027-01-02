// The street style editor: the shared street style (core/streets-style.ts, the streets pipeline's schema) edited live.
// Paint changes redraw the map at once; geometry changes are baked when a city's streets are built, so they are
// marked "rebuild needed" and leave the map as it is.
import { useRef, useState } from "react";
import {
  RENDER_STYLES, STREET_STYLE_PRESETS, defaultStreetStyle, diffStreetStyle, mergeStreetStyle, paintOf, parseStreetStyle,
  type KindPaint, type RenderStyle, type StreetGeometry, type StreetKind, type StreetStyle,
} from "../core/streets-style";
import { download } from "./download";

const GROUPS: [string, StreetKind[]][] = [
  ["Surfaces", ["road", "junction", "bus", "bike", "parking", "sidewalk", "path", "curb", "rail"]],
  ["Markings", ["white", "yellow", "zebra"]],
  ["Structures", ["deck", "pier"]],
];
/** Kinds Lanework draws itself; the rest exist in the city map's streets (intersections, curbs, rails, zebras). */
const DRAWN = new Set<StreetKind>(["road", "bus", "bike", "parking", "sidewalk", "path", "white", "yellow", "deck", "pier"]);
const LABEL: Record<StreetKind, string> = {
  road: "Road", junction: "Junction", bus: "Bus lane", bike: "Bike lane", parking: "Parking", sidewalk: "Sidewalk", path: "Path",
  curb: "Curb", rail: "Rail", white: "White paint", yellow: "Yellow paint", zebra: "Zebra crossing", deck: "Deck", pier: "Pier",
};
const GEOMETRY: [keyof StreetGeometry, string, number][] = [
  ["sidewalkBandM", "Sidewalk band (m)", 0.1],
  ["zebraBarM", "Zebra bar (m)", 0.05],
  ["zebraGapM", "Zebra gap (m)", 0.05],
  ["deckThicknessM", "Deck thickness (m)", 0.1],
  ["pierSpacingM", "Pier spacing (m)", 1],
  ["pierWidthM", "Pier width (m)", 0.1],
  ["pierMinHeightM", "Pier min. height (m)", 0.5],
  ["simplifyM", "Simplify (m)", 0.05],
  ["curbZ", "Curb height (m)", 0.01],
  ["paintZ", "Paint lift (m)", 0.005],
];

export function StyleEditor({ style, base, render, setRender, onChange }: {
  style: StreetStyle;
  /** what "changed" is measured against (the default style) */
  base: StreetStyle;
  render: RenderStyle;
  setRender: (r: RenderStyle) => void;
  onChange: (s: StreetStyle) => void;
}) {
  const [msg, setMsg] = useState<{ text: string; err?: boolean } | null>(null);
  const [geomOpen, setGeomOpen] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const diff = diffStreetStyle(base, style);
  const geometryChanged = !!diff.geometry;

  const setPaint = (kind: StreetKind, p: Partial<KindPaint>) => {
    const cur = (style.paint[render] ?? {}) as Record<string, Partial<KindPaint>>;
    onChange({ ...style, paint: { ...style.paint, [render]: { ...cur, [kind]: { ...cur[kind], ...p } } } as StreetStyle["paint"] });
  };
  const setGeom = (k: keyof StreetGeometry, v: number) => onChange({ ...style, geometry: { ...style.geometry, [k]: v } });

  const importFile = async (f: File) => {
    try {
      const next = parseStreetStyle(await f.text(), defaultStreetStyle());
      onChange(next);
      setMsg({ text: `Loaded "${next.name}" from ${f.name}.` });
    } catch (e) {
      setMsg({ text: (e as Error).message, err: true });
    }
  };
  const slug = style.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "street-style";

  return (
    <div className="lw-style">
      <div className="lw-section lw-first">
        <div className="lw-section-title">Street style</div>
        <div className="lw-row">
          {STREET_STYLE_PRESETS.map((p) => (
            <button key={p.id} className={style.name === (p.override.name ?? "default") ? "lw-on" : ""} onClick={() => onChange(mergeStreetStyle(defaultStreetStyle(), p.override))}>
              {p.label}
            </button>
          ))}
        </div>
        <label className="lw-field">
          Name
          <input value={style.name} onChange={(e) => onChange({ ...style, name: e.target.value })} />
        </label>
        <div className="lw-row" role="tablist" aria-label="paint for render style">
          <span className="lw-muted">Paint for</span>
          {RENDER_STYLES.map((r) => (
            <button key={r} role="tab" aria-selected={render === r} className={render === r ? "lw-on" : ""} onClick={() => setRender(r)}>
              {r[0].toUpperCase() + r.slice(1)}
            </button>
          ))}
        </div>
        {render !== "default" && <div className="lw-muted">Kinds left unset use the Default paint.</div>}
      </div>

      {GROUPS.map(([g, kinds]) => (
        <div className="lw-section" key={g}>
          <div className="lw-section-title">{g}</div>
          <table className="lw-style-table">
            <tbody>
              {kinds.map((k) => {
                const p = paintOf(style, k, render);
                const own = (style.paint[render] as Record<string, Partial<KindPaint>> | undefined)?.[k];
                return (
                  <tr key={k} className={p.visible ? "" : "lw-off"}>
                    <th title={DRAWN.has(k) ? k : `${k}: drawn by the city map's streets, not by Lanework`}>
                      <label className="lw-check">
                        <input type="checkbox" checked={p.visible} onChange={(e) => setPaint(k, { visible: e.target.checked })} aria-label={`show ${k}`} />
                        {LABEL[k]}
                        {!DRAWN.has(k) && <span className="lw-muted"> ·city</span>}
                        {render !== "default" && own && <span className="lw-plus"> •</span>}
                      </label>
                    </th>
                    <td>
                      <input type="color" value={p.fill} onChange={(e) => setPaint(k, { fill: e.target.value })} aria-label={`${k} colour`} />
                    </td>
                    <td>
                      <input
                        type="range" min={0} max={1} step={0.05} value={p.opacity} className="lw-range"
                        onChange={(e) => setPaint(k, { opacity: Number(e.target.value) })} aria-label={`${k} opacity`} title={`opacity ${Math.round(p.opacity * 100)}%`}
                      />
                    </td>
                    <td>
                      <input
                        type="color" value={p.outline?.color ?? "#ffffff"} className={p.outline ? "" : "lw-dim"} title="outline colour"
                        onChange={(e) => setPaint(k, { outline: { color: e.target.value, widthPx: p.outline?.widthPx || 1 } })} aria-label={`${k} outline`}
                      />
                      <input
                        type="number" min={0} max={8} step={0.5} value={p.outline?.widthPx ?? 0} className="lw-num" title="outline width (px)"
                        onChange={(e) => setPaint(k, { outline: Number(e.target.value) > 0 ? { color: p.outline?.color ?? "#ffffff", widthPx: Number(e.target.value) } : undefined })}
                        aria-label={`${k} outline width`}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}

      <div className="lw-section">
        <button className="lw-link lw-section-title" onClick={() => setGeomOpen(!geomOpen)} aria-expanded={geomOpen}>
          {geomOpen ? "▾" : "▸"} Geometry {geometryChanged && <span className="lw-warn">· rebuild needed</span>}
        </button>
        {geomOpen && (
          <>
            <p className="lw-muted">Baked in when a city's streets are built (osm2streets, streets-pack --style). Changing these does not redraw this map: export the style and rebuild.</p>
            <table className="lw-kv">
              <tbody>
                {GEOMETRY.map(([k, label, step]) => (
                  <tr key={k} className={JSON.stringify(style.geometry[k]) !== JSON.stringify(base.geometry[k]) ? "lw-changed" : ""}>
                    <th>{label}</th>
                    <td>
                      <input type="number" min={0} step={step} value={style.geometry[k] as number} onChange={(e) => setGeom(k, Number(e.target.value))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="lw-section-title">Markings</div>
            <table className="lw-kv">
              <tbody>
                {(["centreLine", "laneSeparator"] as const).map((line) => {
                  const m = style.geometry.markings[line];
                  const set = (p: Partial<typeof m>) => onChange({ ...style, geometry: { ...style.geometry, markings: { ...style.geometry.markings, [line]: { ...m, ...p } } } });
                  return (
                    <tr key={line} className={JSON.stringify(m) !== JSON.stringify(base.geometry.markings[line]) ? "lw-changed" : ""}>
                      <th>{line === "centreLine" ? "Centre line" : "Lane separator"}</th>
                      <td>
                        <select value={m.pattern} onChange={(e) => set({ pattern: e.target.value as typeof m.pattern })} aria-label={`${line} pattern`}>
                          {["solid", "dashed", "double-solid", "solid-dashed", "dashed-solid", "none"].map((p) => (
                            <option key={p}>{p}</option>
                          ))}
                        </select>
                        <div className="lw-row">
                          <input type="number" className="lw-num" min={0} step={0.05} value={m.widthM} onChange={(e) => set({ widthM: Number(e.target.value) })} title="width (m)" aria-label={`${line} width`} />
                          <input type="number" className="lw-num" min={0} step={0.5} value={m.dashM ?? 0} onChange={(e) => set({ dashM: Number(e.target.value) })} title="dash (m)" aria-label={`${line} dash`} />
                          <input type="number" className="lw-num" min={0} step={0.5} value={m.gapM ?? 0} onChange={(e) => set({ gapM: Number(e.target.value) })} title="gap (m)" aria-label={`${line} gap`} />
                          <span className="lw-muted">w / dash / gap m</span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                <tr>
                  <th>Turn arrows</th>
                  <td>
                    <select
                      value={style.geometry.markings.arrows.placement}
                      onChange={(e) => onChange({ ...style, geometry: { ...style.geometry, markings: { ...style.geometry.markings, arrows: { ...style.geometry.markings.arrows, placement: e.target.value as "interval" } } } })}
                      aria-label="arrow placement"
                    >
                      <option value="interval">every {style.geometry.markings.arrows.intervalM ?? 20} m</option>
                      <option value="stop-line">at the stop line</option>
                      <option value="none">none</option>
                    </select>
                  </td>
                </tr>
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="lw-section">
        <div className="lw-export">
          <button onClick={() => download(`${slug}.json`, JSON.stringify(diff, null, 2), "application/json")} title="only what differs from the default: a city's override file">
            Save as override
          </button>
          <button onClick={() => download(`${slug}.full.json`, JSON.stringify(style, null, 2), "application/json")} title="every value">
            Save full style
          </button>
          <button onClick={() => file.current?.click()}>Load…</button>
          <button className="lw-danger" disabled={!Object.keys(diff).length} onClick={() => onChange(defaultStreetStyle())}>
            Reset
          </button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])} />
        </div>
        {msg && <div className={`lw-status ${msg.err ? "lw-err" : ""}`}>{msg.text}</div>}
        <p className="lw-muted">The same file styles the city map's streets and the streets pipeline (streets-style.json).</p>
      </div>
    </div>
  );
}
