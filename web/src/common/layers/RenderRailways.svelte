<script lang="ts">
  import { layerId } from "../utils";
  import { emptyGeojson, constructMatchExpression } from "svelte-utils";
  import { FillExtrusionLayer, FillLayer, GeoJSON } from "svelte-maplibre";
  import LayerControls from "../LayerControls.svelte";
  import { network } from "../store";

  type RailwayStyle = "Realistic" | "Cartographic" | "TransitMap";
  type CartographicPattern = "AlternatingDash" | "CrossTicks";
  type RailwayLod = "Low" | "Medium" | "High" | "CloseUp3D";
  type StylePreset =
    | "realistic"
    | "cartographic_dash"
    | "cartographic_ticks"
    | "transit_map"
    | "world_3d";

  interface RailwayRenderOptions {
    style: RailwayStyle;
    cartographic_pattern: CartographicPattern;
    lod: RailwayLod;
    include_trams: boolean;
    include_light_rail: boolean;
    include_heavy_rail: boolean;
    include_subways: boolean;
    include_other_railways: boolean;
    include_tunnels: boolean;
    include_embedded_on_roads: boolean;
    draw_track_bed: boolean;
    draw_embedded_track_bed: boolean;
    draw_sleepers: boolean;
    draw_rails: boolean;
    draw_tram_grooves: boolean;
    draw_electrification: boolean;
    draw_intersection_tracks: boolean;
    draw_level_crossing_decks: boolean;
    draw_buffer_stops: boolean;
    emit_3d_attributes: boolean;
    draw_ballast_shoulders: boolean;
    draw_rail_foot: boolean;
    draw_fasteners: boolean;
    draw_tram_aprons: boolean;
    draw_switch_details: boolean;
    draw_catenary: boolean;
    draw_bridge_parapets: boolean;
    draw_crossing_posts: boolean;
    draw_platforms_and_stops: boolean;
    unify_parallel_corridors: boolean;
    batch_multi_polygons: boolean;
    simplify_tolerance_meters: number;
    sleeper_spacing_meters: number;
  }

  function defaultsForStyleAndLod(
    style: RailwayStyle,
    pattern: CartographicPattern,
    lod: RailwayLod,
  ): RailwayRenderOptions {
    const isRealistic = style === "Realistic";
    const isHighOr3D = lod === "High" || lod === "CloseUp3D";
    const is3D = lod === "CloseUp3D";
    return {
      style,
      cartographic_pattern: pattern,
      lod,
      include_trams: true,
      include_light_rail: true,
      include_heavy_rail: true,
      include_subways: true,
      include_other_railways: true,
      include_tunnels: false,
      include_embedded_on_roads: true,
      draw_track_bed: isRealistic,
      draw_embedded_track_bed: false,
      draw_sleepers: isRealistic && lod !== "Low",
      draw_rails: true,
      draw_tram_grooves: isRealistic && isHighOr3D,
      draw_electrification: isRealistic && isHighOr3D,
      draw_intersection_tracks: true,
      draw_level_crossing_decks: isRealistic && isHighOr3D,
      draw_buffer_stops: isRealistic && isHighOr3D,
      emit_3d_attributes: is3D,
      draw_ballast_shoulders: isRealistic && is3D,
      draw_rail_foot: isRealistic && is3D,
      draw_fasteners: isRealistic && is3D,
      draw_tram_aprons: isRealistic && is3D,
      draw_switch_details: isRealistic && is3D,
      draw_catenary: isRealistic && is3D,
      draw_bridge_parapets: isRealistic && is3D,
      draw_crossing_posts: isRealistic && is3D,
      draw_platforms_and_stops: true,
      unify_parallel_corridors: true,
      batch_multi_polygons: true,
      simplify_tolerance_meters:
        lod === "Low" ? 0.35 : lod === "Medium" ? 0.15 : 0.0,
      sleeper_spacing_meters: 0.0,
    };
  }

  let show = true;
  let stylePreset: StylePreset = "realistic";
  let show3dExtrusion = false;
  let options: RailwayRenderOptions = defaultsForStyleAndLod(
    "Realistic",
    "AlternatingDash",
    "High",
  );

  function applyPreset(preset: StylePreset, lod: RailwayLod) {
    stylePreset = preset;
    if (preset === "world_3d") {
      options = defaultsForStyleAndLod("Realistic", "AlternatingDash", "CloseUp3D");
      show3dExtrusion = true;
    } else if (preset === "cartographic_dash") {
      options = defaultsForStyleAndLod("Cartographic", "AlternatingDash", lod);
      show3dExtrusion = false;
    } else if (preset === "cartographic_ticks") {
      options = defaultsForStyleAndLod("Cartographic", "CrossTicks", lod);
      show3dExtrusion = false;
    } else if (preset === "transit_map") {
      options = defaultsForStyleAndLod("TransitMap", "AlternatingDash", lod);
      show3dExtrusion = false;
    } else {
      options = defaultsForStyleAndLod("Realistic", "AlternatingDash", lod);
      show3dExtrusion = lod === "CloseUp3D";
    }
  }

  function onPresetChange(e: Event) {
    const target = e.target as HTMLSelectElement;
    const preset = target.value as StylePreset;
    const defaultLod: RailwayLod =
      preset === "world_3d"
        ? "CloseUp3D"
        : preset === "cartographic_dash" || preset === "cartographic_ticks"
          ? "Medium"
          : "High";
    applyPreset(preset, defaultLod);
  }

  function onLodChange(e: Event) {
    const target = e.target as HTMLSelectElement;
    const lod = target.value as RailwayLod;
    if (lod === "CloseUp3D" && options.style === "Realistic") {
      stylePreset = "world_3d";
    }
    options = defaultsForStyleAndLod(
      options.style,
      options.cartographic_pattern,
      lod,
    );
    show3dExtrusion = lod === "CloseUp3D" && options.style === "Realistic";
  }

  $: gj = $network
    ? JSON.parse($network.toRailwaysGeojson(options))
    : emptyGeojson();

  const bedTypes = [
    "rail ballast shoulder",
    "rail ballast",
    "rail bed paved",
    "rail bed grass",
    "rail grass border",
    "rail bed concrete",
    "rail bridge deck",
    "rail crossing deck",
    "rail platform",
    "rail platform ramp",
    "rail map platform",
    "rail map bridge deck",
    "tram apron",
    "rail map casing",
    "tram map casing",
    "transit map halo",
  ];
  const sleeperTypes = [
    "rail sleeper",
    "rail sleeper concrete",
    "rail fastener",
    "third rail insulator",
    "rail crossing tactile",
    "rail platform tactile",
    "rail map line",
    "tram map line",
    "rail map tunnel",
    "transit map line",
  ];
  const railTypes = [
    "tram groove",
    "rail base",
    "monorail beam",
    "rail low",
    "rail",
    "third rail",
    "funicular cable",
    "rail guard",
    "rail switch frog",
    "rail switch rod",
    "rail switch box",
    "rail bridge parapet",
    "rail bridge pilaster",
    "rail cable trough",
    "rail buffer frame",
    "rail buffer stop",
    "rail buffer pad",
    "rail stop marker",
    "rail map bridge",
    "rail map dash",
    "rail map tick",
    "rail map terminus",
    "rail map crossing halo",
    "rail map crossing",
    "transit map highlight",
    "transit stop halo",
  ];
  const overheadTypes = [
    "rail bridge post",
    "rail bridge handrail",
    "rail signal base",
    "rail signal post",
    "rail signal head",
    "rail signal green",
    "rail signal aspect",
    "rail crossing base",
    "rail crossing post",
    "rail crossing gate box",
    "rail crossing barrier",
    "rail crossing barrier stripe",
    "rail crossing head",
    "rail crossing light",
    "rail crossing crossbuck",
    "rail crossing bollard",
    "rail crossing bollard cap",
    "rail crossing guardrail",
    "rail tunnel portal pier",
    "rail tunnel portal lintel",
    "rail platform bench",
    "rail platform windscreen",
    "rail platform kiosk",
    "rail platform screen",
    "rail platform pillar",
    "rail platform sign",
    "rail platform canopy",
    "catenary base",
    "catenary mast",
    "catenary arm",
    "catenary stay",
    "catenary span",
    "catenary hanger",
    "catenary dropper",
    "catenary insulator",
    "catenary wire",
    "catenary messenger",
    "transit stop dot",
  ];

  const allFeatureColors: Record<string, string> = {
    "rail ballast shoulder": "#6A6258",
    "rail ballast": "#7A7166",
    "rail bed paved": "#484C52",
    "rail bed grass": "#628A4C",
    "rail grass border": "#B6B8B2",
    "rail bed concrete": "#949592",
    "rail bridge deck": "#62676E",
    "rail bridge parapet": "#9EA3AA",
    "rail bridge pilaster": "#888E96",
    "rail bridge post": "#6B7482",
    "rail bridge handrail": "#8D96A4",
    "rail cable trough": "#A5AAB0",
    "rail tunnel portal pier": "#8E939B",
    "rail tunnel portal lintel": "#7B8088",
    "rail crossing deck": "#766C62",
    "rail crossing tactile": "#EAB308",
    "rail platform": "#C6C4BC",
    "rail platform ramp": "#B7B5AD",
    "rail platform tactile": "#FACC15",
    "rail platform bench": "#8B5E3C",
    "rail platform windscreen": "#93C5FD",
    "rail platform kiosk": "#1E3A5F",
    "rail platform screen": "#38BDF8",
    "rail platform pillar": "#586270",
    "rail platform sign": "#1D4ED8",
    "rail platform canopy": "#475569",
    "rail stop marker": "#38BDF8",
    "tram apron": "#8E8D87",
    "rail sleeper": "#5C402A",
    "rail sleeper concrete": "#989690",
    "rail fastener": "#3E4754",
    "third rail insulator": "#5B3A29",
    "tram groove": "#181A1E",
    "rail base": "#868D98",
    "monorail beam": "#B6BAC0",
    "rail low": "#BAC2CC",
    rail: "#DEE4EC",
    "third rail": "#DAA23A",
    "funicular cable": "#9BA2AA",
    "rail guard": "#ACB4BE",
    "rail switch frog": "#F5F8FC",
    "rail switch rod": "#4B5563",
    "rail switch box": "#334155",
    "rail signal base": "#9499A2",
    "rail signal post": "#586270",
    "rail signal head": "#1B2028",
    "rail signal green": "#22C55E",
    "rail signal aspect": "#5E2428",
    "rail buffer frame": "#4A525D",
    "rail buffer stop": "#D23E34",
    "rail buffer pad": "#1F242B",
    "rail crossing base": "#9499A2",
    "rail crossing post": "#E4E8EE",
    "rail crossing gate box": "#334155",
    "rail crossing barrier": "#DC2626",
    "rail crossing barrier stripe": "#F8FAFC",
    "rail crossing head": "#1E242C",
    "rail crossing light": "#EF4444",
    "rail crossing crossbuck": "#F8FAFC",
    "rail crossing bollard": "#374151",
    "rail crossing bollard cap": "#FACC15",
    "rail crossing guardrail": "#9CA3AF",
    "catenary base": "#9499A2",
    "catenary mast": "#586270",
    "catenary arm": "#707A88",
    "catenary stay": "#7D8796",
    "catenary span": "#545E6B",
    "catenary hanger": "#2A3038",
    "catenary dropper": "#47515E",
    "catenary insulator": "#5B3A29",
    "catenary wire": "#2A3038",
    "catenary messenger": "#3A424D",
    // Cartographic & TransitMap palette
    "rail map bridge deck": "#E4E8EE",
    "rail map bridge": "#3B4454",
    "rail map platform": "#CBD5E1",
    "rail map casing": "#232B38",
    "rail map line": "#232B38",
    "rail map dash": "#F7F8FA",
    "rail map tick": "#232B38",
    "rail map terminus": "#1B212A",
    "rail map crossing halo": "#F8FAFC",
    "rail map crossing": "#B91C1C",
    "rail map tunnel": "#7C8798",
    "tram map casing": "#1A4D6E",
    "tram map line": "#38BDF8",
    "transit map halo": "#FFFFFF",
    "transit map highlight": "#F8FAFC",
    "transit stop dot": "#FFFFFF",
  };

  const transitKindColors: Record<string, string> = {
    tram: "#EA6A3A",
    light_rail: "#1FA67A",
    subway: "#4361EE",
    rail: "#2B3A55",
    preserved: "#8C5A3C",
    narrow_gauge: "#7A5AF8",
    monorail: "#0EA5E9",
    funicular: "#D97706",
    miniature: "#A855F7",
  };

  const colorExpression: any = [
    "case",
    [
      "in",
      ["get", "type"],
      ["literal", ["transit map line", "transit stop halo"]],
    ],
    constructMatchExpression(
      ["get", "railway_kind"],
      transitKindColors,
      "#2B3A55",
    ),
    constructMatchExpression(["get", "type"], allFeatureColors, "#DEE4EC"),
  ];
