<script lang="ts">
  import LayerControls from "../LayerControls.svelte";
  import { connectSeams, markingPreset, network } from "../store";
  import { layerId } from "../utils";
  import { emptyGeojson, constructMatchExpression } from "svelte-utils";
  import { FillLayer, GeoJSON } from "svelte-maplibre";

  let show = true;

  $: gj = $network
    ? JSON.parse(
        $network.toIntersectionMarkingsGeojsonStyled(
          $markingPreset,
          $connectSeams,
        ),
      )
    : emptyGeojson();

  $: centerLineColor = $markingPreset === "european" ? "white" : "#F7C948";
</script>

<GeoJSON data={gj}>
  <FillLayer
    {...layerId("intersection-markings")}
    layout={{
      visibility: show ? "visible" : "none",
    }}
    paint={{
      "fill-color": constructMatchExpression(
        ["get", "type"],
        {
          "sidewalk corner": "#CCCCCC",
          "marked crossing line": "white",
          "unmarked crossing outline": "white",
          "center line": centerLineColor,
          "lane separator": "white",
          "bus lane line": "white",
        },
        "red",
      ),
      "fill-opacity": 0.9,
    }}
  />
</GeoJSON>

<LayerControls {gj} name="Intersection markings" bind:show />
