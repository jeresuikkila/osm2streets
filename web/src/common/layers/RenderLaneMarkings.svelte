<script lang="ts">
  import { layerId } from "../utils";
  import { emptyGeojson, constructMatchExpression } from "svelte-utils";
  import { FillLayer, GeoJSON } from "svelte-maplibre";
  import LayerControls from "../LayerControls.svelte";
  import { connectSeams, markingPreset, network } from "../store";

  let show = true;

  $: gj = $network
    ? JSON.parse($network.toLaneMarkingsGeojsonStyled($markingPreset))
    : emptyGeojson();

  $: centerLineColor = $markingPreset === "european" ? "white" : "#F7C948";
  let general_road_marking = "white";
</script>

<GeoJSON data={gj}>
  <FillLayer
    {...layerId("lane-markings")}
    layout={{
      visibility: show ? "visible" : "none",
    }}
    paint={{
      "fill-color": constructMatchExpression(
        ["get", "type"],
        {
          "center line": centerLineColor,
          "lane separator": general_road_marking,
          "bus lane line": general_road_marking,
          "lane arrow": general_road_marking,
          "buffer edge": general_road_marking,
          "buffer stripe": general_road_marking,
          "parking hatch": general_road_marking,
          "vehicle stop line": general_road_marking,
          "sidewalk line": "#BBBBBB",
          "bike stop line": "green",
          "path outline": "black",
        },
        "red",
      ),
      "fill-opacity": 0.9,
    }}
  />
</GeoJSON>

<LayerControls {gj} name="Lane markings " bind:show />

{#if show}
  <details class="marking-options">
    <summary>Marking Style &amp; Seams</summary>
    <label class="select-row">
      Paint preset:
      <select bind:value={$markingPreset}>
        <option value="us_mutcd">US / MUTCD (double yellow, stop-line arrows)</option>
        <option value="european">European (solid white, stop-line arrows)</option>
        <option value="classic">Classic (schematic interval arrows)</option>
      </select>
    </label>
    <label>
      <input type="checkbox" bind:checked={$connectSeams} />
      Connect solid lane lines across 2-road seams
    </label>
  </details>
{/if}

<style>
  .marking-options {
    margin: 2px 0 6px 1.2em;
    padding: 4px 8px;
    border-left: 2px solid #ccc;
    font-size: 0.9em;
  }
  .marking-options summary {
    cursor: pointer;
    font-weight: 600;
  }
  .marking-options label {
    display: block;
    margin-top: 4px;
  }
  .select-row select {
    max-width: 100%;
    margin-top: 2px;
  }
</style>
