// The editor: a tilted MapLibre map with every loaded road as lanes in 3D (deck.gl, interleaved), the selected road's
// cross-section, heights and tags beside it, and the change set with its exports. The host hands in a data source and
// a basemap style; everything else is here (ARCHITECTURE.md).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Map as MapGL, NavigationControl, useControl, type MapLayerMouseEvent, type MapRef } from "react-map-gl/maplibre";
import { MapboxOverlay, type MapboxOverlayProps } from "@deck.gl/mapbox";
import { cycleOneway, shiftLayer, toggleBridge, toggleTunnel, addLane, removeLane, type TagChanges } from "../core/lane-ops";
import { lanesOf } from "../core/lanes";
import { levelOf } from "../core/heights";
import { validate } from "../core/validate";
import type { DriveSide, Tags } from "../core/types";
import { driveSideAt } from "../core/side";
import type { DataSource } from "../data/source";
import { colorMode } from "../render/color-by";
import { editorLayers, paletteOf } from "../render/layers";
import { defaultStreetStyle, diffStreetStyle, mergeStreetStyle, validateStreetStyle, type RenderStyle, type StreetStyle, type StreetStyleOverride } from "../core/streets-style";
import { StyleEditor } from "./StyleEditor";
import { ExportPanel } from "./ExportPanel";
import { CrossSection } from "./CrossSection";
import { TagTable } from "./TagTable";
import { ChangesPanel } from "./ChangesPanel";
import { NodeDetails, RoadDetails } from "./RoadDetails";
import { Legend, SettingsPanel } from "./SettingsPanel";
import { readSettings, writeSettings, type MapStyleChoice, type ViewSettings } from "./settings";
import { webOf, type OsmConfig } from "./osm-auth";
import { EditorEngine, MIN_LOAD_ZOOM } from "./engine";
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

const SHORTCUTS: [string, string][] = [
  ["Click / Shift-click", "select a road / add to the selection"],
  ["Right-drag or Ctrl-drag", "orbit and tilt"],
  ["]  [", "add / remove a forward lane"],
  ["Shift+]  Shift+[", "add / remove a backward lane"],
  ["PageUp  PageDown", "raise / lower one layer"],
  ["B  T", "bridge / tunnel"],
  ["O", "two-way → oneway → reversed"],
  ["F", "frame the selection"],
  ["Ctrl+Z  Ctrl+Shift+Z", "undo / redo"],
  ["Esc", "clear the selection"],
];

