# Lanework

A 3D editor for the lanes, widths and heights of OpenStreetMap roads. Every road is drawn as the lanes its tags
describe, at the height its `layer` / `bridge` / `tunnel` tags put it, and redrawn the moment a tag changes. Select
a road, edit its cross-section (lanes per direction, bus and bike lanes, turn arrows, parking, sidewalks), raise it a
layer, then export the change set to JOSM, an osmChange file or a JSON patch, or upload it to OSM yourself. The View
panel switches the basemap, colours roads by class, lane count, speed limit, surface, level or how well their lanes
are tagged, exaggerates heights and hides paint, paths, tunnels or the tagged nodes; a road's Details tab shows every
tag grouped with wiki links, its length, the roads it meets, the signals and crossings on it, and its current
version in OSM. The Style panel edits the street style (colours, opacity, outlines per kind and render style; the same
file the sisumaps city map and streets pipeline use), and Export writes the roads in view or the selection as streets
GeoJSON, GLB or an SVG plan in that style.

Two tenets: **performance** (a city's roads at 60 fps, an edit drawn in the same frame) and **usability in 3D**
(tilted from the start, raised roads on their decks, every common edit one click or one key). The design, data model
and roadmap are in [ARCHITECTURE.md](ARCHITECTURE.md).

Status: early (0.1). A self-contained React package: it imports nothing from the Rust crates or from the apps that
host it. [sisumaps](https://sisumaps.com) is the first host. It is not the *Lane Editor* page of `web/`, which shows how
osm2lanes reads one way's tags.

## Install

It is not on npm yet. pnpm installs it from this repository, pinned to a commit:

```json
"lanework": "github:jeresuikkila/osm2streets#<commit>&path:/lanework"
```

It ships as TypeScript source, so the host's bundler compiles it (Vite does as it is; if it is rendered on the server,
list it in `ssr.noExternal`).

## Use

```tsx
import { LaneEditor, geoParquetSource } from "lanework";
import "maplibre-gl/dist/maplibre-gl.css";

const source = geoParquetSource({
  id: "osm:new-york@20261104",
  url: "https://data.sisumaps.com/osm/new-york/20261104/roads.parquet",
  query: (sql) => runOnDuckDB(sql), // rows: { id, k: string[], v: string[], geometry: Uint8Array (WKB) }
});

<div style={{ height: "100vh" }}>
  <LaneEditor source={source} mapStyle="https://tiles.example.com/style.json" initialView={{ longitude: -73.9855, latitude: 40.7565, zoom: 16.4 }} />
</div>;
```

Optional props: `mapStyles` (basemaps for the View panel, `{ id, label, url }[]`), `osm` (uploads: `{ api, clientId,
redirectUri, label }`; serve `oauth-callback.html` at `redirectUri` and register an OAuth 2 app on that OSM server,
ARCHITECTURE.md *Sending edits to OSM*), `liveApi` (where Details reads a way's current version), `streetStyle` (the
style to start from, e.g. a city's; `parseStreetStyle` reads a file), `assistant` (the chat that fixes an area:
`{ transport }`, your model access as one request per step; your server adds `SYSTEM_RULES` and `TOOL_DEFS` from
`lanework/llm` and forwards the conversation to a model, ARCHITECTURE.md *The assistant*; without it there is no chat),
`projects` (saved, shareable work: your `ProjectStore`, the open project, `canSave`, `onOpen`, `onCreated`;
ARCHITECTURE.md *Projects*; without it drafts stay in the browser).

Any data source fits: implement `DataSource.loadTile(x, y, signal)` returning `{ ways, nodes? }` (ways `{ id, tags,
coords }`, tagged nodes `{ id, tags, coord }`) for a web-mercator tile (`src/data/source.ts`); an optional
`scan(signal)` (every way a tag check could flag, `{ id, tags, at }`) turns on the Issues panel's *Whole area*. The core (`lanework/core`: lane model, heights, edits, exports) has no
dependencies and runs in Node and in workers.

Peer dependencies: React 18+, react-map-gl 8 with MapLibre GL, deck.gl 9.

## Keys

| Key | |
| --- | --- |
| Click / Shift-click | select a road / add to the selection; click where roads meet for the junction |
| `V` `H` | the Select tool, the Height tool (drag a road up or down) |
| Delete | remove the selected height pin |
| Right-drag, Ctrl-drag | orbit and tilt |
| `]` `[` | add / remove a forward lane (`}` `{` backward) |
| PageUp / PageDown | raise / lower one layer |
| `B` `T` `O` | bridge, tunnel, cycle oneway |
| `N`, Shift+`N` | go to the next / previous problem Lanework found |
| `F` | frame the selection |
| Ctrl+Z, Ctrl+Shift+Z | undo, redo |
| `/` | search for a street |
| Esc, `?` | clear the selection, list the keys |

## Develop

```sh
cd lanework
npm ci
npm test            # core and upload tests (node:test via tsx; the upload runs on a fake fetch)
npm run typecheck
```

`test/fixtures/midtown-tile.json` (not committed) is a real z14 tile for the build benchmark in the tests; write it
with DuckDB from any OSM GeoParquet extract (the query is `tileSql` in `src/data/geoparquet.ts`, rows as
`{ id, tags, wkb: <hex> }`). The test is skipped without it.

## Licence

Apache-2.0 (LICENSE). Map data shown and exported is © OpenStreetMap contributors, ODbL.
