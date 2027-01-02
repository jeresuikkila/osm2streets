# Lanework architecture

Lanework is a 3D editor for the lane-level attributes of OpenStreetMap roads: how many lanes a road has and which way
they go, what each lane is for (general traffic, bus, bike, parking, turn), how wide the road is, its sidewalks, and
how high it sits (bridges, overpasses, tunnels, layers). It shows every road the way the tags describe it, as lanes on
a 3D map, and redraws a road the moment one of its tags changes, so the tags and the picture never disagree.

Two tenets decide every trade-off below:

1. **Performance.** A city's worth of roads on screen at 60 fps, a change drawn in the same frame, nothing loaded that
   the view does not need.
2. **Usability in 3D.** Roads at their real height, a camera that orbits and tilts without fighting the user, every
   common edit one click or one key away, and a cross-section of the selected road you can edit directly.

## What it is (and is not)

| It is | It is not (yet) |
| --- | --- |
| A tag editor with a live 3D lane model | A geometry editor (moving nodes, drawing roads) |
| Lanes, turn lanes, bus / bike / parking / sidewalks, widths, layer / bridge / tunnel / incline | Turn restrictions, intersections' inner geometry |
| An exporter to JOSM (remote control), osmChange (`.osc`) and a JSON patch, and a direct OSM uploader (OAuth 2, off until an app is registered) | A replacement for JOSM's validator and conflict editor |
| Data-source agnostic: GeoParquet extracts first | Bound to any one server |

JOSM stays the recommended path for large batches: it already does conflict resolution and validation, and reviewing
a batch of lane edits there is what the OSM community expects from a new tool. The direct uploader (*Sending edits to
OSM*, below) is for small, reviewed change sets, and goes to the OSM dev server until the host points it at the live
API.

## Layers of the package

```
lanework/src/
  core/         pure TypeScript, no DOM, no WebGL: runs in Node tests and in a Web Worker
    types.ts      Way, Node, Lane, Area, the edit types
    tags.ts       tag parsing helpers (lists "a|b|c", numbers with units, yes/no)
    lanes.ts      tags -> ordered lanes (the lane model), driving side aware
    lane-ops.ts   cross-section edits -> tag changes (add / remove a lane, cycle a lane's use, turn arrows, ...)
    heights.ts    tags + topology -> a height per vertex (decks, ramps landing at junctions, tunnels)
    geometry.ts   local metre frame, polyline offsets with mitre joins, lane strips as 3D polygons
    topology.ts   shared-coordinate junctions (the extracts have no node ids on ways)
    validate.ts   tag consistency checks (lanes vs lanes:forward + lanes:backward, turn:lanes counts, ...)
    history.ts    edits as tag diffs per way: undo / redo, the change set, drafts
    export.ts     change set -> JOSM remote-control URLs, osmChange XML, JSON patch
    upload.ts     changeset tags and comment, the create / upload / close calls (fetch injected)
    streets-style.ts the shared street style (geometry + paint per render style), presets, merge / diff / validate
    outputs.ts    the street model as streets GeoJSON (the pipeline's schema), GLB and an SVG plan
  data/
    source.ts     the DataSource interface; which z14 tiles cover a view
    geoparquet.ts GeoParquet extracts through any SQL runner (DuckDB-WASM in the browser, DuckDB in Node)
    wkb.ts        WKB -> coordinates (no spatial extension needed)
  render/
    layers.ts     deck.gl layers and lane colours: lanes, decks, height stems, paint, tagged nodes, selection, hover
    color-by.ts   "colour roads by" modes and their legends (road class, lane count, speed, surface, level, tagging)
  ui/
    engine.ts       state outside React: tile loading (cached, ways deduplicated across tiles), meshes, live set, drafts
    LaneEditor.tsx  the whole editor as one React component (map, panels, keyboard)
    CrossSection.tsx the selected road's lanes, editable
    TagTable.tsx     every tag, editable
    ChangesPanel.tsx the change set, validation, export and upload
    RoadDetails.tsx  everything about a road or node: grouped tags with wiki links, geometry, junctions, nodes, OSM now
    SettingsPanel.tsx the View panel: basemap, colour by + legend, heights and exaggeration, what is shown
    settings.ts      view settings, kept per browser
    osm-auth.ts      OAuth 2 + PKCE sign-in in a popup, token per API server
    StyleEditor.tsx  the street style, edited live (paint) or marked "rebuild needed" (geometry); load / save JSON
    ExportPanel.tsx  roads in view or the selection as streets GeoJSON, GLB, SVG
  oauth-callback.html the redirect page the host serves (hands the code back to the editor window)
    lanework.css     plain CSS, `lw-` prefixed, light and dark: no Tailwind or host styles needed
  index.ts
```