export function LaneEditor(props: LaneEditorProps) {
  const { source, mapStyle, initialView } = props;
  const driveSide = props.driveSide ?? driveSideAt(initialView.longitude, initialView.latitude);
  const engine = useMemo(() => new EditorEngine(source, driveSide, props.draftKey === undefined ? `lanework:draft:${source.id}` : props.draftKey), [source, driveSide, props.draftKey]);
  const [tick, setTick] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [selection, setSelectionState] = useState<number[]>(props.initialSelection ?? []);
  const [zoom, setZoom] = useState(initialView.zoom);
  const [beforeId, setBeforeId] = useState<string | undefined>();
  const [panel, setPanel] = useState<"road" | "changes" | "help" | "view" | "style" | "export">("road");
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
  const [roadTab, setRoadTab] = useState<"lanes" | "details">("lanes");
  const [selectedNode, setSelectedNode] = useState<number | null>(null);
  const [hoverNode, setHoverNode] = useState<number | null>(null);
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
  const overlayRef = useRef<MapboxOverlay | null>(null);
  const onOverlay = useCallback((o: MapboxOverlay) => {
    overlayRef.current = o;
  }, []);
  const selectionChange = useRef(props.onSelectionChange);
  selectionChange.current = props.onSelectionChange;

  const setSelection = useCallback((ids: number[]) => {
    setSelectionState(ids);
    if (ids.length) setSelectedNode(null);
    selectionChange.current?.(ids);
  }, []);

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
    props.onViewChange?.({ longitude: c.lng, latitude: c.lat, zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing() });
  }, [engine, props]);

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

  // ---- layers (rebuilt on engine updates, hover and selection only)
  const hiddenVersion = engine.hiddenVersion;
  const hidden = useMemo(() => engine.hiddenIds(), [engine, hiddenVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const mode = colorMode(settings.colorBy);
  const colorOf = useMemo(() => {
    if (mode.id === "lanes") return undefined;
    return (way: number) => {
      const t = engine.session.tagsOf(way);
      return t ? mode.colorOf(t) : null;
    };
  }, [engine, mode]);
  const layers = useMemo(() => {
    const sel = selection.map((id) => engine.mesh(id)).filter((m) => !!m);
    return editorLayers(
      engine.tileMeshSets(),
      engine.liveMeshSet(),
      { hidden, hiddenVersion, beforeId, pickable: true, colorOf, colorVersion: `${mode.id}:${palette.style.name}:${JSON.stringify(palette.kind)}:${JSON.stringify(palette.outline)}`, paint: settings.paint, nodes: settings.nodes ? engine.nodes() : undefined, palette },
      {
        hover: hover !== null && !selection.includes(hover) ? engine.mesh(hover) ?? null : null,
        selected: sel,
        issues: engine.issueMeshes(),
      },
      selectedNode,
    );
  }, [engine, tick, hover, selection, hidden, hiddenVersion, beforeId, colorOf, mode.id, settings.paint, settings.nodes, selectedNode, palette]); // eslint-disable-line react-hooks/exhaustive-deps

  // Picking is ours, on MapLibre's own pointer events: one GPU pick per animation frame while the pointer moves
  // (deck's interleaved event path does not reach its handlers in every MapLibre version).
  const pickAt = useCallback((x: number, y: number): { way: number | null; node: number | null } => {
    const info = overlayRef.current?.pickObject({ x, y, radius: 3 });
    const o = info?.object as { way?: number; coord?: unknown; id?: number } | undefined;
    if (o?.coord !== undefined && typeof o.id === "number") return { way: null, node: o.id };
    return { way: o?.way ?? null, node: null };
  }, []);
  const hoverFrame = useRef(0);
  const onMouseMove = useCallback(
    (e: MapLayerMouseEvent) => {
      if (hoverFrame.current) return;
      const { x, y } = e.point;
      hoverFrame.current = requestAnimationFrame(() => {
        hoverFrame.current = 0;
        const { way: id, node } = pickAt(x, y);
        setHover((h) => (h === id ? h : id));
        setHoverNode((h) => (h === node ? h : node));
        const canvas = mapRef.current?.getMap().getCanvas();
        if (canvas) canvas.style.cursor = id !== null || node !== null ? "pointer" : "";
      });
    },
    [pickAt],
  );
  const onMouseOut = useCallback(() => {
    setHover(null);
    setHoverNode(null);
  }, []);

  const onMapClick = useCallback(
    (e: MapLayerMouseEvent) => {
      const { way: id, node } = pickAt(e.point.x, e.point.y);
      const shift = !!e.originalEvent?.shiftKey;
      if (node !== null) {
        setSelection([]);
        setSelectedNode(node);
        setPanel("road");
        return;
      }
      if (id === null) {
        if (!shift) {
          setSelection([]);
          setSelectedNode(null);
        }
        return;
      }
      setPanel("road");
      if (shift) setSelection(selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id]);
      else setSelection([id]);
    },
    [selection, setSelection, pickAt],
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
      m.fitBounds([[w, s], [e, n]], { padding: { top: 80, bottom: 80, left: props.chromeless ? 80 : 420, right: 80 }, pitch: Math.max(45, m.getPitch()), bearing: m.getBearing(), maxZoom: 19, duration: 600 });
    },
    [engine, props.chromeless],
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
        return setSelection([]);
      }
      if (e.key === "?") return setPanel((p) => (p === "help" ? "road" : "help"));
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
  }, [engine, selection, edit, frame, driveSide, setSelection]);

  // ---- panels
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
  const found = useMemo(() => (search.length >= 2 ? engine.findByName(search, 12) : []), [engine, search, tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const node = selectedNode !== null ? engine.node(selectedNode) : undefined;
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
    if (!selection.length)
      return (
        <div className="lw-empty">
          <p>Click a road to see its lanes and everything OSM knows about it. Shift-click selects more than one.</p>
          <p className="lw-muted">Raised roads stand on their decks; tunnels are see-through. Dots are signals, crossings, stops and bus stops: click one for its tags.</p>
          {settings.colorBy !== "lanes" && (
            <>
              <div className="lw-section-title">{mode.label}</div>
              <Legend colorBy={settings.colorBy} palette={palette} />
            </>
          )}
          <p className="lw-muted">View changes the basemap and what roads are coloured by. Press ? for the keyboard shortcuts.</p>
        </div>
      );
    if (!tags || !lanes)
      return (
        <div className="lw-empty">
          <p>
            {selection.length} roads selected. Lane, layer, bridge, tunnel and oneway keys apply to all of them.
          </p>
          <div className="lw-row">
            <button onClick={() => edit("Raise one layer", (t) => shiftLayer(t, 1))}>Layer +1</button>
            <button onClick={() => edit("Lower one layer", (t) => shiftLayer(t, -1))}>Layer −1</button>
            <button onClick={() => edit("Add forward lane", (t) => addLane(t, "forward", driveSide))}>+ lane ▲</button>
            <button onClick={() => edit("Remove forward lane", (t) => removeLane(t, "forward", driveSide))}>− lane ▲</button>
          </div>
        </div>
      );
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
            Lanes and height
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
        ) : (
        <>
        <CrossSection palette={palette} tags={tags} lanes={lanes} driveSide={driveSide} edit={edit} />
        <div className="lw-section">
          <div className="lw-section-title">Height</div>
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
        </div>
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
        )}
      </>
    );
  };

  return (
    <div className="lw-root">
      <MapGL
        ref={mapRef}
        initialViewState={{ pitch: 55, bearing: -20, ...initialView }}
        mapStyle={style.url}
        maxPitch={80}
        onLoad={onLoad}
        onMoveEnd={updateView}
        onMouseMove={onMouseMove}
        onMouseOut={onMouseOut}
        onClick={onMapClick}
        attributionControl={{ compact: true, customAttribution: source.attribution }}
        style={{ position: "absolute", inset: 0 }}
      >
        <DeckOverlay
          interleaved
          onOverlay={onOverlay}
          // React's dev double mount adds the overlay twice to one map: reuse the map's luma device, never a second one
          deviceProps={{ _reuseDevices: true } as never}
          layers={layers}
        />
        <NavigationControl position="bottom-right" visualizePitch />
      </MapGL>

      {!props.chromeless && (
        <>
          <div className="lw-toolbar">
            <span className="lw-brand">Lanework</span>
            {props.toolbar}
            <div className="lw-search">
              <input placeholder="Find a road (name, ref, way id)" value={search} onChange={(e) => setSearch(e.target.value)} spellCheck={false} />
              {found.length > 0 && (
                <ul>
                  {found.map((id) => {
                    const t = engine.session.tagsOf(id)!;
                    return (
                      <li key={id}>
                        <button
                          onClick={() => {
                            setSelection([id]);
                            setPanel("road");
                            setSearch("");
                            frame([id]);
                          }}
                        >
                          {t.name ?? t.ref} <span className="lw-muted">{t.highway} · w{id}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <button disabled={!engine.session.canUndo()} onClick={() => engine.session.undo()} title={`Undo ${engine.session.undoLabel() ?? ""} (Ctrl+Z)`}>
              ↶
            </button>
            <button disabled={!engine.session.canRedo()} onClick={() => engine.session.redo()} title={`Redo ${engine.session.redoLabel() ?? ""} (Ctrl+Shift+Z)`}>
              ↷
            </button>
            <button className={panel === "changes" ? "lw-on" : ""} onClick={() => setPanel(panel === "changes" ? "road" : "changes")}>
              Changes{changes.length ? ` (${changes.length})` : ""}
            </button>
            <button className={panel === "style" ? "lw-on" : ""} onClick={() => setPanel(panel === "style" ? "road" : "style")} title="the street style: colours, outlines, markings (shared with the city map and the streets pipeline)">
              Style
            </button>
            <button className={panel === "export" ? "lw-on" : ""} onClick={() => setPanel(panel === "export" ? "road" : "export")} title="the streets as GeoJSON, GLB or an SVG plan">
              Export
            </button>
            <button className={panel === "view" ? "lw-on" : ""} onClick={() => setPanel(panel === "view" ? "road" : "view")} title="basemap, colours, heights, what is shown">
              View
            </button>
            <button className={panel === "help" ? "lw-on" : ""} onClick={() => setPanel(panel === "help" ? "road" : "help")} title="keyboard shortcuts (?)">
              ?
            </button>
          </div>

          <div className="lw-panel">
            {panel === "road" && roadPanel()}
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
                osm={props.osm}
                onUploaded={(ids) => engine.commitUploaded(ids)}
              />
            )}
            {panel === "style" && <StyleEditor style={streetStyle} base={baseStyle} render={render} setRender={setRender} onChange={setStreetStyle} />}
            {panel === "export" && (
              <ExportPanel
                view={() => {
                  const b = mapRef.current?.getMap().getBounds();
                  return engine.meshesIn(b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : undefined);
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
                <p className="lw-muted">Edits are kept in this browser until you discard them. Export them from Changes to JOSM, an .osc file or a JSON patch.</p>
              </div>
            )}
          </div>

          <div className="lw-statusbar">
            {zoom < MIN_LOAD_ZOOM ? (
              <span>Zoom in to load roads</span>
            ) : (
              <span>
                {stats.ways.toLocaleString()} roads · {stats.lanes.toLocaleString()} lanes
                {loading ? ` · loading ${loading} tile${loading === 1 ? "" : "s"}…` : ""}
                {errors.length ? ` · ${errors.length} tile${errors.length === 1 ? "" : "s"} failed` : ""}
              </span>
            )}
            <span className="lw-muted">
              build {stats.lastBuildMs.toFixed(0)} ms · edit {stats.lastEditMs.toFixed(1)} ms
            </span>
            {hoverNode !== null && engine.node(hoverNode) && (
              <span className="lw-hover">
                {Object.entries(engine.node(hoverNode)!.tags)
                  .filter(([k]) => k === "highway" || k === "crossing" || k === "name" || k === "railway")
                  .map(([k, v]) => `${k}=${v}`)
                  .join(" · ")}
              </span>
            )}
            {hoverTags && (
              <span className="lw-hover">
                {hoverTags.name ?? hoverTags.ref ?? hoverTags.highway}
                {hoverTags.lanes ? ` · ${hoverTags.lanes} lanes` : ""}
                {levelOf(hoverTags) !== 0 ? ` · layer ${levelOf(hoverTags)}` : ""}
              </span>
            )}
            {engine.pendingDraftWays() > 0 && <span className="lw-muted">{engine.pendingDraftWays()} drafted roads not loaded yet</span>}
          </div>
        </>
      )}
    </div>
  );
}