</script>

<GeoJSON data={gj}>
  <FillLayer
    {...layerId("railways-bed")}
    filter={["in", ["get", "type"], ["literal", bedTypes]]}
    layout={{
      visibility: show && !show3dExtrusion ? "visible" : "none",
    }}
    paint={{
      "fill-color": colorExpression,
      "fill-opacity": 0.95,
    }}
  />

  <FillLayer
    {...layerId("railways-sleepers")}
    filter={["in", ["get", "type"], ["literal", sleeperTypes]]}
    layout={{
      visibility: show && !show3dExtrusion ? "visible" : "none",
    }}
    paint={{
      "fill-color": colorExpression,
      "fill-opacity": 0.96,
    }}
  />

  <FillLayer
    {...layerId("railways-rails")}
    filter={["in", ["get", "type"], ["literal", railTypes]]}
    layout={{
      visibility: show && !show3dExtrusion ? "visible" : "none",
    }}
    paint={{
      "fill-color": colorExpression,
      "fill-opacity": 0.98,
    }}
  />

  <FillLayer
    {...layerId("railways-overhead")}
    filter={["in", ["get", "type"], ["literal", overheadTypes]]}
    layout={{
      visibility: show && !show3dExtrusion ? "visible" : "none",
    }}
    paint={{
      "fill-color": colorExpression,
      "fill-opacity": 0.85,
    }}
  />

  <FillExtrusionLayer
    {...layerId("railways-3d")}
    layout={{
      visibility: show && show3dExtrusion ? "visible" : "none",
    }}
    paint={{
      "fill-extrusion-color": colorExpression,
      "fill-extrusion-base": ["coalesce", ["get", "base_height_m"], 0],
      "fill-extrusion-height": [
        "+",
        ["coalesce", ["get", "base_height_m"], 0],
        ["coalesce", ["get", "height_m"], 0.1],
      ],
      "fill-extrusion-opacity": 0.96,
    }}
  />
