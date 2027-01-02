// Outputs of the street model as drawn (edits included), in the current street style: the area in view or the
// selection, as streets GeoJSON (the streets pipeline's schema), GLB or an SVG plan.
import { useState } from "react";
import type { JunctionMesh, WayMesh } from "../core/mesh";
import { outputPolys, streetsGeoJson, streetsGlb, streetsSvg } from "../core/outputs";
import type { RenderStyle, StreetStyle } from "../core/streets-style";
import type { Tags } from "../core/types";
import { download } from "./download";

export function ExportPanel({ view, selection, junctions, tagsOf, style, render, sourceId, edited }: {
  /** meshes in the view, and of the selection */
  view: () => WayMesh[];
  selection: () => WayMesh[];
  /** junction surfaces in the view (they go with the view, not with a selection) */
  junctions?: () => JunctionMesh[];
  tagsOf: (id: number) => Tags | undefined;
  style: StreetStyle;
  render: RenderStyle;
  sourceId: string;
  /** how many ways differ from the source (shown, since they are in the output) */
  edited: number;
}) {
  const [scope, setScope] = useState<"view" | "selection">(selection().length ? "selection" : "view");
  const [status, setStatus] = useState<string | null>(null);
  const meshes = () => (scope === "selection" ? selection() : view());
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const run = (fmt: "geojson" | "glb" | "svg") => {
    const t0 = performance.now();
    const m = meshes();
    if (!m.length) return setStatus(scope === "selection" ? "Select a road first." : "No roads in view: zoom in until they load.");
    const polys = outputPolys(m, tagsOf, style, render, scope === "view" ? junctions?.() ?? [] : []);
    const name = `lanework-${scope}-${stamp}`;
    let bytes = 0;
    if (fmt === "geojson") {
      const s = streetsGeoJson(polys, { source: sourceId, style: style.name });
      bytes = s.length;
      download(`${name}.geojson`, s, "application/geo+json");
    } else if (fmt === "glb") {
      const b = streetsGlb(polys, style, render);
      bytes = b.byteLength;
      download(`${name}.glb`, b, "model/gltf-binary");
    } else {
      const s = streetsSvg(polys, style, render, { title: `Lanework ${scope}`, background: "#f4f2ee" });
      bytes = s.length;
      download(`${name}.svg`, s, "image/svg+xml");
    }
    setStatus(`${m.length.toLocaleString()} roads, ${polys.length.toLocaleString()} polygons, ${(bytes / 1024).toFixed(0)} KB in ${(performance.now() - t0).toFixed(0)} ms.`);
  };
  const nSel = selection().length;
  return (
    <div className="lw-exportpanel">
      <div className="lw-section lw-first">
        <div className="lw-section-title">Export streets</div>
        <div className="lw-row">
          <button className={scope === "view" ? "lw-on" : ""} onClick={() => setScope("view")}>
            Roads in view
          </button>
          <button className={scope === "selection" ? "lw-on" : ""} disabled={!nSel} onClick={() => setScope("selection")}>
            Selection{nSel ? ` (${nSel})` : ""}
          </button>
        </div>
        <p className="lw-muted">
          As drawn, in the street style "{style.name}" ({render} paint){edited ? `, with your ${edited} edited road${edited === 1 ? "" : "s"}` : ""}. Hidden kinds are left out.
        </p>
      </div>
      <table className="lw-formats">
        <tbody>
          <tr>
            <td><button onClick={() => run("geojson")}>Streets GeoJSON</button></td>
            <td className="lw-muted">The streets pipeline's schema (k, z, t, way, hw, level; heights as 3D coordinates): opens in the city map with ?streets=, QGIS, DuckDB.</td>
          </tr>
          <tr>
            <td><button onClick={() => run("glb")}>GLB (3D)</button></td>
            <td className="lw-muted">Lanes, paint, decks and piers as meshes, one per kind, coloured by the style. Blender, three.js, any glTF viewer.</td>
          </tr>
          <tr>
            <td><button onClick={() => run("svg")}>SVG plan</button></td>
            <td className="lw-muted">Top-down, 1 unit = 1 m, north up, with the style's fills and outlines: print, docs, Figma.</td>
          </tr>
        </tbody>
      </table>
      {status && <div className="lw-status">{status}</div>}
      <p className="lw-muted">Tag changes for OSM (JOSM, .osc, upload) are under Changes. The street style itself is under Style.</p>
    </div>
  );
}