Rules that keep it self-contained: nothing under `lanework/` imports from a host app; the host hands in
what it owns (the data source, the basemap style URL, the initial camera) as props. Peer dependencies only: React,
react-map-gl + MapLibre, deck.gl. `core/` has no dependencies at all.

## Data

### The DataSource interface

```ts
interface DataSource {
  id: string;                       // shown in the UI and stamped on exports
  attribution: string;              // "© OpenStreetMap contributors (ODbL)"
  tileZoom: number;
  loadTile(x: number, y: number, signal: AbortSignal): Promise<{ ways: RawWay[]; nodes?: RawNode[] }>;
}
interface RawWay { id: number; tags: Record<string, string>; coords: [lon, lat][] }
interface RawNode { id: number; tags: Record<string, string>; coord: [lon, lat] }
```

A source returns OSM ways with their tags and coordinates for one web-mercator tile, and optionally the tagged nodes
(crossings, traffic signals, stop and give-way signs, bus stops, street lamps): they are drawn as dots, listed on the
roads whose vertices they sit on (matched by bit-identical coordinates, like junctions) and shown read-only. Ways that cross a tile edge come
back from both tiles whole; the loader keeps one copy by id. Other sources fit the same shape later: the OSM API's
`/map` call (live data, small areas), an Overpass query, a local `.osm.pbf` read in a worker, a vector tile set.

### GeoParquet extracts (the first source)

`roads.parquet` of a city extract (`data.sisumaps.com/osm/<city>/latest/`, GeoParquet 1.1, Hilbert-sorted with a
`bbox` covering column). A tile is one query:

```sql
SELECT osm_id, map_keys(tags) k, map_values(tags) v, geometry
FROM read_parquet('<url>')
WHERE osm_type = 'way' AND highway IS NOT NULL
  AND bbox.xmax >= W AND bbox.xmin <= E AND bbox.ymax >= S AND bbox.ymin <= N
```

DuckDB pushes the bbox filter down to row-group statistics, so a z14 tile reads a few row groups by HTTP range
request (a few MB of a 77 MB file). Geometry stays WKB and is decoded in TypeScript (`wkb.ts`), so DuckDB's spatial
extension is not needed. The source takes a `query(sql) => rows` function, not DuckDB itself: the host owns the
DuckDB-WASM instance (sisumaps already has one for `/tools/osm`), tests run it on Node DuckDB.

**Topology.** The extracts keep OSM tags and geometry but not node ids on ways. Junctions are found by shared
coordinates (the same OSM node gives bit-identical coordinates in every way that uses it), which is what heights need
(where a ramp lands) and what the cross-section needs (which roads meet here). Exports therefore name ways only, and
an osmChange is made by fetching the way's current version and node list from the OSM API at export time.

## The lane model (tags → lanes)

`lanes.ts` turns a way's tags into an ordered list of lanes, left to right looking along the way's direction:

```
sidewalk | parking | cycle | bus | backward driving lanes | centre turn | forward driving lanes | bus | cycle | parking | sidewalk
```

