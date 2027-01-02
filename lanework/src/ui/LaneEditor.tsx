// The editor: a tilted MapLibre map with every loaded road as lanes in 3D (deck.gl, interleaved), the selected road's
// cross-section, heights and tags beside it, and the change set with its exports. The host hands in a data source and
// a basemap style; everything else is here (ARCHITECTURE.md).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AttributionControl, Map as MapGL, NavigationControl, useControl, type MapLayerMouseEvent, type MapRef } from "react-map-gl/maplibre";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import { LineLayer, ScatterplotLayer } from "@deck.gl/layers";
import type { Layer } from "@deck.gl/core";
import { cycleOneway, shiftLayer, toggleBridge, toggleTunnel, addLane, removeLane, type TagChanges } from "../core/lane-ops";
import { lanesOf } from "../core/lanes";
import { coordKey, deckHeight, levelOf } from "../core/heights";
import type { HeightPin } from "../core/elevation";
import { validate } from "../core/validate";
import { scanFindings, wayFindings, type Finding, type ScannedWay } from "../core/issues";
import type { ToolEnv } from "../llm/tools";
import type { DriveSide, LonLat, Tags } from "../core/types";
import { driveSideAt } from "../core/side";
import type { DataSource } from "../data/source";
import { colorMode } from "../render/color-by";
import { editorLayers, paletteOf } from "../render/layers";
import { defaultStreetStyle, diffStreetStyle, mergeStreetStyle, validateStreetStyle, type RenderStyle, type StreetStyle, type StreetStyleOverride } from "../core/streets-style";
import { StyleEditor } from "./StyleEditor";
import { ExportPanel } from "./ExportPanel";
import { CrossSection } from "./CrossSection";
import { TagTable } from "./TagTable";
import { ProfileEditor } from "./ProfileEditor";
import { JunctionPanel } from "./JunctionPanel";
import { HistoryPanel } from "./HistoryPanel";
import { IssuesPanel, type IssueScope, type ScanState } from "./IssuesPanel";
import { AssistantPanel, type AssistantConfig } from "./AssistantPanel";
import { ChangesPanel } from "./ChangesPanel";
import { NodeDetails, RoadDetails } from "./RoadDetails";
import { Legend, SettingsPanel } from "./SettingsPanel";
import { readSettings, writeSettings, type MapStyleChoice, type ViewSettings } from "./settings";
import { webOf, type OsmConfig } from "./osm-auth";
import { EditorEngine, MIN_LOAD_ZOOM } from "./engine";
import { useProjectSync, type ProjectsConfig } from "./projects";
import { ProjectName, ProjectsDialog, SaveBadge, SharePopover, StatusPill } from "./ProjectBar";
import { Icon, type IconName } from "./icons";
import "./lanework.css";

export interface LaneEditorView {
  longitude: number;
  latitude: number;
  zoom: number;
  pitch?: number;
  bearing?: number;
}

export interface LaneEditorProps {
  source: DataSource;
  /** the basemap style URL (the first of `mapStyles` when those are given) */
  mapStyle: string;
  /** basemaps to choose from in the View settings */
  mapStyles?: MapStyleChoice[];
  /** where uploads go; left out: no upload section */
  osm?: OsmConfig;
  /** where the road details read the current version of a way (default the live OSM API) */
  liveApi?: string;
  /** the street style to start from (a city's); the user's edits are kept on top of it per browser */
  streetStyle?: StreetStyle;
  initialView: LaneEditorView;
  /** traffic keeps right (1) or left (-1); from the initial view when left out */
  driveSide?: DriveSide;
  /** localStorage key for the draft; null keeps no draft */
  draftKey?: string | null;
  onViewChange?: (v: LaneEditorView) => void;
  /** way ids to select on load (deep links) */
  initialSelection?: number[];
  onSelectionChange?: (ids: number[]) => void;
  /** extra controls for the toolbar (the host's city picker) */
  toolbar?: ReactNode;
  /** hide the panels (screenshots) */
  chromeless?: boolean;
  /** hide the basemap's POI icons (default: the View setting, off) */
  hidePois?: boolean;
  /** the assistant: the host's model access (signed-in users); left out: no assistant */
  assistant?: AssistantConfig;
  /** what the data is, in a few words, for the assistant ("OpenStreetMap extract of New York") */
  place?: string;
  /** saved projects (the host's store); left out: the draft stays in this browser only */
  projects?: ProjectsConfig;
  /** window.__lanework for browser tests */
  debugGlobal?: boolean;
}

const STYLE_KEY = "lanework:street-style";

function readStyleOverride(): StreetStyleOverride | null {
  try {
    const raw = localStorage.getItem(STYLE_KEY);
    const o = raw ? (JSON.parse(raw) as StreetStyleOverride) : null;
    return o && !validateStreetStyle(o).length ? o : null;
  } catch {
    return null;
  }
}

function writeStyleOverride(o: StreetStyleOverride) {
  try {
    if (Object.keys(o).length) localStorage.setItem(STYLE_KEY, JSON.stringify(o));
    else localStorage.removeItem(STYLE_KEY);
  } catch {
    /* ignore */
  }
}

function DeckOverlay({ onOverlay, ...props }: MapboxOverlayProps & { onOverlay?: (o: MapboxOverlay) => void }) {
  const overlay = useControl<MapboxOverlay>(() => new MapboxOverlay(props));
  overlay.setProps(props);
  useEffect(() => {
    onOverlay?.(overlay);
  }, [overlay, onOverlay]);
  return null;
}

type Tool = "select" | "height";
type Picked = { way: number | null; node: number | null; junction: string | null; pin: HeightPin | null; finding: Finding | null };
const NOTHING: Picked = { way: null, node: null, junction: null, pin: null, finding: null };

const FINDING_RGB: Record<Finding["level"], [number, number, number, number]> = { error: [214, 48, 36, 255], warning: [226, 148, 12, 255], info: [112, 124, 142, 235] };

