<script lang="ts">
  import { layerId } from "../utils";
  import { emptyGeojson, constructMatchExpression } from "svelte-utils";
  import { FillLayer, GeoJSON } from "svelte-maplibre";
  import LayerControls from "../LayerControls.svelte";
  import { network } from "../store";

  type RailwayLod = "Low" | "Medium" | "High";

  interface RailwayRenderOptions {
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
    batch_multi_polygons: boolean;
    simplify_tolerance_meters: number;
    sleeper_spacing_meters: number;
  }

  function defaultsForLod(lod: RailwayLod): RailwayRenderOptions {
    return {
      lod,
      include_trams: true,
      include_light_rail: true,
      include_heavy_rail: true,
      include_subways: true,
      include_other_railways: true,
      include_tunnels: false,
      include_embedded_on_roads: true,
      draw_track_bed: true,
      draw_embedded_track_bed: false,
      draw_sleepers: lod !== "Low",
      draw_rails: true,
      draw_tram_grooves: lod === "High",
      draw_electrification: lod === "High",
      draw_intersection_tracks: true,
      draw_level_crossing_decks: lod === "High",
      draw_buffer_stops: lod === "High",
      batch_multi_polygons: true,
      simplify_tolerance_meters: lod === "Low" ? 0.35 : lod === "Medium" ? 0.15 : 0.0,
      sleeper_spacing_meters: 0.0,
    };
  }

  let show = true;
  let options: RailwayRenderOptions = defaultsForLod("High");

  function onLodChange(e: Event) {
    const target = e.target as HTMLSelectElement;
    options = defaultsForLod(target.value as RailwayLod);
  }

  $: gj = $network
    ? JSON.parse($network.toRailwaysGeojson(options))
    : emptyGeojson();

  const bedTypes = [
    "rail ballast",
    "rail bed paved",
    "rail bed grass",
    "rail bed concrete",
    "rail bridge deck",
    "rail crossing deck",
  ];
  const sleeperTypes = ["rail sleeper", "rail sleeper concrete"];
  const railTypes = [
    "tram groove",
    "monorail beam",
    "rail low",
    "rail",
    "third rail",
    "funicular cable",
    "rail guard",
    "rail switch frog",
    "rail buffer stop",
  ];
</script>

<GeoJSON data={gj}>
  <FillLayer
    {...layerId("railways-bed")}
    filter={["in", ["get", "type"], ["literal", bedTypes]]}
    layout={{
      visibility: show ? "visible" : "none",
    }}
    paint={{
      "fill-color": constructMatchExpression(
        ["get", "type"],
        {
          "rail ballast": "#7A7166",
          "rail bed paved": "#484C52",
          "rail bed grass": "#628A4C",
          "rail bed concrete": "#949592",
          "rail bridge deck": "#62676E",
          "rail crossing deck": "#766C62",
        },
        "#7A7166",
      ),
      "fill-opacity": 0.95,
    }}
  />

  <FillLayer
    {...layerId("railways-sleepers")}
    filter={["in", ["get", "type"], ["literal", sleeperTypes]]}
    layout={{
      visibility: show ? "visible" : "none",
    }}
    paint={{
      "fill-color": constructMatchExpression(
        ["get", "type"],
        {
          "rail sleeper": "#5C402A",
          "rail sleeper concrete": "#989690",
        },
        "#5C402A",
      ),
      "fill-opacity": 0.95,
    }}
  />

  <FillLayer
    {...layerId("railways-rails")}
    filter={["in", ["get", "type"], ["literal", railTypes]]}
    layout={{
      visibility: show ? "visible" : "none",
    }}
    paint={{
      "fill-color": constructMatchExpression(
        ["get", "type"],
        {
          "tram groove": "#181A1E",
          "monorail beam": "#B6BAC0",
          "rail low": "#BAC2CC",
          rail: "#DEE4EC",
          "third rail": "#DAA23A",
          "funicular cable": "#9BA2AA",
          "rail guard": "#ACB4BE",
          "rail switch frog": "#F5F8FC",
          "rail buffer stop": "#D23E34",
        },
        "#DEE4EC",
      ),
      "fill-opacity": 0.98,
    }}
  />
</GeoJSON>

<LayerControls {gj} name="Railways" bind:show />

{#if show}
  <details class="railway-opts">
    <summary>Railway LOD &amp; flags</summary>
    <label>
      LOD:
      <select value={options.lod} on:change={onLodChange}>
        <option value="Low">Low (regional)</option>
        <option value="Medium">Medium (city)</option>
        <option value="High">High (street-level)</option>
      </select>
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_track_bed} />
      Track beds
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_sleepers} />
      Sleepers / ties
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
      <input type="checkbox" bind:checked={options.draw_intersection_tracks} />
      Intersection continuity
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_level_crossing_decks} />
      Level crossing decks
    </label>
    <label>
      <input type="checkbox" bind:checked={options.draw_buffer_stops} />
      Terminus buffer stops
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
