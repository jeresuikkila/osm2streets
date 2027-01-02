# osm2streets — City-Scale Streets, Markings & 2D/3D Railways from OpenStreetMap

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Rust Edition 2024](https://img.shields.io/badge/Rust-Edition_2024_(1.85%2B)-orange.svg)](Cargo.toml)
[![WebAssembly](https://img.shields.io/badge/WASM-StreetExplorer-654FF0.svg)](https://jeresuikkila.github.io/osm2streets/)

![osm2streets hero showcase: lane schema, MUTCD street paint & railways, and CloseUp3D world extrusion](docs/showcase/hero_banner.png)

OpenStreetMap (OSM) captures rich street and rail tags, but turning raw ways and nodes into **clean lane-level polygons, realistic road markings, seamless intersections, and multi-track 2D/3D railways** is notoriously difficult — especially across messy, whole-city extracts.

**`jeresuikkila/osm2streets`** is a city-scale production fork of [`a-b-street/osm2streets`](https://github.com/a-b-street/osm2streets). It transforms raw OSM XML/PBF into a consolidated street & railway network and renders deterministic 2D/3D GeoJSON for web maps (MapLibre, Mapbox, Leaflet, Deck.gl), cartography, simulation, and 3D worlds — both natively in Rust and entirely in the browser via WebAssembly.

---

## Live Demo & Interactive Walkthrough

![osm2streets live style & CloseUp3D extrusion walkthrough](docs/showcase/demo_showcase.gif)

> **Full-resolution MP4 promo clips:** [`docs/showcase/demo_showcase.mp4`](docs/showcase/demo_showcase.mp4) (16:9 widescreen) · [`docs/showcase/demo_showcase_vertical.mp4`](docs/showcase/demo_showcase_vertical.mp4) (9:16 vertical for Shorts / Reels / TikTok)

1. Open **[StreetExplorer](https://jeresuikkila.github.io/osm2streets/)** (or run `cd web && npm run dev` locally).
2. Pick one of the **30 built-in test areas** (such as `tempe_light_rail`, `seattle_triangle`, `manhattan_bus_loop`, `leeds_cycleway`, or `i5_exit_ramp`) — or pan anywhere in the world and click **Import current view**.
3. Switch **Lane markings → Marking Style & Seams** between `US / MUTCD`, `European`, and `Classic`, and switch **Railways → Style & LOD** across `TransitMap`, `Cartographic (AlternatingDash / CrossTicks)`, `Realistic`, and **`3D World Close-Up` (`CloseUp3D`)** (hold right-click / Ctrl-drag to tilt and orbit in 3D).

---

## Why This Fork Exists & How It Improves Over Upstream

Upstream [`a-b-street/osm2streets`](https://github.com/a-b-street/osm2streets) pioneered lane-level OSM street consolidation for neighborhood planning tools. When we ran it as the geometry pipeline for **whole-city 2D/3D map rendering (`sisumaps`)** on dense urban areas like Downtown Dallas and Midtown Manhattan, four gaps emerged:

1. **Hard crashes on real-world OSM edge cases:** Malformed `width=0` tags, `lanes:bus` roads without `lanes=*`, tight footway bends, or unshiftable intersection edges caused `panic!` crashes that aborted entire city builds.
2. **Non-deterministic, bloated, unlinked markings:** `HashMap` iteration made stop lines jump around between runs; schematic arrows repeated every 20 m bloated Downtown Dallas `lane_markings` GeoJSON to **265 MB**; and marking features lacked `road`, `intersection`, and `layer` IDs needed to place markings onto elevated 3D bridges, overpasses, and ramps.
3. **Mid-block "seam" breaks:** Wherever OSM split a street way for a `name`, `lanes`, `layer`, or `bridge` tag change (~1,500 places in Downtown Dallas alone), lane lines stopped dead and 2-road intersection polygons jutted out in sharp spikes around curves.
4. **Missing railway & streetcar engine:** Trams, subways, monorails, embedded streetcar rails, switches, multi-track corridors, cartographic styles, and 3D railway structures either panicked or were unrepresented.

### Upstream vs. This Fork at a Glance

| Capability | Original `a-b-street/osm2streets` | This Fork (`jeresuikkila/osm2streets`) |
| :--- | :--- | :--- |
| **City-Scale Crash Safety** | Panics on `width=0`, `lanes:bus` without `lanes`, tight footway bends, or unshiftable corners | **Panic-free rendering** via `try_make_polygons` & `RoadEdge::try_calculate`; skips degenerate geometry cleanly; assigns real widths to bus-only ways |
| **Determinism & Rust API** | Non-deterministic stop lines; GeoJSON-string-only output; no IDs/layers on markings; Rust 2021 | **Byte-identical deterministic output**; zero-reparse `Vec<Feature>` APIs (`*_features`); `road`, `intersection` & `layer` IDs on every marking; pre-import tag & document hooks; **Rust Edition 2024** |
| **Street Paint & Turn Arrows** | Schematic dashes only; outlined arrows every 20 m; centre lines drawn erroneously next to parking/kerbs | Configurable **`MarkingStyle`** (`us_mutcd()`, `european()`, `Default`) with `DoubleSolid`, `SolidDashed`, `bus_lane_line`; centre lines only between opposing traffic; curved multi-head painted **`StopLine` turn arrows** (**cuts Downtown Dallas markings 4.3×: 265 MB → 62 MB**) |
| **Seams, Curves, Ramps & Stop Lines** | Broken paint & polygon spikes at 2-road way splits; `0.5–1.0 m` simplification flattened curves | **`connect_seams`** joins solid lines across 2-road splits; **`tidy_seam_polygons()`** mitres bends & wraps sidewalks/kerbs round curves; **`5 cm` curve preservation**; refined highway ramp merges & stop-line placement |
| **Railways & Streetcars** | Basic `railway=rail` placeholder; no trams, subways, switches, or embedded-rail dedup | Full **`RailwayInfo`** extraction (`tram`, `light_rail`, `rail`, `subway`, `narrow_gauge`, `monorail`, `funicular`, true `gauge=*`, `electrified=*`, `tracks=N`, `embedded_rails=*` dedup, platforms & transit stops); continuous Bezier tracks across junctions, switches & level crossings |
| **Railway Styles, 4 LODs & 3D World** | None | **3 styles** (`Realistic`, `Cartographic` `AlternatingDash` & `CrossTicks`, `TransitMap`) × **4 LODs** (`Low`, `Medium`, `High`, **`CloseUp3D`**) with MapLibre 3D extrusion (`base_height_m`, `height_m`, `material`) |
| **Railway GeoJSON Performance** | Earcut triangulation & verbose `serde_json` formatting | `O(R_rail)` intersection indexing (**up to 5.9× faster**), `O(V + S)` trig-free sleeper walker, zero-alloc `FlatPolygons`, `MultiPolygon` batching (**32–47× fewer features**), and division-free compact GeoJSON (**~2–4× faster, ~4× smaller JSON**) |

---

## Visual Showcase

### 1. Street Paint, Multi-Head MUTCD Turn Arrows & Seamless Bends
Where OSM splits a curved street mid-block or tags `turn:lanes`, `MarkingStyle::us_mutcd()` + `connect_seams` + `tidy_seam_polygons()` replace schematic clutter and broken seam polygons with realistic road paint, curved multi-headed stop-line turn arrows scaled to stay inside each lane, and continuous mitred kerbs and sidewalks:

![Before and after comparison of upstream schematic markings vs MUTCD street paint and seamless bends](docs/showcase/street_improvements_comparison.png)

### 2. Four Railway & Streetcar Visual Presets
Render the exact same network for transit overview maps, classic topographic/Swiss/OpenRailwayMap cartography (with world-phase-locked dashes/ticks and bridge abutment casings), or true-gauge physical engineering plans:

![Four railway rendering styles: TransitMap, Cartographic AlternatingDash, Cartographic CrossTicks, and Realistic High LOD](docs/showcase/railway_styles_4up.png)

### 3. `CloseUp3D` Third-Person World Geometry
At `RailwayLod::CloseUp3D` (`RailwayRenderOptions::world_3d()`), `osm2streets` generates ready-to-extrude 3D polygons stamped with physical `base_height_m`, `height_m`, and `material` properties:
- Stepped **Vignoles steel rail profiles** (foot + head), tie-plate fasteners, ballast shoulders, switch frogs & check rails
- **Unified multi-track viaduct decks**, outer parapets, safety handrails, and cable troughs
- **Two-level overhead catenary portals/cantilevers**, contact + messenger wires, dropper wires, ceramic insulators, tram span wires, and 3rd/4th rail insulators
- **Grade-crossing decks**, gate booms, flashing signal assemblies, pedestrian bollards/guardrails, and wayside turnout signals
- **Boarding platforms** with 3D canopies, yellow tactile safety edges, access ramps, windscreens, and fare kiosks

![CloseUp3D MapLibre 3D fill-extrusion view of catenary masts, dropper wires, crossing bollards, and true-gauge rails](docs/showcase/closeup_3d_world.png)

### 4. Embedded Streetcars & Panic-Free Dense Urban Imports
Highways tagged `embedded_rails=*` and separate `railway=tram` ways on the same corridor are automatically deduplicated so flush streetcar flangeway grooves never double-draw or hide lane paint — and notorious real-world stress cases like Midtown Manhattan's Port Authority bus ramps import with zero panics:

![Embedded streetcar flangeway grooves and switches in Seattle alongside panic-free Midtown Manhattan bus ramp geometry](docs/showcase/streetcars_and_manhattan.png)

---

## Performance & Output Size Benchmarks

* **City-scale street markings (Downtown Dallas):** `MarkingStyle::us_mutcd()` reduces `lane_markings` GeoJSON from **265 MB → 62 MB (4.3× smaller)** while producing byte-identical output across runs.
* **Railway multi-LOD & compact GeoJSON pipeline** (reproducible via `cargo run --release -p tests --example eval_railways`):
  * **`O(R_rail)` spatial/junction indexing:** up to **5.9× faster** on large urban networks where railways are a small fraction of total roads.
  * **`MultiPolygon` batching + division-free compact GeoJSON serializer:** **32–47× fewer GeoJSON features**, **~2–4× faster serialization**, and **~4× smaller GeoJSON payloads** (`RailwayLod::Low` corridors are **15–47× smaller** than `High` LOD for regional zoom levels).

---

## Quickstart & Usage

### Rust (`osm2streets` + `streets_reader`)

Add the git dependency to your `Cargo.toml`:

```toml
[dependencies]
osm2streets = { git = "https://github.com/jeresuikkila/osm2streets" }
streets_reader = { git = "https://github.com/jeresuikkila/osm2streets" }
abstutil = { git = "https://github.com/a-b-street/abstreet" }
```

```rust
use abstutil::Timer;
use osm2streets::{
    Filter, MapConfig, MarkingStyle, RailwayRenderOptions, Transformation,
};

let mut timer = Timer::throwaway();
let cfg = MapConfig::with_all_railways();
let (mut network, _doc) =
    streets_reader::osm_to_street_network(&osm_xml_bytes, None, cfg, &mut timer)?;

network.apply_transformations(Transformation::standard_for_clipped_areas(), &mut timer);

// Optional: mitre 2-road seam polygons and collect sidewalk bend wedges
let seam_sidewalks = network.tidy_seam_polygons();

// Render lane & intersection markings with North American MUTCD paint and connected seams
let style = MarkingStyle::us_mutcd();
let lane_polygons = network.to_lane_polygons_geojson_with_sidewalks(&Filter::All, &seam_sidewalks)?;
let lane_markings = network.to_lane_markings_geojson_styled(&Filter::All, &style)?;
let intersection_markings =
    network.to_intersection_markings_geojson_styled(&Filter::All, &style, true)?;

// Render 3D world railway & streetcar features (or Cartographic / TransitMap / Realistic 2D)
let railways_3d = network.to_railways_geojson(&Filter::All, &RailwayRenderOptions::world_3d())?;
```

### JavaScript / WebAssembly (`osm2streets-js`)

Build the WASM package locally (`cd web && npm run wasm-release`, outputting `osm2streets-js/pkg`):

```js
import init, {
  JsStreetNetwork,
  railwayRenderOptionsForStyleAndLod,
} from "osm2streets-js";

await init();

const network = new JsStreetNetwork(osmUint8Array, boundaryGeojsonStr, {
  inferred_sidewalks: false,
  inferred_kerbs: true,
  include_railroads: true,
  include_trams: true,
  include_subways: true,
  include_other_railways: true,
  include_underground_railways: false,
  tidy_seam_polygons: true,
  debug_each_step: false,
  dual_carriageway_experiment: false,
  sidepath_zipping_experiment: false,
  override_driving_side: "",
});

const lanes = JSON.parse(network.toLanePolygonsGeojson());
const markings = JSON.parse(network.toLaneMarkingsGeojsonStyled("us_mutcd")); // "us_mutcd" | "european" | "classic"
const intersections = JSON.parse(
  network.toIntersectionMarkingsGeojsonStyled("us_mutcd", true),
);

const railOpts = railwayRenderOptionsForStyleAndLod("world_3d", "CloseUp3D");
const railways = JSON.parse(network.toRailwaysGeojson(railOpts));
```

---

## Architecture

![osm2streets architecture](docs/architecture.svg)

- [`osm2streets`](osm2streets): Core street & railway network schema, geometric transformations, `MarkingStyle` / seam renderer, and 2D/3D railway engine (`railways.rs`, `railways_map_styles.rs`, `railways_3d.rs`, `railways_geojson.rs`)
- [`osm2lanes`](osm2lanes): OSM tag-to-lane specification inference
- [`streets_reader`](streets_reader): OSM XML/PBF reader with pre-import tag & whole-document hooks (`osm_to_street_network_with_tags`, `osm_to_street_network_with_edits`)
- [`osm2streets-js`](osm2streets-js) & [`osm2lanes-js`](osm2lanes-js): WebAssembly bindings via `wasm-bindgen`
- [`osm2streets-py`](osm2streets-py) & [`osm2streets-java`](osm2streets-java): Python (`PyO3`) and Java (`JNI`) bindings
- [`web`](web): Svelte + MapLibre GL JS **StreetExplorer** and **Lane Editor** web applications
- [`lanework`](lanework): **Lanework**, a 3D React editor for the lanes, widths and heights of OSM roads (MapLibre + deck.gl), with export to JOSM / osmChange and upload to OSM
- [`tests`](tests): 32 golden OSM regression scenarios + [`eval_railways.rs`](tests/examples/eval_railways.rs) benchmark harness

---

## License & Attribution

This repository is licensed under the **[Apache License, Version 2.0](LICENSE)** (see [`NOTICE`](NOTICE) for full attribution details):

- **Original `osm2streets` architecture & codebase:** Copyright 2022–2025 [A/B Street](https://abstreet.org) (Dustin Carlino and [`a-b-street/osm2streets`](https://github.com/a-b-street/osm2streets) contributors), licensed under Apache-2.0.
- **City-scale stability, street paint, seamless bends, and 2D/3D railway & streetcar engine:** Copyright 2026 Jere Suikkila, licensed under Apache-2.0.
- **Lane tag parsing:** Powered by [`muv-osm`](https://gitlab.com/LeLuxNet/Muv) (MPL-2.0).
- **Map data in test fixtures & screenshots:** © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), available under the Open Database License (ODbL).
