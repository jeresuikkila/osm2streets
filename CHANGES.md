# Changes

## Unreleased (jeresuikkila/osm2streets fork)

### Lanework
- Add [`lanework`](lanework), a 3D editor for the lanes, widths and heights of OpenStreetMap roads (a self-contained TypeScript / React package, moved here from the sisumaps repository)
- Lanework: continuous road height profiles with a Height tool, junction surfaces, a panel of likely tagging problems (in view or over the whole area) with fixes, street search, saved projects (the host stores them), uploads kept in the project, an optional assistant (the host supplies the model), and a new layout that works on a phone

### Stability, Determinism & Core API
- Rust edition 2024 (minimum Rust 1.85) for every crate except `osm2streets-py` (kept on 2021 for `pyo3` 0.17 macro compatibility)
- Declare `license = "Apache-2.0"` across all workspace crates and add `NOTICE`
- Roads tagged `lanes:bus` (or another per-mode lane count) without `lanes`, and lanes tagged `width=0`, no longer evaluate to zero metres wide or panic during rendering
- Renderers skip a road or lane whose outline isn't a valid polygon instead of panicking (via `jeresuikkila/geom`'s `try_make_polygons`)
- Footway and path outlines skip a side that a sharp bend makes impossible to shift, instead of panicking
- Sidewalk corners are omitted at intersections where a road edge can't be shifted, instead of panicking (`RoadEdge::try_calculate`)
- Deterministic stop-line matching order so repeated runs over large cities produce byte-identical output
- Direct `Vec<Feature>` renderers (`network_features`, `lane_polygon_features`, `lane_marking_features`, `intersection_marking_features`) to avoid intermediate JSON serialization/parsing
- Stamp `road`, `intersection`, and `layer` properties onto all lane and intersection marking features so 3D pipelines can place markings on bridges, overpasses, and ramps directly
- Pre-import hooks `osm_to_street_network_with_tags` and `osm_to_street_network_with_edits` in `streets_reader` for regional defaults and dual-carriageway inspection

### Street Markings, Seams, Curves & Ramps
- `MarkingStyle` with `Default` (classic), `MarkingStyle::us_mutcd()`, and `MarkingStyle::european()` presets: configurable `Solid`, `Dashed`, `DoubleSolid`, `SolidDashed`, and `DashedSolid` centre lines, lane separators, and `bus_lane_line`
- Centre lines drawn only between opposing moving-traffic lanes (never beside parking, kerbs, or footways), with broken centre lines on two-way cycletracks
- Realistic painted `ArrowPlacement::StopLine` turn arrows before stop lines (narrow stem, curved multi-head branches from `turn:lanes` scaled to fit inside each lane; cuts Downtown Dallas `lane_markings` GeoJSON from 265 MB to 62 MB)
- Seamless 2-road continuations: `connect_seams` joins solid centre and lane lines across mid-block OSM way splits, while `StreetNetwork::tidy_seam_polygons()` mitres seam polygons and carries sidewalks + kerbs cleanly around bends
- Preserve smooth road curves (`5 cm` RDP simplification instead of `0.5–1.0 m`), refine highway on/off-ramp junction merges and minimum ramp length (`8 m`), and place stop lines accurately on smoothed, trimmed, and merged roads
- Expose `MarkingStyle` presets, `connect_seams`, and `tidy_seam_polygons` in `osm2streets-js` (WASM) and StreetExplorer

### Railways, Streetcars & 3D World Geometry
- Railway extraction flags on `MapConfig` (`include_trams`, `include_subways`, `include_other_railways`, `include_underground_railways`, `MapConfig::with_all_railways()`) and structured `RailwayInfo` metadata (`gauge`, `electrified`, `embedded`, `tracks`, `surface`, `service`, `embedded_rails` deduplication, boarding platforms, and transit stops)
- Continuous curved tracks across intersections, switches/turnouts, level crossings (with flush crossing decks), buffer stops, and unified parallel multi-track ballast beds and viaduct decks
- 3 visual styles (`Realistic`, `Cartographic` with world-phase-locked `AlternatingDash` & OpenRailwayMap `CrossTicks` + bridge abutment casings, and `TransitMap`) across 4 LOD tiers (`Low`, `Medium`, `High`, and `CloseUp3D`)
- `CloseUp3D` third-person 3D world geometry (`base_height_m`, `height_m`, `material`): Vignoles rail foot + head profiles, tie-plate fasteners, ballast shoulders, switch frogs & check rails, two-level catenary trusses, dropper wires, ceramic insulators, tram span wires, viaduct parapets/handrails/cable troughs, grade-crossing gate booms & flashing signals, wayside turnout signals, and boarding platforms with 3D canopies, tactile edges, ramps, windscreens, and fare kiosks
- Interactive railway style/LOD controls and MapLibre 3D fill-extrusion rendering in `osm2streets-js` and StreetExplorer
- Performance engineering: `O(R_rail)` intersection indexing (up to 5.9x faster), `O(V + S)` trig-free sleeper stepping, zero-allocation `FlatPolygons` pipeline, `MultiPolygon` batching, and division-free compact GeoJSON serialization (~2–4x faster, ~4x smaller JSON)

## 0.1.4

- Add `debugClockwiseOrderingForIntersectionGeojson`
- Add speed limit to roads
- Bugfixes

## 0.1.3

- New API calls to dump the entire StreetNetwork as JSON
- Various importing improvements (5 months of changes; just go see git changelog)

## 0.1.2

- Adding a second package, `osm2streets-js-node` with `--target nodejs`