function useNarrow(): boolean {
  const q = "(max-width: 640px)";
  const [narrow, setNarrow] = useState(() => typeof matchMedia === "function" && matchMedia(q).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(q);
    const on = () => setNarrow(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return narrow;
}

/** "motorway_link" -> "motorway link" */
const roadWord = (highway: string | undefined) => (highway ?? "road").replace(/_/g, " ");

/** A tagged node in a word or two: what its dot stands for. */
function nodeTitle(tags: Record<string, string>): string {
  if (tags.name) return tags.name;
  if (tags.highway === "traffic_signals") return "Traffic signals";
  if (tags.highway === "crossing") return tags.crossing === "traffic_signals" ? "Crossing with signals" : "Crossing";
  if (tags.highway === "stop") return "Stop sign";
  if (tags.highway === "give_way") return "Give way";
  if (tags.highway === "bus_stop") return "Bus stop";
  return (tags.highway ?? tags.railway ?? tags.crossing ?? "Node").replace(/_/g, " ");
}

const SHORTCUTS: [string, string][] = [
  ["Click / Shift-click", "select a road or a junction / add a road to the selection"],
  ["V  H", "the Select tool / the Height tool"],
  ["Height tool: drag a road", "pull that point up or down (a height pin)"],
  ["Drag a pin", "move it; Delete removes the pins of the selection"],
  ["Right-drag or Ctrl-drag", "orbit and tilt"],
  ["]  [", "add / remove a forward lane"],
  ["Shift+]  Shift+[", "add / remove a backward lane"],
  ["PageUp  PageDown", "raise / lower one layer"],
  ["B  T", "bridge / tunnel"],
  ["O", "two-way → oneway → reversed"],
  ["N  Shift+N", "go to the next / previous problem"],
  ["F", "frame the selection"],
  ["Ctrl+Z  Ctrl+Shift+Z", "undo / redo"],
  ["/", "find a street"],
  ["Esc", "clear the selection"],
];

/** Findings by level, then by distance from a point (left out: as they are). */
function nearestFirst(list: Finding[], from?: LonLat): Finding[] {
  const rank = { error: 0, warning: 1, info: 2 };
  if (!from) return list.sort((x, y) => rank[x.level] - rank[y.level]);
  const k = Math.cos((from[1] * Math.PI) / 180) ** 2;
  const d = (f: Finding) => (f.at[0] - from[0]) ** 2 * k + (f.at[1] - from[1]) ** 2;
  return list
    .map((f) => [f, d(f)] as const)
    .sort((x, y) => rank[x[0].level] - rank[y[0].level] || x[1] - y[1])
    .map(([f]) => f);
}

export function LaneEditor(props: LaneEditorProps) {
  const { source, mapStyle, initialView } = props;
  const driveSide = props.driveSide ?? driveSideAt(initialView.longitude, initialView.latitude);
  const engineRef = useRef<EditorEngine | null>(null);
  const sync = useProjectSync(props.projects, props.draftKey === undefined ? `lanework:draft:${source.id}` : props.draftKey, engineRef);
  const engine = useMemo(() => new EditorEngine(source, driveSide, sync.draftStore), [source, driveSide, sync.draftStore]);
  engineRef.current = engine;
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [selection, setSelectionState] = useState<number[]>(props.initialSelection ?? []);
  const [zoom, setZoom] = useState(initialView.zoom);
  const [beforeId, setBeforeId] = useState<string | undefined>();
  const [panel, setPanel] = useState<"road" | "changes" | "help" | "view" | "style" | "export" | "history" | "issues" | "assistant">("road");
  const [allFindings, setAllFindings] = useState<Finding[]>([]);
  const [currentIssue, setCurrentIssue] = useState<string | null>(null);
  // the Issues panel's *Whole area*: every road of the source read once (source.scan), its findings kept with the
  // edits applied
  const [issueScope, setIssueScope] = useState<IssueScope>("here");
  const [scan, setScan] = useState<ScanState & { list?: ScannedWay[]; from?: LonLat }>({ state: "idle" });
  const [ask, setAsk] = useState<string | null>(null);
  const ignoredKey = `lanework:not-a-problem:${source.id}`;
  const [ignored, setIgnoredState] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(ignoredKey) ?? "[]") as string[]);
    } catch {
      return new Set();
    }
  });
  const setIgnored = useCallback(
    (next: Set<string>) => {
      setIgnoredState(next);
      try {
        if (next.size) localStorage.setItem(ignoredKey, JSON.stringify([...next]));
        else localStorage.removeItem(ignoredKey);
      } catch {
        /* ignore */
      }
    },
    [ignoredKey],
  );
  const [tool, setTool] = useState<Tool>("select");
  const [junctionKey, setJunctionKey] = useState<string | null>(null);
  const [hoverJunction, setHoverJunction] = useState<string | null>(null);
  const [ghost, setGhost] = useState<{ way: number; index: number } | null>(null);
  const [marker, setMarker] = useState<{ lon: number; lat: number; z: number } | null>(null);
  const [chip, setChip] = useState<{ x: number; y: number; z: number } | null>(null);
  const [sheetOpen, setSheetOpen] = useState(true);
  const narrow = useNarrow();
  const baseStyle = useMemo(() => props.streetStyle ?? defaultStreetStyle(), [props.streetStyle]);
  const [streetStyle, setStreetStyleState] = useState<StreetStyle>(() => mergeStreetStyle(baseStyle, readStyleOverride()));
  const [render, setRender] = useState<RenderStyle>("default");
  const setStreetStyle = useCallback(
    (s: StreetStyle) => {
      setStreetStyleState(s);
      writeStyleOverride(diffStreetStyle(baseStyle, s));
    },
    [baseStyle],
  );
  const palette = useMemo(() => paletteOf(streetStyle, render), [streetStyle, render]);
  const [roadTab, setRoadTab] = useState<"lanes" | "profile" | "details">("lanes");
  const [selectedNode, setSelectedNode] = useState<number | null>(null);
  const [hoverNode, setHoverNode] = useState<number | null>(null);
  // the start tips, until dismissed once in this browser
  const [started, setStartedState] = useState(() => {
    try {
      return localStorage.getItem("lanework:started") === "1";
    } catch {
      return false;
    }
  });
  const setStarted = useCallback((v: boolean) => {
    setStartedState(v);
    try {
      if (v) localStorage.setItem("lanework:started", "1");
      else localStorage.removeItem("lanework:started");
    } catch {
      /* private mode: the tips come back next time */
    }
  }, []);
  const [settings, setSettingsState] = useState<ViewSettings>(readSettings);
  const setSettings = useCallback((p: Partial<ViewSettings>) => {
    setSettingsState((s) => {
      const n = { ...s, ...p };
      writeSettings(n);
      return n;
    });
  }, []);
  const styles = props.mapStyles?.length ? props.mapStyles : [{ id: "default", label: "Default", url: mapStyle }];
  const style = styles.find((s) => s.id === settings.style) ?? styles[0];
  const liveApi = props.liveApi ?? "https://api.openstreetmap.org";
  const liveWeb = webOf({ api: liveApi });
  const [search, setSearch] = useState("");
  const mapRef = useRef<MapRef>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const onOverlay = useCallback((o: MapboxOverlay) => {
    overlayRef.current = o;
  }, []);
  const selectionChange = useRef(props.onSelectionChange);
  selectionChange.current = props.onSelectionChange;

  const setSelection = useCallback((ids: number[]) => {
    setSelectionState(ids);
    if (ids.length) {
      setSelectedNode(null);
      setJunctionKey(null);
      setSheetOpen(true);
    }
    selectionChange.current?.(ids);
  }, []);
  const heightK = settings.heights ? settings.heightScale : 0;

  /** A point of the model on the screen: deck's own viewport (it knows heights), else the map's (ground only). */
  const project = useCallback((p: [number, number, number]): [number, number] | null => {
    const deck = (overlayRef.current as unknown as { _deck?: { getViewports?: () => { project: (q: number[]) => number[] }[] } } | null)?._deck;
    const vp = deck?.getViewports?.()[0];
    if (vp) {
      const q = vp.project(p);
      return [q[0], q[1]];
    }
    const m = mapRef.current?.getMap();
    if (!m) return null;
    const q = m.project([p[0], p[1]]);
    return [q.x, q.y];
  }, []);

  /** The profile sample of a way nearest a point of the screen. */
  const sampleNear = useCallback(
    (way: number, x: number, y: number): number => {
      const p = engine.profile(way);
      if (!p) return -1;
      let best = -1;
      let bd = Infinity;
      for (let i = 0; i < p.coords.length; i++) {
        const q = project([p.coords[i][0], p.coords[i][1], p.heights[i] * heightK]);
        if (!q) continue;
        const d = Math.hypot(q[0] - x, q[1] - y);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      return best;
    },
    [engine, project, heightK],
  );

  useEffect(() => {
    const off = engine.onUpdate(() => setTick((t) => t + 1));
    return () => {
      off();
      engine.dispose();
    };
  }, [engine]);

  // heights, paths and tunnels are the engine's (they change meshes); colours and paint are the layers'
  useEffect(() => {
    engine.setDisplay({ heightScale: settings.heights ? settings.heightScale : 0, paths: settings.paths, tunnels: settings.tunnels });
  }, [engine, settings.heights, settings.heightScale, settings.paths, settings.tunnels]);

  useEffect(() => {
    if (!props.debugGlobal) return;
    (window as unknown as { __lanework?: unknown }).__lanework = { engine, map: () => mapRef.current?.getMap(), overlay: () => overlayRef.current };
  }, [engine, props.debugGlobal]);

  const updateView = useCallback(() => {
    const m = mapRef.current?.getMap();
    if (!m) return;
    const b = m.getBounds();
    engine.setView([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], m.getZoom());
    setZoom(m.getZoom());
    const c = m.getCenter();
    const v = { longitude: c.lng, latitude: c.lat, zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing() };
    props.onViewChange?.(v);
    sync.noteView(v);
  }, [engine, props, sync]);

  const hidePois = props.hidePois ?? !settings.pois;
  const hidePoisRef = useRef(hidePois);
  hidePoisRef.current = hidePois;
  const styleLayers = useCallback(() => {
    const m = mapRef.current?.getMap();
    let layers: ReturnType<NonNullable<typeof m>["getStyle"]>["layers"] = [];
    try {
      layers = m?.getStyle()?.layers ?? [];
    } catch {
      return; // no style yet: style.load calls this again
    }
    if (!m || !layers.length) return;
    // roads go under the basemap's labels, so street names stay readable
    setBeforeId(layers.find((l) => l.type === "symbol")?.id);
    // an editor of roads keeps the street names and may drop the shop and venue icons (Protomaps / OpenMapTiles "pois")
    for (const l of layers)
      if (l.type === "symbol" && /^pois?$|^poi_/.test(String((l as { "source-layer"?: string })["source-layer"] ?? "")))
        m.setLayoutProperty(l.id, "visibility", hidePoisRef.current ? "none" : "visible");
  }, []);
  useEffect(() => styleLayers(), [hidePois, styleLayers]);

  const onLoad = useCallback(() => {
    const m = mapRef.current?.getMap();
    if (!m) return;
    styleLayers();
    // a basemap switch (View settings) loads a new style: find its first label layer again
    m.on("style.load", styleLayers);
    updateView();
  }, [updateView, styleLayers]);

  // on a phone the panel is a sheet over the lower half of the map: the camera works in what is left above it (map
  // padding, which fitBounds adds its own padding to)
  useEffect(() => {
    const m = mapRef.current?.getMap();
    if (!m) return;
    // and below the top bar and the tool rail
    const bottom = narrow && sheetOpen && !props.chromeless ? Math.round(m.getContainer().clientHeight * 0.48) : 0;
    const top = narrow && !props.chromeless ? 150 : 0;
    const pad = m.getPadding();
    if ((pad.bottom ?? 0) !== bottom || (pad.top ?? 0) !== top) m.easeTo({ padding: { top, left: 0, right: 0, bottom }, duration: 250 });
    // the credits start folded on a small screen (the "i" opens them)
    if (narrow) m.getContainer().querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
  }, [narrow, sheetOpen, props.chromeless, beforeId]);

  // ---- layers (rebuilt on engine updates, hover and selection only)
  const hiddenVersion = engine.hiddenVersion;
  const hidden = useMemo(() => engine.hiddenIds(), [engine, hiddenVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const hiddenNodes = useMemo(() => engine.hiddenNodeKeys(), [engine, hiddenVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const arrowsOn = zoom >= 16.6;
  const mode = colorMode(settings.colorBy);
  const colorOf = useMemo(() => {
    if (mode.id === "lanes") return undefined;
    return (way: number) => {
      const t = engine.session.tagsOf(way);
      return t ? mode.colorOf(t) : null;
    };
  }, [engine, mode]);
  // the problems in the loaded roads, found a moment after the last change (never per frame)
  useEffect(() => {
    const t = setTimeout(() => setAllFindings(engine.findings()), 250);
    return () => clearTimeout(t);
  }, [engine, tick]);
  const scanAbort = useRef<AbortController | null>(null);
  useEffect(() => () => scanAbort.current?.abort(), [source]);
  useEffect(() => setScan({ state: "idle" }), [source]);
  const runScan = useCallback(() => {
    if (!source.scan) return;
    scanAbort.current?.abort();
    const ac = new AbortController();
    scanAbort.current = ac;
    const t0 = performance.now();
    setScan({ state: "running" });
    source.scan(ac.signal).then(
      (list) => {
        if (ac.signal.aborted) return;
        const c = mapRef.current?.getMap().getCenter();
        setScan({ state: "done", list, ways: list.length, seconds: (performance.now() - t0) / 1000, from: c ? [c.lng, c.lat] : undefined });
      },
      (e: Error) => !ac.signal.aborted && setScan({ state: "error", error: e.message }),
    );
  }, [source]);
  // the findings of the scanned tags, once per scan; the edited roads are checked again on every change
  // nearest the camera first (where it was when the check finished), the most serious kinds first
  const scanBase = useMemo(() => (scan.list ? nearestFirst(scanFindings(scan.list), scan.from) : []), [scan.list, scan.from]);
  const areaFindings = useMemo(() => {
    if (!scan.list) return [];
    const edited = engine.currentDraft().ways;
    if (!edited.length) return scanBase;
    const mine = new Map(edited.map((w) => [w.id, w.tags]));
    const at = new Map<number, LonLat>();
    for (const w of scan.list) if (mine.has(w.id)) at.set(w.id, w.at);
    const out = scanBase.filter((f) => !mine.has(f.way));
    for (const [id, p] of at) out.push(...wayFindings(id, mine.get(id)!, p));
    return nearestFirst(out, scan.from);
  }, [scan.list, scan.from, scanBase, engine, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownFindings = issueScope === "all" && scan.state === "done" ? areaFindings : allFindings;
  const findings = useMemo(() => (ignored.size ? shownFindings.filter((f) => !ignored.has(f.id)) : shownFindings), [shownFindings, ignored]);
  const findingsRef = useRef(findings);
  findingsRef.current = findings;
  // the editor's own marks: every height pin on its stem, the point the Height tool would grab, the profile's cursor
  const overlays = useMemo(() => {
    const out: Layer[] = [];
    const top = { depthCompare: "always", depthWriteEnabled: false } as const;
    const pins = engine.session.pinList();
    const active = new Set(selection);
    if (pins.length) {
      out.push(new LineLayer<HeightPin>({ id: "lw-pin-stems", data: pins, getSourcePosition: (d: HeightPin) => [d.lon, d.lat, 0], getTargetPosition: (d: HeightPin) => [d.lon, d.lat, d.z * heightK], getColor: [24, 132, 255, 210], getWidth: 2, widthUnits: "pixels", parameters: top } as never));
      out.push(new ScatterplotLayer<HeightPin>({
        id: "lw-pins", data: pins, getPosition: (d: HeightPin) => [d.lon, d.lat, d.z * heightK], getRadius: (d: HeightPin) => (active.has(d.way) ? 7.5 : 5.5), radiusUnits: "pixels",
        getFillColor: [24, 132, 255, 255], stroked: true, getLineColor: [255, 255, 255, 255], getLineWidth: 2.5, lineWidthUnits: "pixels", pickable: true, billboard: true,
        updateTriggers: { getRadius: selection.join(), getPosition: heightK, getTargetPosition: heightK }, parameters: top,
      } as never));
    }
    const dots: { p: [number, number, number]; kind: number }[] = [];
    const g = ghost ? engine.profile(ghost.way) : undefined;
    if (ghost && g?.coords[ghost.index]) dots.push({ p: [g.coords[ghost.index][0], g.coords[ghost.index][1], g.heights[ghost.index] * heightK], kind: 0 });
    if (marker) dots.push({ p: [marker.lon, marker.lat, marker.z * heightK], kind: 1 });
    if (dots.length)
      out.push(new ScatterplotLayer({
        id: "lw-ghost", data: dots, getPosition: (d: { p: number[] }) => d.p, getRadius: 7, radiusUnits: "pixels", getFillColor: [255, 255, 255, 235], stroked: true,
        getLineColor: [24, 132, 255, 255], getLineWidth: 3, lineWidthUnits: "pixels", billboard: true, parameters: top,
      } as never));
    // what is known to be wrong, as marks on the map: the serious ones always, the "to check" ones with the list open
    const marks = panel === "issues" ? findings : findings.filter((f) => f.level !== "info");
    if (marks.length) {
      // a soft halo under a ringed dot: unlike the small dots of signals and crossings, it reads as "look here"
      out.push(new ScatterplotLayer<Finding>({
        id: "lw-issue-halo", data: marks.filter((f) => f.level !== "info"), getPosition: (d: Finding) => [d.at[0], d.at[1], 0], getRadius: (d: Finding) => (d.id === currentIssue ? 22 : 13), radiusUnits: "pixels",
        getFillColor: (d: Finding) => [FINDING_RGB[d.level][0], FINDING_RGB[d.level][1], FINDING_RGB[d.level][2], d.id === currentIssue ? 90 : 60], billboard: true, updateTriggers: { getRadius: currentIssue, getFillColor: currentIssue }, parameters: top,
      } as never));
      out.push(new ScatterplotLayer<Finding>({
        id: "lw-issues", data: marks, getPosition: (d: Finding) => [d.at[0], d.at[1], 0], getRadius: (d: Finding) => (d.id === currentIssue ? 9 : d.level === "info" ? 4.5 : 6.5), radiusUnits: "pixels",
        getFillColor: (d: Finding) => FINDING_RGB[d.level], stroked: true, getLineColor: [255, 255, 255, 255], getLineWidth: (d: Finding) => (d.id === currentIssue ? 3.5 : 2.5), lineWidthUnits: "pixels",
        pickable: true, billboard: true, updateTriggers: { getRadius: currentIssue, getLineWidth: currentIssue }, parameters: top,
      } as never));
    }
    return out;
  }, [engine, tick, selection, ghost, marker, heightK, findings, currentIssue, panel]); // eslint-disable-line react-hooks/exhaustive-deps

  const layers = useMemo(() => {
    const sel = selection.map((id) => engine.mesh(id)).filter((m) => !!m);
    return editorLayers(
      engine.tileMeshSets(),
      engine.liveMeshSet(),
      { hidden, hiddenNodes, arrows: arrowsOn, hiddenVersion, beforeId, pickable: true, colorOf, colorVersion: `${mode.id}:${palette.style.name}:${JSON.stringify(palette.kind)}:${JSON.stringify(palette.outline)}`, paint: settings.paint, nodes: settings.nodes ? engine.nodes() : undefined, palette },
      {
        hover: hover !== null && !selection.includes(hover) ? engine.mesh(hover) ?? null : null,
        selected: sel,
        issues: engine.issueMeshes(),
        junction: junctionKey ? engine.junctionMeshAt(junctionKey) ?? null : null,
        hoverJunction: hoverJunction && hoverJunction !== junctionKey ? engine.junctionMeshAt(hoverJunction) ?? null : null,
      },
      selectedNode,
      overlays,
    );
  }, [engine, tick, hover, selection, junctionKey, hoverJunction, overlays, hidden, hiddenNodes, arrowsOn, hiddenVersion, beforeId, colorOf, mode.id, settings.paint, settings.nodes, selectedNode, palette]); // eslint-disable-line react-hooks/exhaustive-deps

  // Picking is ours, on MapLibre's own pointer events: one GPU pick per animation frame while the pointer moves
  // (deck's interleaved event path does not reach its handlers in every MapLibre version).
  const pickAt = useCallback((x: number, y: number): Picked => {
    // what is exactly under the pointer first (a road, not the small dot of a node 3 px away), then a little reach
    const info = overlayRef.current?.pickObject({ x, y, radius: 0 }) ?? overlayRef.current?.pickObject({ x, y, radius: 4 });
    const o = info?.object as { way?: number; coord?: unknown; id?: number | string; node?: unknown; ring?: unknown; lon?: number; z?: number; at?: unknown; title?: unknown } | undefined;
    if (!o) return NOTHING;
    if (typeof o.title === "string" && Array.isArray(o.at)) return { ...NOTHING, finding: o as unknown as Finding };
    if (typeof o.lon === "number" && typeof o.z === "number") return { ...NOTHING, pin: o as HeightPin };
    if (o.coord !== undefined && typeof o.id === "number") return { ...NOTHING, node: o.id };
    if (typeof o.node === "string" && o.ring) return { ...NOTHING, junction: o.node };
    return { ...NOTHING, way: o.way ?? null };
  }, []);
  const hoverFrame = useRef(0);
  const dragging = useRef(false);
  // where the pointer is over the map, for the tip beside it (a ref moved without a render; the tip's text is state)
  const tipRef = useRef<HTMLDivElement>(null);
  const onMouseMove = useCallback(
    (e: MapLayerMouseEvent) => {
      if (hoverFrame.current || dragging.current) return;
      const { x, y } = e.point;
      hoverFrame.current = requestAnimationFrame(() => {
        hoverFrame.current = 0;
        if (dragging.current) return;
        if (tipRef.current) tipRef.current.style.transform = `translate(${x + 14}px, ${y + 16}px)`;
        const pick = pickAt(x, y);
        const id = pick.finding ? null : pick.way;
        setHover((h) => (h === id ? h : id));
        setHoverNode((h) => (h === pick.node ? h : pick.node));
        setHoverJunction((h) => (h === pick.junction ? h : pick.junction));
        if (tool === "height" && id !== null) {
          const index = sampleNear(id, x, y);
          setGhost((g) => (g && g.way === id && g.index === index ? g : index >= 0 ? { way: id, index } : null));
        } else setGhost((g) => (g ? null : g));
        const canvas = mapRef.current?.getMap().getCanvas();
        if (canvas) canvas.style.cursor = pick.finding ? "pointer" : pick.pin || (tool === "height" && (id !== null || pick.junction)) ? "ns-resize" : id !== null || pick.node !== null || pick.junction ? "pointer" : "";
      });
    },
    [pickAt, tool, sampleNear],
  );
  const onMouseOut = useCallback(() => {
    setHover(null);
    setHoverNode(null);
    setHoverJunction(null);
    setGhost(null);
  }, []);

  const selectJunction = useCallback((key: string) => {
    setSelectionState([]);
    selectionChange.current?.([]);
    setSelectedNode(null);
    setJunctionKey(key);
    setPanel("road");
    setSheetOpen(true);
  }, []);

  // the guide: the camera goes to a problem, its roads are selected, the list says what is wrong
  const goFinding = useCallback(
    (f: Finding) => {
      setCurrentIssue(f.id);
      setSelectedNode(null);
      setJunctionKey(null);
      setSelection(f.other !== undefined ? [f.way, f.other] : [f.way]);
      setPanel("issues");
      setSheetOpen(true);
      const m = mapRef.current?.getMap();
      m?.easeTo({ center: f.at, zoom: Math.max(m.getZoom(), 18), pitch: Math.max(45, m.getPitch()), offset: narrow || props.chromeless ? [0, 0] : [190, 0], duration: 700 });
    },
    [setSelection, narrow, props.chromeless],
  );
  const stepFinding = useCallback(
    (d: 1 | -1) => {
      const all = findingsRef.current;
      const list = all.some((f) => f.level !== "info") ? all.filter((f) => f.level !== "info") : all;
      if (!list.length) return setPanel("issues");
      const i = list.findIndex((f) => f.id === currentIssue);
      goFinding(list[i < 0 ? (d === 1 ? 0 : list.length - 1) : (i + d + list.length) % list.length]);
    },
    [currentIssue, goFinding],
  );

  const onMapClick = useCallback(
    (e: MapLayerMouseEvent) => {
      if (dragging.current) return;
      const pick = pickAt(e.point.x, e.point.y);
      if (pick.finding) return goFinding(pick.finding);
      const id = pick.way ?? pick.pin?.way ?? null;
      const shift = !!e.originalEvent?.shiftKey;
      if (pick.node !== null) {
        setSelection([]);
        setJunctionKey(null);
        setSelectedNode(pick.node);
        setPanel("road");
        return;
      }
      if (pick.junction) return selectJunction(pick.junction);
      if (id === null) {
        if (!shift) {
          setSelection([]);
          setSelectedNode(null);
          setJunctionKey(null);
        }
        return;
      }
      setPanel("road");
      if (pick.pin || tool === "height") setRoadTab("profile");
      if (shift) setSelection(selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id]);
      else setSelection([id]);
    },
    [selection, setSelection, pickAt, selectJunction, tool, goFinding],
  );

  // ---- the Height tool: press on a road (or a pin, with any tool) and pull up or down. The point pressed becomes a
  // height pin; the pin moves by what a metre measures on screen at that point, so the road follows the pointer.
  const startPull = useCallback(
    (way: number, index: number, x: number, y: number, exists: boolean) => {
      const m = mapRef.current?.getMap();
      const p = engine.profile(way);
      const c = p?.coords[index];
      if (!m || !p || !c) return false;
      const z0 = p.heights[index];
      const k = heightK || 1;
      const a = project([c[0], c[1], z0 * k]);
      const b = project([c[0], c[1], (z0 + 1) * k]);
      // looking straight down a metre of height is no pixels at all: keep the pull usable
      const pxPerM = Math.max(2.2, a && b ? Math.abs(a[1] - b[1]) : 0);
      const merge = `pull:${way}:${index}:${Date.now()}`;
      let moved = exists;
      const rect = m.getCanvas().getBoundingClientRect();
      dragging.current = true;
      m.dragPan.disable();
      m.dragRotate.disable();
      setGhost(null);
      const at = (cy: number, cx: number) => {
        const dy = y - (cy - rect.top);
        if (!moved && Math.abs(dy) < 3) return;
        moved = true;
        const z = Math.max(0, z0 + dy / pxPerM);
        engine.setPin(way, index, z, merge);
        setChip({ x: cx - rect.left, y: cy - rect.top, z: Math.round(z * 10) / 10 });
      };
      const onMove = (ev: MouseEvent) => at(ev.clientY, ev.clientX);
      const onTouch = (ev: TouchEvent) => {
        if (ev.touches.length !== 1) return;
        ev.preventDefault();
        at(ev.touches[0].clientY, ev.touches[0].clientX);
      };
      const end = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", end);
        window.removeEventListener("touchmove", onTouch);
        window.removeEventListener("touchend", end);
        window.removeEventListener("touchcancel", end);
        engine.session.seal();
        m.dragPan.enable();
        m.dragRotate.enable();
        setChip(null);
        // the click that ends a pull is not a selection click
        setTimeout(() => (dragging.current = false), 0);
        if (moved) {
          setSelection([way]);
          setPanel("road");
          setRoadTab("profile");
        }
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", end);
      window.addEventListener("touchmove", onTouch, { passive: false });
      window.addEventListener("touchend", end);
      window.addEventListener("touchcancel", end);
      return true;
    },
    [engine, project, heightK, setSelection],
  );

  const onPress = useCallback(
    (e: { point: { x: number; y: number }; preventDefault: () => void; originalEvent?: Event }) => {
      const oe = e.originalEvent as (MouseEvent & TouchEvent) | undefined;
      if (oe && "button" in oe && oe.button !== 0) return;
      if (oe && "touches" in oe && oe.touches && oe.touches.length !== 1) return;
      if (oe && (oe.ctrlKey || oe.shiftKey)) return;
      const { x, y } = e.point;
      const pick = pickAt(x, y);
      let way: number | null = null;
      let index = -1;
      if (pick.pin) {
        way = pick.pin.way;
        const key = coordKey([pick.pin.lon, pick.pin.lat]);
        index = engine.profile(way)?.coords.findIndex((c) => coordKey(c) === key) ?? -1;
      } else if (tool === "height" && pick.junction) {
        const j = engine.junction(pick.junction);
        way = j?.arms[0]?.way ?? null;
        index = way !== null ? engine.profile(way)?.coords.findIndex((c) => coordKey(c) === pick.junction) ?? -1 : -1;
      } else if (tool === "height" && pick.way !== null) {
        way = pick.way;
        index = sampleNear(way, x, y);
      }
      if (way === null || index < 0) return;
      if (startPull(way, index, x, y, !!pick.pin)) e.preventDefault();
    },
    [engine, pickAt, sampleNear, startPull, tool],
  );

  // ---- editing
  const edit = useCallback(
    (label: string, changes: (tags: Tags, id: number) => TagChanges) => {
      if (!selection.length) return;
      engine.apply(selection.length > 1 ? `${label} (${selection.length} roads)` : label, selection, changes);
    },
    [engine, selection],
  );

  const frame = useCallback(
    (ids: number[]) => {
      const m = mapRef.current?.getMap();
      const meshes = ids.map((id) => engine.mesh(id)).filter((x) => !!x);
      if (!m || !meshes.length) return;
      let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
      for (const x of meshes) {
        w = Math.min(w, x.bbox[0]);
        s = Math.min(s, x.bbox[1]);
        e = Math.max(e, x.bbox[2]);
        n = Math.max(n, x.bbox[3]);
      }
      m.fitBounds([[w, s], [e, n]], { padding: narrow ? { top: 20, bottom: 20, left: 30, right: 30 } : { top: 90, bottom: 60, left: props.chromeless ? 80 : 90, right: props.chromeless ? 80 : 430 }, pitch: Math.max(45, m.getPitch()), bearing: m.getBearing(), maxZoom: 19, duration: 600 });
    },
    [engine, props.chromeless, narrow],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) engine.session.redo();
        else engine.session.undo();
        return;
      }
      if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        engine.session.redo();
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === "Escape") {
        setSelectedNode(null);
        setJunctionKey(null);
        return setSelection([]);
      }
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        return stepFinding(e.shiftKey ? -1 : 1);
      }
      if (e.key === "v" || e.key === "V") return setTool("select");
      if (e.key === "h" || e.key === "H") return setTool("height");
      if ((e.key === "Delete" || e.key === "Backspace") && selection.length) {
        const keys = selection.flatMap((id) => engine.pinsOn(id).map((q) => coordKey([q.pin.lon, q.pin.lat])));
        if (keys.length) {
          e.preventDefault();
          engine.removePins([...new Set(keys)]);
        }
        return;
      }
      if (e.key === "?") return setPanel((p) => (p === "help" ? "road" : "help"));
      if (e.key === "/") {
        e.preventDefault();
        return searchRef.current?.focus();
      }
      if (!selection.length) return;
      const k = e.key;
      const run = (label: string, fn: (tags: Tags) => TagChanges) => {
        e.preventDefault();
        edit(label, fn);
      };
      if (k === "]") run("Add forward lane", (tg) => addLane(tg, "forward", driveSide));
      else if (k === "[") run("Remove forward lane", (tg) => removeLane(tg, "forward", driveSide));
      else if (k === "}") run("Add backward lane", (tg) => addLane(tg, "backward", driveSide));
      else if (k === "{") run("Remove backward lane", (tg) => removeLane(tg, "backward", driveSide));
      else if (k === "PageUp") run("Raise one layer", (tg) => shiftLayer(tg, 1));
      else if (k === "PageDown") run("Lower one layer", (tg) => shiftLayer(tg, -1));
      else if (k === "b" || k === "B") run("Bridge", toggleBridge);
      else if (k === "t" || k === "T") run("Tunnel", toggleTunnel);
      else if (k === "o" || k === "O") run("Oneway", cycleOneway);
      else if (k === "f" || k === "F") {
        e.preventDefault();
        frame(selection);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [engine, selection, edit, frame, driveSide, setSelection, stepFinding]);

  // ---- panels
  const openPanel = (p: typeof panel) => {
    setPanel(panel === p ? "road" : p);
    setSheetOpen(true);
  };
  const pinCount = engine.session.pinList().length;
  const serious = findings.filter((f) => f.level !== "info").length;
  const fixFindings = (list: Finding[]) => {
    const by = new Map<number, Record<string, string | null>>();
    for (const f of list) if (f.fix) by.set(f.way, { ...(by.get(f.way) ?? {}), ...f.fix.set });
    if (by.size) engine.apply(list.length === 1 ? list[0].fix!.label : `${list.length} safe fixes`, [...by.keys()], (_t, id) => by.get(id) ?? {});
  };
  // the assistant acts through the same engine, on what is in view
  const toolEnv = useMemo<ToolEnv>(
    () => ({
      engine,
      driveSide,
      bounds: () => {
        const b = mapRef.current?.getMap().getBounds();
        return b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null;
      },
      findings: () => findingsRef.current,
      show: (ids) => {
        setSelection(ids);
        frame(ids);
      },
    }),
    [engine, driveSide, setSelection, frame],
  );
  const steps = useMemo(() => engine.session.history(), [engine, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const stats = engine.stats();
  const loading = stats.tiles.filter((t) => t.status === "loading").length;
  const errors = stats.tiles.filter((t) => t.status === "error");
  const changes = useMemo(() => engine.session.changes(), [engine, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const one = selection.length === 1 ? selection[0] : null;
  const tags = one !== null ? engine.session.tagsOf(one) : undefined;
  const baseTags = one !== null ? engine.session.way(one)?.tags : undefined;
  const lanes = tags ? lanesOf(tags, driveSide) : null;
  const mesh = one !== null ? engine.mesh(one) : undefined;
  const issues = tags ? validate(tags) : [];
  const hoverTags = hover !== null ? engine.session.tagsOf(hover) : undefined;
  const found = useMemo(() => (search.trim().length >= 2 || /^\d+$/.test(search.trim()) ? engine.findStreets(search, 8) : []), [engine, search, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const [foundIndex, setFoundIndex] = useState(0);
  const pickStreet = (ways: number[]) => {
    setSelection(ways);
    setPanel("road");
    setSearch("");
    frame(ways);
  };

  const node = selectedNode !== null ? engine.node(selectedNode) : undefined;
  // what the pointer is on, said beside it
  const hoverNodeTags = hoverNode !== null ? engine.node(hoverNode)?.tags : undefined;
  const tip = hoverNodeTags ? (
    <>
      <b>{nodeTitle(hoverNodeTags)}</b>
    </>
  ) : hoverJunction && hoverJunction !== junctionKey ? (
    <>
      <b>Junction</b>
      <span>{tool === "height" ? "drag to set its height" : "click for its arms and turn lanes"}</span>
    </>
  ) : hoverTags ? (
    <>
      <b>{hoverTags.name ?? hoverTags.ref ?? roadWord(hoverTags.highway)}</b>
      <span>
        {[hoverTags.name || hoverTags.ref ? roadWord(hoverTags.highway) : null, hoverTags.lanes ? `${hoverTags.lanes} lanes` : null, hoverTags.oneway === "yes" ? "one-way" : null, levelOf(hoverTags) !== 0 ? `layer ${levelOf(hoverTags)}` : null, hoverTags.bridge && hoverTags.bridge !== "no" ? "bridge" : null, hoverTags.tunnel && hoverTags.tunnel !== "no" ? "tunnel" : null]
          .filter(Boolean)
          .join(" · ")}
      </span>
    </>
  ) : null;

  const roadPanel = () => {
    if (node)
      return (
        <NodeDetails
          node={node}
          engine={engine}
          liveWeb={liveWeb}
          onSelect={(id) => {
            setSelection([id]);
            frame([id]);
          }}
        />
      );
    const jinfo = junctionKey ? engine.junction(junctionKey) : null;
    if (jinfo)
      return (
        <JunctionPanel
          engine={engine}
          info={jinfo}
          driveSide={driveSide}
          tick={tick}
          liveWeb={liveWeb}
          onHoverWay={setHover}
          onSelectWay={(id) => {
            setSelection([id]);
            setRoadTab("lanes");
          }}
        />
      );
    if (!selection.length)
      return (
        <div className="lw-empty">
          {findings.length > 0 && (
            <div className="lw-guide">
              <span className={`lw-dot lw-${serious ? "error" : "info"}`} />
              <span>
                <b>{serious || findings.length} {serious ? `problem${serious === 1 ? "" : "s"}` : `thing${findings.length === 1 ? "" : "s"} to check`}</b> in the roads loaded here.
              </span>
              <button className="lw-primary" onClick={() => stepFinding(1)} title="go to the next problem (N)">Take me there</button>
            </div>
          )}
          {started ? (
            <p className="lw-muted">{narrow ? "Tap" : "Click"} a road, or where roads meet. <button className="lw-link" onClick={() => setStarted(false)}>Show the tips</button></p>
          ) : (
            <div className="lw-start">
              <div className="lw-start-row">
                <span className="lw-start-key" aria-hidden>➤</span>
                <span><b>{narrow ? "Tap" : "Click"} a road</b> for its lanes, its height profile and its tags. {narrow ? "Tap" : "Click"} where roads meet for the junction and its turn lanes.</span>
              </div>
              <div className="lw-start-row">
                <span className="lw-start-key" aria-hidden>↕</span>
                <span>
                  <b>Pull a road up or down</b> with the <button className="lw-link" onClick={() => setTool("height")}>Height tool</button>{narrow ? null : <> (<kbd>H</kbd>)</>}: bridges, ramps and the roads joined to them follow.
                </span>
              </div>
              <div className="lw-start-row">
                <span className="lw-start-key" aria-hidden>N</span>
                <span><b>Walk the problems</b> one by one {narrow ? <>from <b>Issues</b></> : <>with <kbd>N</kbd></>}. The red and amber rings on the map are the places.</span>
              </div>
              <div className="lw-start-foot">
                <span className="lw-muted">{props.projects ? "Share saves your work as a project. Nothing goes to OSM until you send it from Review." : "Nothing leaves this browser until you export or upload from Review."}</span>
                <button onClick={() => setStarted(true)}>Got it</button>
              </div>
            </div>
          )}
          {settings.colorBy !== "lanes" && (
            <>
              <div className="lw-section-title">{mode.label}</div>
              <Legend colorBy={settings.colorBy} palette={palette} />
            </>
          )}
        </div>
      );
    if (!tags || !lanes) {
      const names = new Set(selection.map((id) => engine.session.tagsOf(id)?.name ?? engine.session.tagsOf(id)?.ref ?? ""));
      const street = names.size === 1 ? [...names][0] : "";
      const changed = selection.filter((id) => engine.session.isEdited(id)).length;
      return (
        <div className="lw-multi">
          <div className="lw-road-title">
            <div>
              <strong>{street || `${selection.length} roads`}</strong>
              <span className="lw-muted"> · {street ? `${selection.length} pieces in OSM` : "selected"}{changed ? ` · ${changed} changed` : ""}</span>
            </div>
          </div>
          <p className="lw-muted">Changes here apply to every piece: OSM keeps the street as {selection.length} ways. Click one on the map to edit it alone.</p>
          <div className="lw-multi-grid">
            <span className="lw-label">Lanes</span>
            <div className="lw-row">
              <button onClick={() => edit("Remove forward lane", (t) => removeLane(t, "forward", driveSide))}>− lane</button>
              <button onClick={() => edit("Add forward lane", (t) => addLane(t, "forward", driveSide))}>+ lane</button>
            </div>
            <span className="lw-label">Layer</span>
            <div className="lw-row">
              <button onClick={() => edit("Lower one layer", (t) => shiftLayer(t, -1))}>Lower</button>
              <button onClick={() => edit("Raise one layer", (t) => shiftLayer(t, 1))}>Raise</button>
            </div>
          </div>
          <div className="lw-row lw-multi-foot">
            <button onClick={() => frame(selection)}>Frame them (F)</button>
            {changed > 0 && <button onClick={() => engine.session.revert(selection)}>Undo changes here</button>}
          </div>
        </div>
      );
    }
    const level = levelOf(tags);
    const top = mesh ? Math.max(0, ...mesh.polys.flatMap((p) => p.ring.map((q) => q[2]))) : 0;
    return (
      <>
        <div className="lw-road-title">
          <div>
            <strong>{tags.name ?? tags.ref ?? tags.highway}</strong>
            <span className="lw-muted"> · {tags.highway}</span>
          </div>
          <a className="lw-muted" href={`${liveWeb}/way/${one}`} target="_blank" rel="noreferrer">
            w{one}
          </a>
        </div>
        <div className="lw-tabs" role="tablist">
          <button role="tab" aria-selected={roadTab === "lanes"} className={roadTab === "lanes" ? "lw-on" : ""} onClick={() => setRoadTab("lanes")}>
            Lanes
          </button>
          <button role="tab" aria-selected={roadTab === "profile"} className={roadTab === "profile" ? "lw-on" : ""} onClick={() => setRoadTab("profile")}>
            Height
          </button>
          <button role="tab" aria-selected={roadTab === "details"} className={roadTab === "details" ? "lw-on" : ""} onClick={() => setRoadTab("details")}>
            Details
          </button>
        </div>
        {roadTab === "details" ? (
          <RoadDetails
            id={one!}
            tags={tags}
            base={baseTags ?? tags}
            lanes={lanes}
            engine={engine}
            liveApi={liveApi}
            liveWeb={liveWeb}
            onSelect={(id) => {
              setSelection([id]);
              frame([id]);
            }}
            onSelectNode={(id) => {
              setSelectedNode(id);
              setSelectionState([]);
            }}
          />
        ) : roadTab === "lanes" ? (
        <>
        <CrossSection palette={palette} tags={tags} lanes={lanes} driveSide={driveSide} edit={edit} />
        {issues.length > 0 && (
          <div className="lw-issues">
            {issues.map((i, k) => (
              <div key={k} className={i.level === "error" ? "lw-err" : "lw-warn"}>
                {i.message}
              </div>
            ))}
          </div>
        )}
        <TagTable tags={tags} base={baseTags ?? tags} edit={edit} />
        </>
        ) : (
        <>
        <ProfileEditor engine={engine} id={one!} tick={tick} structure={deckHeight(tags) > 0} onMarker={setMarker} onSelect={(id) => { setSelection([id]); frame([id]); }} />
        <div className="lw-section">
          <div className="lw-section-title">Level (OSM tags)</div>
          <div className="lw-row">
            <span className="lw-label">Layer</span>
            <button onClick={() => edit("Lower one layer", (t) => shiftLayer(t, -1))} aria-label="lower one layer">
              −
            </button>
            <span className="lw-value">{level}</span>
            <button onClick={() => edit("Raise one layer", (t) => shiftLayer(t, 1))} aria-label="raise one layer">
              +
            </button>
            <span className="lw-muted">{top > 0.05 ? `deck up to ${top.toFixed(1)} m` : level < 0 ? "below the street" : "street level"}</span>
          </div>
          <div className="lw-row">
            <button className={tags.bridge && tags.bridge !== "no" ? "lw-on" : ""} onClick={() => edit("Bridge", toggleBridge)}>
              Bridge
            </button>
            <button className={tags.tunnel && tags.tunnel !== "no" ? "lw-on" : ""} onClick={() => edit("Tunnel", toggleTunnel)}>
              Tunnel
            </button>
            <button onClick={() => edit("Oneway", cycleOneway)} title="two-way → oneway → reversed">
              {tags.oneway === "yes" ? "Oneway ▲" : tags.oneway === "-1" ? "Oneway ▼" : lanes.some((l) => l.dir === "backward") ? "Two-way" : "Oneway (implied)"}
            </button>
          </div>
          <p className="lw-muted lw-jn-note">
            Layer, bridge and tunnel are OSM tags and go to OSM. Height pins are Lanework's own: OSM has no tag for a profile, so they travel in the JSON patch for the streets pipeline.
          </p>
        </div>
        </>
        )}
      </>
    );
  };

  return (
    <div className={`lw-root${narrow ? " lw-narrow" : ""}${tool === "height" ? " lw-tool-height" : ""}`}>
      <MapGL
        ref={mapRef}
        initialViewState={{ pitch: 55, bearing: -20, ...initialView }}
        mapStyle={style.url}
        maxPitch={80}
        onLoad={onLoad}
        onMoveEnd={updateView}
        onMouseMove={onMouseMove}
        onMouseOut={onMouseOut}
        onMouseDown={onPress}
        onTouchStart={onPress}
        onClick={onMapClick}
        attributionControl={false}
        style={{ position: "absolute", inset: 0 }}
      >
        <DeckOverlay
          interleaved
          onOverlay={onOverlay}
          // React's dev double mount adds the overlay twice to one map: reuse the map's luma device, never a second one
          deviceProps={{ _reuseDevices: true } as never}
          layers={layers}
        />
        {/* on a phone the panel is a sheet over the bottom of the map: the credits move up, they never go away */}
        <AttributionControl key={narrow ? "n" : "w"} compact position={narrow ? "top-right" : "bottom-right"} customAttribution={source.attribution} />
        <NavigationControl position={narrow ? "top-right" : "bottom-left"} visualizePitch showZoom={!narrow} />
      </MapGL>

      {!props.chromeless && (
        <>
          <header className="lw-top">
            <div className="lw-top-l">
              {props.projects && (
                <button type="button" className="lw-icon-btn" onClick={() => setProjectsOpen(true)} title="Projects" aria-label="Projects">
                  <Icon name="grid" />
                </button>
              )}
              <div className="lw-ptitle">
                <div className="lw-ptitle-row">
                  <ProjectName sync={sync} fallback={changes.length + pinCount ? "Untitled edits" : "Lanework"} />
                  <SaveBadge sync={sync} onRetry={sync.retry} />
                </div>
                <div className="lw-ptitle-sub">
                  {props.toolbar}
                  {sync.project && <StatusPill status={sync.project.status} onChange={sync.setStatus} disabled={!sync.project.canEdit || sync.state === "copy"} />}
                </div>
              </div>
            </div>
            <div className="lw-search">
              <Icon name="search" size={16} />
              <input
                ref={searchRef}
                placeholder="Find a street (name, ref, way id)"
                aria-keyshortcuts="/"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setFoundIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setFoundIndex((i) => Math.min(found.length - 1, i + 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setFoundIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === "Enter" && found[foundIndex]) {
                    pickStreet(found[foundIndex].ways);
                    (e.target as HTMLInputElement).blur();
                  } else if (e.key === "Escape") {
                    setSearch("");
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                spellCheck={false}
                aria-label="Find a street"
                role="combobox"
                aria-expanded={found.length > 0}
                aria-controls="lw-found"
              />
              {search.length >= 2 && (
                <ul id="lw-found" role="listbox">
                  {found.map((h, i) => (
                    <li key={h.label + h.ways[0]} role="option" aria-selected={i === foundIndex}>
                      <button type="button" className={i === foundIndex ? "lw-found-on" : ""} onMouseEnter={() => setFoundIndex(i)} onClick={() => pickStreet(h.ways)}>
                        <Icon name="road" size={16} />
                        <span className="lw-found-name">{h.label}</span>
                        <span className="lw-muted">
                          {h.exact ? `way ${h.ways[0]}` : `${h.classes.slice(0, 2).map(roadWord).join(", ")} · ${h.ways.length} ${h.ways.length === 1 ? "piece" : "pieces"}`}
                        </span>
                      </button>
                    </li>
                  ))}
                  {!found.length && <li className="lw-muted lw-found-none">No street by that name in the roads loaded here.</li>}
                </ul>
              )}
            </div>
            <div className="lw-top-r">
              <div className="lw-seg" role="group" aria-label="History">
                <button type="button" className="lw-icon-btn" disabled={!engine.session.canUndo()} onClick={() => engine.session.undo()} title={`Undo ${engine.session.undoLabel() ?? ""} (Ctrl+Z)`} aria-label="Undo">
                  <Icon name="undo" />
                </button>
                <button type="button" className="lw-icon-btn" disabled={!engine.session.canRedo()} onClick={() => engine.session.redo()} title={`Redo ${engine.session.redoLabel() ?? ""} (Ctrl+Shift+Z)`} aria-label="Redo">
                  <Icon name="redo" />
                </button>
              </div>
              <button type="button" className={`lw-pill${panel === "issues" ? " lw-on" : ""}`} onClick={() => openPanel("issues")} title="what Lanework knows is wrong here; N goes to the next one">
                <Icon name="alert" size={16} />
                <span className="lw-wide-only">Issues</span>
                {serious ? <span className="lw-badge">{serious > 999 ? "999+" : serious}</span> : null}
              </button>
              {props.assistant && (
                <button type="button" className={`lw-pill${panel === "assistant" ? " lw-on" : ""}`} onClick={() => openPanel("assistant")} title="ask for fixes in this area">
                  <Icon name="sparkle" size={16} />
                  <span className="lw-wide-only">Assistant</span>
                </button>
              )}
              {props.projects && (
                <div className="lw-share-wrap">
                  <button type="button" className={`lw-pill lw-share-btn${shareOpen ? " lw-on" : ""}`} onClick={() => setShareOpen((o) => !o)} title="save as a project, copy its link">
                    <Icon name="share" size={16} />
                    <span className="lw-wide-only">Share</span>
                  </button>
                  {shareOpen && <SharePopover sync={sync} config={props.projects} onClose={() => setShareOpen(false)} />}
                </div>
              )}
              <button type="button" className={`lw-cta${panel === "changes" ? " lw-cta-on" : ""}`} onClick={() => openPanel("changes")} title="what you changed, and the way out: JOSM, .osc, a JSON patch, an upload">
                <Icon name="send" size={16} />
                <span className="lw-wide-only">Review</span>
                {changes.length + pinCount ? <span className="lw-cta-count">{changes.length + pinCount}</span> : null}
              </button>
            </div>
          </header>

          <nav className="lw-rail" aria-label="Tools and panels">
            <div role="radiogroup" aria-label="Tool">
              {(
                [
                  ["select", "select", "Select roads and junctions (V)"],
                  ["height", "height", "Pull roads up and down (H)"],
                ] as [typeof tool, IconName, string][]
              ).map(([id, icon, title]) => (
                <button key={id} type="button" role="radio" aria-checked={tool === id} className={`lw-rail-btn${tool === id ? " lw-on" : ""}`} onClick={() => setTool(id)} title={title} aria-label={title}>
                  <Icon name={icon} />
                </button>
              ))}
            </div>
            <span className="lw-rail-sep" />
            {(
              [
                ["history", "history", "History: every step, click to go back"],
                ["view", "layers", "View: basemap, colours, heights"],
                ["style", "palette", "Street style (shared with the city map)"],
                ["export", "download", "Export the streets as GeoJSON, GLB or SVG"],
                ["help", "help", "Keyboard shortcuts (?)"],
              ] as [typeof panel, IconName, string][]
            ).map(([id, icon, title]) => (
              <button key={id} type="button" className={`lw-rail-btn${panel === id ? " lw-on" : ""}`} onClick={() => openPanel(id)} title={title} aria-label={title} aria-pressed={panel === id}>
                <Icon name={icon} />
              </button>
            ))}
          </nav>

          {projectsOpen && props.projects && <ProjectsDialog config={props.projects} current={sync.project?.id ?? null} onClose={() => setProjectsOpen(false)} />}
          {sync.state === "conflict" && (
            <div className="lw-banner" role="alert">
              <span>
                <b>{sync.project?.name}</b> was saved in another window meanwhile.
              </span>
              <button type="button" onClick={() => props.projects?.onOpen(sync.project!.id, props.projects.place)}>Load the saved version</button>
              <button type="button" className="lw-primary" onClick={sync.keepMine}>Keep mine</button>
            </div>
          )}
          {sync.state === "copy" && sync.project && changes.length + pinCount > 0 && (
            <div className="lw-banner" role="status">
              <span>
                You are changing <b>{sync.project.name}</b> by {sync.project.createdBy}. Your changes stay in this tab.
              </span>
              <button type="button" className="lw-primary" onClick={() => setShareOpen(true)}>Save a copy</button>
            </div>
          )}

          <div className={`lw-panel${sheetOpen ? "" : " lw-closed"}`}>
            <button className="lw-grab" onClick={() => setSheetOpen((o) => !o)} aria-label={sheetOpen ? "collapse the panel" : "open the panel"} aria-expanded={sheetOpen}>
              <span />
            </button>
            {panel === "road" && roadPanel()}
            {panel === "issues" && (
              <IssuesPanel
                findings={findings}
                current={currentIssue}
                ignored={ignored.size}
                loading={loading > 0}
                onGo={goFinding}
                onStep={stepFinding}
                onFix={(f) => fixFindings([f])}
                onFixAll={fixFindings}
                onIgnore={(f) => setIgnored(new Set([...ignored, f.id]))}
                onRestore={() => setIgnored(new Set())}
                scope={issueScope}
                onScope={source.scan ? setIssueScope : undefined}
                scan={scan}
                onScan={runScan}
                canFix={issueScope === "all" ? (f) => !!engine.session.way(f.way) : undefined}
                onAsk={props.assistant ? (f) => {
                  setAsk(`Fix this on way ${f.way}${f.other !== undefined ? ` and way ${f.other}` : ""}: ${f.title}. ${f.detail} (problem ${f.id})`);
                  setPanel("assistant");
                } : undefined}
              />
            )}
            {props.assistant && (
              <div style={panel === "assistant" ? undefined : { display: "none" }}>
                <AssistantPanel config={props.assistant} env={toolEnv} selection={selection} place={props.place ?? source.id} ask={ask} onAsked={() => setAsk(null)} />
              </div>
            )}
            {panel === "history" && (
              <HistoryPanel
                steps={steps}
                onJump={(n) => engine.session.jumpTo(n)}
                onSelect={(ways) => {
                  setSelection(ways);
                  setPanel("road");
                  frame(ways);
                }}
              />
            )}
            {panel === "changes" && (
              <ChangesPanel
                changes={changes}
                sourceId={source.id}
                onSelect={(id) => {
                  setSelection([id]);
                  setPanel("road");
                  frame([id]);
                }}
                onRevert={(id) => engine.session.revert([id])}
                onDiscard={() => engine.discardDraft()}
                pins={engine.session.pinList()}
                osm={props.osm}
                onUploaded={(ids, changeset) => {
                  engine.commitUploaded(ids, changeset);
                  // a project of yours that was being worked on is now in OSM
                  const p = sync.project;
                  if (p && sync.state !== "copy" && (p.status === "draft" || p.status === "ready")) sync.setStatus("sent");
                }}
                sent={engine.currentDraft().sent}
              />
            )}
            {panel === "style" && <StyleEditor style={streetStyle} base={baseStyle} render={render} setRender={setRender} onChange={setStreetStyle} />}
            {panel === "export" && (
              <ExportPanel
                view={() => {
                  const b = mapRef.current?.getMap().getBounds();
                  return engine.meshesIn(b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : undefined);
                }}
                junctions={() => {
                  const b = mapRef.current?.getMap().getBounds();
                  return engine.junctionsIn(b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : undefined);
                }}
                selection={() => selection.map((id) => engine.mesh(id)).filter((m) => !!m)}
                tagsOf={engine.session.tagsOf}
                style={streetStyle}
                render={render}
                sourceId={source.id}
                edited={changes.length}
              />
            )}
            {panel === "view" && <SettingsPanel settings={settings} set={setSettings} styles={props.mapStyles ?? []} />}
            {panel === "help" && (
              <div className="lw-help">
                <table>
                  <tbody>
                    {SHORTCUTS.map(([k, v]) => (
                      <tr key={k}>
                        <th>{k}</th>
                        <td>{v}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="lw-muted">Edits are kept {props.projects ? "in the open project (Share saves the work as one), else" : ""} in this browser until you discard them. Export them from Review to JOSM, an .osc file or a JSON patch (height pins travel in the patch only).</p>
              </div>
            )}
          </div>

          {chip && (
            <div className="lw-chip" style={{ left: chip.x + 16, top: chip.y - 34 }}>
              {chip.z.toFixed(1)} m
            </div>
          )}
          {tool === "height" && !chip && <div className="lw-hint">Height tool: drag a road up or down{heightK === 0 ? " (heights are off in View)" : ""}</div>}
          <div ref={tipRef} className="lw-tip" hidden={!tip || !!chip}>
            {tip}
          </div>
          <div className="lw-statusbar">
            {zoom < MIN_LOAD_ZOOM ? (
              <span>Zoom in to load roads</span>
            ) : (
              <span title={`built in ${stats.lastBuildMs.toFixed(0)} ms, last edit ${stats.lastEditMs.toFixed(1)} ms`}>
                {stats.ways.toLocaleString()} roads · {stats.lanes.toLocaleString()} lanes · {stats.junctions.toLocaleString()} junctions
                {loading ? ` · loading ${loading} tile${loading === 1 ? "" : "s"}…` : ""}
                {errors.length ? ` · ${errors.length} tile${errors.length === 1 ? "" : "s"} failed` : ""}
              </span>
            )}
            {engine.pendingDraftWays() > 0 && <span className="lw-muted">{engine.pendingDraftWays()} drafted roads not loaded yet</span>}
          </div>
        </>
      )}
    </div>
  );
}
