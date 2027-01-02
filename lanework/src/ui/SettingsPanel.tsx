// View settings: basemap, "colour roads by" with its legend, heights, and what else is drawn.
import { COLOR_MODES, colorMode, type ColorBy, type Rgb } from "../render/color-by";
import { DEFAULT_PALETTE, NODE_KINDS, laneRgb, type Palette } from "../render/layers";
import type { MapStyleChoice, ViewSettings } from "./settings";

const css = (c: Rgb) => `rgb(${c.join(",")})`;

const LANE_LEGEND: [string, Parameters<typeof laneRgb>[1]][] = [["Driving", "driving"], ["Bus", "bus"], ["Bike", "bike"], ["Parking", "parking"], ["Sidewalk", "sidewalk"], ["Footway / path", "footway"]];

export function Legend({ colorBy, palette = DEFAULT_PALETTE }: { colorBy: ColorBy; palette?: Palette }) {
  const m = colorMode(colorBy);
  const items = m.id === "lanes" ? LANE_LEGEND.map(([label, use]) => ({ label, color: laneRgb(palette, use) })) : m.legend;
  return (
    <div className="lw-legend">
      {items.map((i) => (
        <div key={i.label} className="lw-legend-item">
          <span className="lw-swatch" style={{ background: css(i.color) }} />
          {i.label}
        </div>
      ))}
      {m.note && <div className="lw-muted lw-legend-note">{m.note}</div>}
    </div>
  );
}

export function SettingsPanel({ settings, set, styles }: { settings: ViewSettings; set: (s: Partial<ViewSettings>) => void; styles: MapStyleChoice[] }) {
  const check = (key: "paint" | "paths" | "tunnels" | "nodes" | "pois", label: string, title?: string) => (
    <label className="lw-check" title={title}>
      <input type="checkbox" checked={settings[key]} onChange={(e) => set({ [key]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <div className="lw-settings">
      {styles.length > 1 && (
        <div className="lw-section lw-first">
          <div className="lw-section-title">Basemap</div>
          <div className="lw-row">
            {styles.map((s) => (
              <button key={s.id} className={settings.style === s.id ? "lw-on" : ""} onClick={() => set({ style: s.id })}>
                {s.label}
              </button>
            ))}
          </div>
          {check("pois", "Shop and venue icons")}
        </div>
      )}
      <div className="lw-section">
        <div className="lw-section-title">Colour roads by</div>
        <select value={settings.colorBy} onChange={(e) => set({ colorBy: e.target.value as ColorBy })} aria-label="colour roads by">
          {COLOR_MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <Legend colorBy={settings.colorBy} />
      </div>
      <div className="lw-section">
        <div className="lw-section-title">Heights</div>
        <label className="lw-check">
          <input type="checkbox" checked={settings.heights} onChange={(e) => set({ heights: e.target.checked })} /> Raise bridges and overpasses
        </label>
        <div className="lw-row">
          <span className="lw-label">Scale</span>
          <input
            type="range"
            min={1}
            max={4}
            step={0.5}
            value={settings.heightScale}
            disabled={!settings.heights}
            onChange={(e) => set({ heightScale: Number(e.target.value) })}
            aria-label="height exaggeration"
            className="lw-range"
          />
          <span className="lw-value">{settings.heightScale}×</span>
        </div>
      </div>
      <div className="lw-section">
        <div className="lw-section-title">Show</div>
        {check("paint", "Lane markings")}
        {check("paths", "Footways, paths and steps")}
        {check("tunnels", "Tunnels (see-through)")}
        {check("nodes", "Signals, crossings, stops and bus stops", "the tagged highway nodes of the extract")}
        {settings.nodes && (
          <div className="lw-legend">
            {NODE_KINDS.map((k) => (
              <div key={k.label} className="lw-legend-item">
                <span className="lw-swatch lw-dot" style={{ background: css(k.color) }} />
                {k.label}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