</GeoJSON>

<LayerControls {gj} name="Railways" bind:show />

{#if show}
  <details class="railway-opts">
    <summary>Railway style, LOD &amp; 3D flags</summary>
    <label>
      Style:
      <select value={stylePreset} on:change={onPresetChange}>
        <option value="realistic">Realistic (physical tracks)</option>
        <option value="cartographic_dash">Cartographic (alternating dash)</option>
        <option value="cartographic_ticks">Cartographic (cross-ticks)</option>
        <option value="transit_map">Transit Map (mode-colored)</option>
        <option value="world_3d">3D World Close-Up (3rd-person)</option>
      </select>
    </label>
    <label>
      LOD:
      <select value={options.lod} on:change={onLodChange}>
        <option value="Low">Low (regional)</option>
        <option value="Medium">Medium (city)</option>
        <option value="High">High (street-level)</option>
        <option value="CloseUp3D">CloseUp3D (3rd-person world)</option>
      </select>
    </label>
    <label>
      <input type="checkbox" bind:checked={show3dExtrusion} />
      3D Extrusion (tilt map to inspect)
    </label>
    <label>
      <input type="checkbox" bind:checked={options.emit_3d_attributes} />
      Emit 3D heights &amp; materials
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_track_bed} />
      Track beds
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_ballast_shoulders} />
      Ballast shoulders
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_sleepers} />
      Sleepers / ties
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_fasteners} />
      Rail tie-plate fasteners
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_rail_foot} />
      Stepped Vignoles rail foot
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_tram_aprons} />
      Streetcar header aprons
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_tram_grooves} />
      Streetcar grooves
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_electrification} />
      3rd / 4th rail &amp; cable
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_catenary} />
      Overhead catenary masts &amp; wires
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_bridge_parapets} />
      Viaduct bridge parapets
    </label>
    <label>
      <input type="checkbox" bind:checked={options.unify_parallel_corridors} />
      Unify parallel viaducts &amp; catenary
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_intersection_tracks} />
      Intersection continuity
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_switch_details} />
      Switch frogs &amp; check rails
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_level_crossing_decks} />
      Level crossing decks
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_crossing_posts} />
      Crossing signal posts
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_buffer_stops} />
      Terminus buffer stops
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_platforms_and_stops} />
      Boarding platforms &amp; transit stops
    </label>
    <label>
      <input type="checkbox" bind:checked={options.include_embedded_on_roads} />
      Embedded streetcar rails
    </label>
    <label>
      <input type="checkbox" bind:checked={options.batch_multi_polygons} />
      Batch MultiPolygons (perf)
    </label>
  </details>
{/if}

<style>
  .railway-opts {
    margin-left: 1em;
    margin-bottom: 0.4em;
    font-size: 0.9em;
  }
  .railway-opts label {
    display: block;
  }
</style>