mirrored for left-hand traffic (the driving side is a property of the area). It reads `oneway` (with the implied
oneways of motorways and roundabouts), `lanes`, `lanes:forward` / `:backward` / `:both_ways`, `turn:lanes[:forward|
:backward]`, `bus:lanes` / `psv:lanes`, `busway[:left|:right|:both]`, `cycleway[:left|:right|:both]` (lane / track /
share_busway / separate), `parking[:left|:right|:both]` and the older `parking:lane:*`, `sidewalk[:left|:right|:both]`,
`width`, `width:lanes`, and paths (`footway`, `cycleway`, `path`, `steps`, `pedestrian`) as one lane of their use.
Defaults when a tag is missing follow osm2streets' (its `osm2lanes` and highway-type widths), so a road with no lane
tags looks like it does on the sisumaps city map.

Each lane carries its use, direction, width, turn arrows and **where its value came from** (`tag` or `default`), which
the cross-section shows: a default is drawn hatched, so the user sees what is guessed and what is tagged.

Why a TypeScript lane model instead of osm2streets compiled to WebAssembly: editing needs the model per way in well
under a millisecond, on every keystroke, in a worker or the main thread, without node topology. osm2streets is the
better model of intersections and stays the reference (phase 3 runs it as an optional engine on the edited area);
`lanes.ts` is a port of the parts that depend only on one way's tags, with tests from the same cases.

## Heights (tags → metres)

`heights.ts` gives every vertex of every way a height, the same rules as the sisumaps streets pipeline
(not in this repository) in reduced form:

- A deck is `bridge=*` (any but `no`) or `layer > 0`: `layer × level_m` (6.5 m), at least one level for a bridge.
- `tunnel=*` or `layer < 0`: drawn at the street level, translucent and dashed (it is under the ground), and `covered`.
- A deck lands where it meets the street level: its height ramps from a junction with a street-level road at `grade`
  (5 %), capped at the deck height, so a short bridge between two junctions forms an arch and a long viaduct a flat
  deck with two ramps. Decks that meet decks of the same layer keep their height through the junction.
- `incline` is shown on the cross-section and kept in the change set; it does not move vertices.

The rules are a pure function of the tags and the junctions, so changing `layer` redraws the road and its ramps in
the same frame. Explicit heights (`ele`, survey data, LiDAR decks) are a data-source concern for later.

## Rendering (performance)

deck.gl interleaved in MapLibre (`MapboxOverlay`, `interleaved: true`), so roads share the basemap's depth buffer and
3D buildings from the host can be added later.

- **Tiles are the unit of work.** The visible z14 tiles load in parallel (at most 4 queries at a time, the nearest
  first, aborted when the view leaves them), and each tile becomes its own set of layers: lanes as one
  `SolidPolygonLayer` of 3D polygons (z per vertex, no extrusion), decks as an extruded layer, height stems and lane
  lines as `PathLayer`s. Tessellation runs once per tile; moving the camera never rebuilds geometry.
- **An edit touches one way, not a tile.** Edited ways and their junction neighbours (whose ramps may move) are
  hidden from their tile's layers by colour alone (only the colour attribute is re-uploaded) and drawn by a small
  `live` set from their current tags. Undo, redo and every key press rebuild a few polygons, not thousands
  (measured: under 1 ms per edit in Midtown).
- **Hover and selection** are drawn as their own small layers from the picked way: nothing in the big layers changes
  when the pointer moves. Picking is deck.gl's GPU picking, called from MapLibre's own pointer events at most once
  per animation frame.
- **Local metres.** Offsets and mitres are computed in a local east-north frame per way (cos(lat) scaled), then back
  to lon/lat with z in metres: cheap, exact enough at city scale.
- **Budgets.** A z14 tile of Midtown Manhattan (3.9k ways, 5.4k lane polygons) builds in ~70 ms in Node (the test
  suite measures it on a recorded tile) and ~25-60 ms in the browser; the target is under 16 ms per edit end to end
  (under 1 ms measured). `bench/` measures both on recorded tiles in phase 2.

## Usability in 3D

- **Camera.** MapLibre's: drag pans, right-drag (or Ctrl-drag) orbits and tilts, wheel zooms to the pointer. `F`
  frames the selection from 45 degrees. The view starts tilted at 50 degrees, so heights read immediately.
