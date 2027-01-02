// The view settings: what the map shows and how roads are coloured. Kept per browser.
import type { ColorBy } from "../render/color-by";

export interface MapStyleChoice {
  id: string;
  label: string;
  url: string;
}

export interface ViewSettings {
  /** id of one of the host's map styles */
  style: string;
  colorBy: ColorBy;
  heights: boolean;
  /** height exaggeration, 1 = true heights */
  heightScale: number;
  paint: boolean;
  paths: boolean;
  tunnels: boolean;
  nodes: boolean;
  /** the basemap's shop and venue icons */
  pois: boolean;
}

export const DEFAULT_SETTINGS: ViewSettings = {
  style: "",
  colorBy: "lanes",
  heights: true,
  heightScale: 1,
  paint: true,
  paths: true,
  tunnels: true,
  nodes: true,
  pois: false,
};

const KEY = "lanework:settings";

export function readSettings(): ViewSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<ViewSettings>) };
  } catch {
    /* blocked storage: defaults */
  }
  return { ...DEFAULT_SETTINGS };
}

export function writeSettings(s: ViewSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}
