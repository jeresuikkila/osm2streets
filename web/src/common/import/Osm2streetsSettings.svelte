<script lang="ts">
  export let settings = {
    debug_each_step: false,
    dual_carriageway_experiment: false,
    sidepath_zipping_experiment: false,
    inferred_sidewalks: false,
    inferred_kerbs: true,
    date_time: undefined as string | undefined,
    override_driving_side: "",
    include_railroads: true,
    include_trams: true,
    include_subways: false,
    include_other_railways: true,
    include_underground_railways: false,
    tidy_seam_polygons: true,
  };

  let date_time: string;
  $: settings.date_time = date_time && date_time + ":00";
</script>

<details>
  <summary>Processing Options</summary>

  <label>
    <input type="checkbox" bind:checked={settings.debug_each_step} />
    Debug each transformation step
  </label>

  <label>
    <input
      type="checkbox"
      bind:checked={settings.dual_carriageway_experiment}
    />
    Enable dual carriageway experiment
  </label>

  <label>
    <input
      type="checkbox"
      bind:checked={settings.sidepath_zipping_experiment}
    />
    Enable sidepath zipping experiment
  </label>

  <div>
    Sidewalks:
    <label>
      <input
        type="radio"
        bind:group={settings.inferred_sidewalks}
        value={false}
      />
      use mapped footways
    </label>
    <label>
      <input
        type="radio"
        bind:group={settings.inferred_sidewalks}
        value={true}
      />
      infer on roads
    </label>
  </div>

  <label>
    <input type="checkbox" bind:checked={settings.inferred_kerbs} />
    Infer kerbs
  </label>

  <label>
    <input type="checkbox" bind:checked={settings.tidy_seam_polygons} />
    Mitre 2-road seam bends &amp; sidewalks
  </label>

  <div>
    Railways:
    <label>
      <input type="checkbox" bind:checked={settings.include_trams} />
      Streetcars / trams
    </label>
    <label>
      <input type="checkbox" bind:checked={settings.include_railroads} />
      Heavy rail
    </label>
    <label>
      <input type="checkbox" bind:checked={settings.include_subways} />
      Subways / metro
    </label>
    <label>
      <input type="checkbox" bind:checked={settings.include_other_railways} />
      Other railways (monorail, narrow gauge, funicular)
    </label>
    <label>
      <input
        type="checkbox"
        bind:checked={settings.include_underground_railways}
      />
      Include underground tunnels
    </label>
  </div>

  <div>
    Change the time and date:
    <label>
      <input type="datetime-local" bind:value={date_time} />
    </label>
  </div>

  <div>
    Override the driving side:
    <select bind:value={settings.override_driving_side}>
      <option value="">Auto-detect based on country</option>
      <option value="Left">Left</option>
      <option value="Right">Right</option>
    </select>
  </div>
</details>

<style>
  details {
    padding: 0.5em 1em;
    border: 1px groove black;
  }
  summary {
    position: relative;
    width: fit-content;
    top: -1.2em;
    margin-bottom: -1.2em;
    padding: 0 8px;
    background: white;
    font-weight: 600;
  }

  div,
  label {
    display: block;
    margin-inline-start: 1em;
    text-indent: -1em;
  }
  div {
    padding: 0.25em 0;
  }
  div > label {
    white-space: nowrap;
  }
</style>