- **Height cues.** Raised roads stand on vertical stems at their vertices and a deck slab under their lanes; the
  shadow-free lane colours keep a deck readable against the street under it.
- **Picking.** Hover highlights the road under the pointer and names it; click selects; Shift-click adds to the
  selection (bulk edits apply to every selected road). `Esc` clears.
- **Cross-section.** The selected road drawn as lanes across, left to right along its direction, with an arrow per
  lane. Click a lane to change its use; `+` / `−` on each side add or remove lanes; turn arrows per lane; the widths
  in metres. Defaults are hatched until tagged.
- **Keyboard.** `[` / `]` remove / add a forward lane (`{` / `}` backward), `PageUp` / `PageDown` raise / lower the layer, `B` bridge, `T` tunnel,
  `O` cycles oneway, `Ctrl+Z` / `Ctrl+Shift+Z` undo / redo, `F` frame, `Esc` deselect, `?` lists them.
- **Tags never hidden.** Every tag of the selection stays editable in a plain table under the cross-section: the lane
  model is a view of the tags, never a second copy.
- **Validation as you go.** Inconsistent tags (lane counts that do not add up, `turn:lanes` with the wrong number of
  entries, a bridge with a negative layer) show on the road in the map and in the changes panel.

## Edits and export

An edit is a tag diff on one or more ways (`{ wayId, before, after }`); the history is a stack of them, so undo / redo
are exact and a draft is the list of diffs (kept in the browser's storage per data source, restored on reload). The
change set is the net diff per way against the loaded data.

Exports:

1. **JOSM.** One remote-control call per way: `http://127.0.0.1:8111/load_object?objects=w<id>&addtags=k=v|k2=` (an
   empty value removes the tag). JOSM loads the current way from OSM, applies the tags, and the user reviews and
   uploads with JOSM's own validator and changeset comment.
2. **osmChange (`.osc`).** The current version and node list of each way from the OSM API (`/api/0.6/ways?ways=...`),
   our tags applied, written as `<modify>`: loads into JOSM or any OSM tool, and refuses ways whose current tags
   changed under us since the extract (a conflict, listed).
3. **JSON patch.** `{ source, build, ways: [{ id, set, remove }] }`, for pipelines (the sisumaps streets pipeline can
   take it as an overlay before osm2streets runs, so the city map shows edits before they are in OSM).

## Street style and outputs

One style file styles lane-level streets wherever they are drawn or written: Lanework, the sisumaps city map and the
streets pipeline (osm2streets → streets-pack, whose JSON Schema `streets-style.json` is the source of truth;
`core/streets-style.ts` is its TypeScript side, kept by hand in the same names). It is keyed by the pipeline's street
kinds (road, junction, bus, bike, parking, sidewalk, path, curb, rail, white, yellow, zebra, deck, pier) and has two
parts:

- `geometry`, baked in when streets are built (sidewalk band, zebra bars, simplify tolerance, curb and paint lift,
  deck thickness, pier spacing, level rules, which kinds are emitted). The editor marks a change "rebuild needed".
- `paint`, applied when drawing: per kind a fill, opacity, outline and visibility, for each render style (`default`,
  `clay`, `night`, `iso`); the other render styles are partial over `default`.

Lanework paints its lanes as those kinds (driving, turn and shoulder lanes as road; footways, paths and steps as
path; lane and edge lines white, centre lines yellow; decks and their stems as deck and pier), so a style looks the
same here and on the city map. A city ships a partial file over the default; the editor keeps the user's changes as
the smallest override (`diffStreetStyle`) and saves either that or the full style.

Outputs (`core/outputs.ts`, the Export panel) write what is drawn, edits included, for the roads in view or the
selection, every format with the same properties as the pipeline's (`k`, `z`, `t`, `way`, `hw`, `level`; the
pipeline also has `road`, its own road id, which Lanework does not have):

- **Streets GeoJSON**: polygons, heights as third coordinates where off the street level, decks and piers with `t`:
  loads in the city map with `?streets=<URL>`, QGIS and DuckDB.
- **GLB**: one mesh per kind with the style's colour as its material, flat shaded, metres around the area's centre.
- **SVG plan**: top-down, 1 unit = 1 m, north up, with the style's fills and outlines.

The pipeline writes the same formats (and PMTiles, GeoParquet) for whole cities with `streets-pack --format`.

## Sending edits to OSM

The change set can go straight to the OSM API (0.6) from the browser; there is no Lanework server.

- **Sign-in: OAuth 2 with PKCE**, the way iD does it. The host registers an OAuth 2 application on the OSM server
  (`/oauth2/applications`: not confidential, scopes `read_prefs` and `write_api`, redirect URI = the host's copy of
  `oauth-callback.html`) and passes its client id in `osm={{ api, clientId, redirectUri }}`. Sign-in opens the
  authorize page in a popup; the callback page posts the code back to the editor window (same origin), which
  exchanges it with its code verifier for a token. The token is kept in `localStorage` per API server; a 401 signs
  out. No client secret exists anywhere.
- **Dev server first.** The default API is `https://master.apis.dev.openstreetmap.org` (its own accounts and data:
  the ways of a production extract are not there, so a dev upload of them fails with 404 / 409 as it should). Testing
  a real upload there means creating test ways on the dev server and loading them through a source that reads it
  (the OSM API source, phase 4). The host switches to `https://api.openstreetmap.org` with its own registered app
  once the flow has been checked.
- **Review before upload.** The Changes panel lists every way with its tag diff and validation; the upload needs
  "I checked every change", no validation errors, a changeset comment (suggested from the diff: "Lanes and road
  levels on 3 roads (Park Avenue…)"), hashtags (`#lanework` by default) and an optional `source`. `created_by` is
  `Lanework <version>`. A confirm dialog names the server and the account.
- **Conflicts.** Before opening a changeset, the current version of every changed way is read with the token (a fresh
  read). A way whose current tags differ from what we loaded on any key we change is left out and listed (edit it
  again after reloading); a deleted way is left out. Other keys changed by someone else are kept: our diff is applied
  on the current tags, with the current version and node list, so nothing of theirs is lost.
- **One changeset, one osmChange.** `PUT /changeset/create` with the comment tags, `POST /changeset/{id}/upload`
  with every `<modify>` (all or nothing on the server), `PUT /changeset/{id}/close`, also after a failure. The diff
  result's new versions are read; the uploaded ways' tags become their loaded tags (`EditSession.commit`: they leave
  the change set and the undo stack) and their tiles are rebuilt.
- **Limits and etiquette.** The API's own limit is 10,000 elements per changeset; Lanework keeps a change set to what
  a person can review (the panel shows every way) and recommends JOSM for anything larger. No automated or bulk
  uploads: those follow the OSM Automated Edits code of conduct, which this tool is not for.

Not yet: splitting a way where its lanes change (geometry edits), editing nodes (crossings, signals), uploading to a
changeset left open across sessions, and a side-by-side conflict view (JOSM does that today).

## Phases

1. **Done.** Core (lanes, heights, validation, history, export) with tests, GeoParquet source, tile loader, the
   deck.gl layers, the editor component, the sisumaps host page `/tools/lanes`.
2. **Speed and polish.** Lane building in a Web Worker (core is already DOM-free), `bench/`, turn arrows painted on
   the lanes, multi-select bulk ops, drafts shared per account (host-side storage), the streets pipeline taking the
   JSON patch.
3. **Fidelity.** osm2streets (`osm2streets-js`, WebAssembly) as an optional engine for the selected area: real
   intersections and the city map's exact geometry, side by side with the live lane model.
4. **Open source.** In the osm2streets repository (done), an npm package, a standalone demo
   page with the OSM API source (live data, and the dev server for upload tests).

## Licence

Apache-2.0 (the same as osm2streets). Data shown is © OpenStreetMap contributors (ODbL); exports are derived data
under the ODbL.
