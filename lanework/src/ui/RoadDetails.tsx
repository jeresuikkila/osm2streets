// Everything about the selected road, read-only: its tags grouped with links to the OSM wiki, its geometry, the roads
// it meets, the tagged nodes on it, and what OSM holds for it now (version, last editor, tags changed since the extract).
import { useEffect, useState } from "react";
import { isPath, metres } from "../core/heights";
import { totalWidth } from "../core/lanes";
import type { Lane, RawNode, Tags } from "../core/types";
import { NODE_KINDS, nodeKind } from "../render/layers";
import type { EditorEngine } from "./engine";

const GROUPS: [string, RegExp][] = [
  ["Name and reference", /^(name|alt_name|official_name|old_name|short_name|loc_name|ref|int_ref|nat_ref|reg_ref|old_ref|addr:|destination|wikidata|wikipedia|tiger:name_)/],
  ["Road", /^(highway|oneway|junction|service|maxspeed|minspeed|access|motor_vehicle|vehicle|motorcar|hgv|bicycle|foot|horse|psv|bus|taxi|surface|smoothness|lit|toll|traffic_calming|overtaking|priority_road|noexit|area)/],
  ["Lanes", /^(lanes|turn|width|change|placement|bus:lanes|psv:lanes|hov|destination:lanes|maxspeed:lanes|lane_markings)/],
  ["Sides", /^(sidewalk|cycleway|parking|busway|shoulder|kerb|verge)/],
  ["Height and structure", /^(layer|level|bridge|tunnel|covered|incline|man_made|embankment|cutting|location|maxheight|maxweight|ele)/],
];

/** The wiki page of a key: side and direction suffixes dropped, so `sidewalk:left` links Key:sidewalk. */
export function wikiKey(k: string): string {
  let key = k;
  if (/^name:/.test(key)) key = "name";
  key = key.replace(/:(left|right|both|forward|backward|both_ways|lanes|conditional)(?=:|$)/g, (m, p) => (p === "lanes" ? m : ""));
  return `https://wiki.openstreetmap.org/wiki/Key:${encodeURIComponent(key)}`;
}

const VALUE_PAGES = new Set(["highway", "surface", "service", "junction", "bridge", "tunnel", "cycleway", "busway", "sidewalk"]);

function grouped(tags: Tags): [string, string[]][] {
  const out = new Map<string, string[]>();
  for (const k of Object.keys(tags).sort()) {
    const g = GROUPS.find(([, re]) => re.test(k))?.[0] ?? "Other";
    if (!out.has(g)) out.set(g, []);
    out.get(g)!.push(k);
  }
  return [...GROUPS.map(([g]) => g), "Other"].filter((g) => out.has(g)).map((g) => [g, out.get(g)!]);
}

interface LiveWay {
  version: number;
  timestamp: string;
  user: string;
  changeset: number;
  tags: Tags;
}

const LIVE = new Map<number, Promise<LiveWay | null>>();

/** The way as OSM has it now, once per session per way. */
function fetchLive(api: string, id: number): Promise<LiveWay | null> {
  let p = LIVE.get(id);
  if (!p) {
    p = fetch(`${api}/api/0.6/way/${id}.json`, { headers: { Accept: "application/json" } }).then(async (r) => {
      if (r.status === 410 || r.status === 404) return null;
      if (!r.ok) throw new Error(`OSM API ${r.status}`);
      const e = ((await r.json()) as { elements?: LiveWay[] }).elements?.[0];
      return e ? { version: e.version, timestamp: e.timestamp, user: e.user, changeset: e.changeset, tags: e.tags ?? {} } : null;
    });
    p.catch(() => LIVE.delete(id));
    LIVE.set(id, p);
  }
  return p;
}

function LiveSection({ id, base, api, web }: { id: number; base: Tags; api: string; web: string }) {
  const [state, setState] = useState<{ id: number; live?: LiveWay | null; error?: string } | null>(null);
  useEffect(() => {
    let off = false;
    setState({ id });
    const t = setTimeout(() => {
      fetchLive(api, id).then(
        (live) => !off && setState({ id, live }),
        (e: Error) => !off && setState({ id, error: e.message }),
      );
    }, 350);
    return () => {
      off = true;
      clearTimeout(t);
    };
  }, [id, api]);
  if (!state || state.id !== id || (state.live === undefined && !state.error)) return <div className="lw-muted">Asking OSM for the current version…</div>;
  if (state.error) return <div className="lw-warn">OSM did not answer: {state.error}</div>;
  if (state.live === null) return <div className="lw-err">This way is deleted in OSM since the extract.</div>;
  const live = state.live!;
  const keys = [...new Set([...Object.keys(base), ...Object.keys(live.tags)])].filter((k) => base[k] !== live.tags[k]).sort();
  return (
    <>
      <div>
        Version {live.version} by{" "}
        <a href={`${web}/user/${encodeURIComponent(live.user)}`} target="_blank" rel="noreferrer">
          {live.user}
        </a>
        , {new Date(live.timestamp).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })} ·{" "}
        <a href={`${web}/changeset/${live.changeset}`} target="_blank" rel="noreferrer">
          changeset {live.changeset}
        </a>
      </div>
      {keys.length === 0 ? (
        <div className="lw-muted">Tags are the same as in the extract.</div>
      ) : (
        <div className="lw-diff">
          <div className="lw-warn">Changed in OSM since the extract:</div>
          {keys.map((k) => (
            <div key={k}>
              {k}: <span className="lw-minus">{base[k] ?? "—"}</span> → <span className="lw-plus">{live.tags[k] ?? "—"}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

const nodeName = (n: RawNode) => {
  const t = n.tags;
  const kind = NODE_KINDS[nodeKind(n)].label;
  const what = t.highway === "crossing" ? "Crossing" : kind === "Other" ? (t.highway ?? t.railway ?? "node").replace(/_/g, " ") : kind;
  const extra = t.crossing && t.highway === "crossing" ? ` (${t.crossing.replace(/_/g, " ")})` : t.name ? ` · ${t.name}` : "";
  return `${what}${extra}`;
};

export function RoadDetails({ id, tags, base, lanes, engine, onSelect, onSelectNode, liveApi, liveWeb }: {
  id: number;
  tags: Tags;
  base: Tags;
  lanes: Lane[];
  engine: EditorEngine;
  onSelect: (id: number) => void;
  onSelectNode: (id: number) => void;
  liveApi: string;
  liveWeb: string;
}) {
  const way = engine.session.way(id);
  const coords = way?.coords ?? [];
  let length = 0;
  for (let i = 1; i < coords.length; i++) length += metres(coords[i - 1], coords[i]);
  const [allPaths, setAllPaths] = useState(false);
  const junctions = engine.junctionsOf(id);
  const isP = (j: { id: number }) => isPath(engine.session.tagsOf(j.id) ?? {});
  const roads = junctions.filter((j) => !isP(j));
  const paths = junctions.filter(isP);
  const listed = allPaths ? [...roads, ...paths] : roads;
  const nodes = engine.nodesOn(id);
  const ends = [coords[0], coords[coords.length - 1]].filter((c, i) => c && !junctions.some((j) => j.vertex === (i === 0 ? 0 : coords.length - 1))).length;
  const mesh = engine.mesh(id);
  const top = mesh ? Math.max(0, ...mesh.polys.flatMap((p) => p.ring.map((q) => q[2]))) : 0;
  return (
    <div className="lw-details">
      <div className="lw-section lw-first">
        <div className="lw-section-title">Geometry</div>
        <table className="lw-kv">
          <tbody>
            <tr><th>Length</th><td>{length >= 1000 ? `${(length / 1000).toFixed(2)} km` : `${length.toFixed(0)} m`}</td></tr>
            <tr><th>Vertices</th><td>{coords.length}</td></tr>
            <tr><th>Width</th><td>{totalWidth(lanes).toFixed(1)} m across {lanes.length} strips{tags.width ? ` (width=${tags.width})` : ""}</td></tr>
            <tr><th>Height</th><td>{top > 0.05 ? `up to ${top.toFixed(1)} m` : "street level"}</td></tr>
            <tr><th>Dead ends</th><td>{ends === 0 ? "none: both ends meet other roads" : ends === 1 ? "one end meets no other road" : "neither end meets another road"}</td></tr>
          </tbody>
        </table>
      </div>

      <div className="lw-section">
        <div className="lw-section-title">
          Meets {roads.length} road{roads.length === 1 ? "" : "s"}
          {paths.length > 0 && <span className="lw-muted"> and {paths.length} path{paths.length === 1 ? "" : "s"}</span>}
        </div>
        <ul className="lw-list">
          {listed.map((j) => {
            const t = engine.session.tagsOf(j.id) ?? {};
            return (
              <li key={j.id}>
                <button className="lw-link" onClick={() => onSelect(j.id)}>
                  {t.name ?? t.ref ?? t.highway ?? `w${j.id}`}
                </button>{" "}
                <span className="lw-muted">
                  {t.highway} · {j.vertex === 0 ? "at the start" : j.vertex === coords.length - 1 ? "at the end" : `vertex ${j.vertex + 1}`}
                </span>
              </li>
            );
          })}
        </ul>
        {paths.length > 0 && (
          <button className="lw-link lw-muted" onClick={() => setAllPaths(!allPaths)}>
            {allPaths ? "Hide the paths" : `Show the ${paths.length} footways and paths`}
          </button>
        )}
      </div>

      {nodes.length > 0 && (
        <div className="lw-section">
          <div className="lw-section-title">On this road: {nodes.length} tagged node{nodes.length === 1 ? "" : "s"}</div>
          <ul className="lw-list">
            {nodes.map((n) => (
              <li key={n.id}>
                <span className="lw-swatch lw-dot" style={{ background: `rgb(${NODE_KINDS[nodeKind(n)].color.join(",")})` }} />
                <button className="lw-link" onClick={() => onSelectNode(n.id)}>
                  {nodeName(n)}
                </button>{" "}
                <span className="lw-muted">n{n.id}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="lw-section">
        <div className="lw-section-title">In OSM now</div>
        <LiveSection id={id} base={base} api={liveApi} web={liveWeb} />
        <div className="lw-row lw-links">
          <a href={`${liveWeb}/way/${id}`} target="_blank" rel="noreferrer">osm.org</a>
          <a href={`${liveWeb}/way/${id}/history`} target="_blank" rel="noreferrer">History</a>
          <a href={`${liveWeb}/edit?editor=id&way=${id}`} target="_blank" rel="noreferrer">Edit in iD</a>
          <a href={`https://overpass-turbo.eu/?Q=${encodeURIComponent(`way(${id});(._;>;);out meta;`)}&R`} target="_blank" rel="noreferrer">Overpass</a>
        </div>
      </div>

      {grouped(tags).map(([g, keys]) => (
        <div className="lw-section" key={g}>
          <div className="lw-section-title">{g}</div>
          <table className="lw-kv">
            <tbody>
              {keys.map((k) => (
                <tr key={k} className={tags[k] !== base[k] ? "lw-changed" : ""}>
                  <th>
                    <a href={wikiKey(k)} target="_blank" rel="noreferrer" title={`${k} on the OSM wiki`}>
                      {k}
                    </a>
                  </th>
                  <td>
                    {VALUE_PAGES.has(k) && !tags[k].includes(";") ? (
                      <a href={`https://wiki.openstreetmap.org/wiki/Tag:${encodeURIComponent(`${k}=${tags[k]}`)}`} target="_blank" rel="noreferrer">
                        {tags[k]}
                      </a>
                    ) : (
                      tags[k]
                    )}
                    {tags[k] !== base[k] && <span className="lw-muted"> (was {base[k] ?? "—"})</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

/** A selected node: its tags and the roads it is on. */
export function NodeDetails({ node, engine, onSelect, liveWeb }: { node: RawNode; engine: EditorEngine; onSelect: (id: number) => void; liveWeb: string }) {
  const ways = engine.waysAtNode(node.id);
  return (
    <div className="lw-details">
      <div className="lw-road-title">
        <div>
          <span className="lw-swatch lw-dot" style={{ background: `rgb(${NODE_KINDS[nodeKind(node)].color.join(",")})` }} />
          <strong>{nodeName(node)}</strong>
        </div>
        <a className="lw-muted" href={`${liveWeb}/node/${node.id}`} target="_blank" rel="noreferrer">
          n{node.id}
        </a>
      </div>
      <table className="lw-kv">
        <tbody>
          {Object.keys(node.tags)
            .sort()
            .map((k) => (
              <tr key={k}>
                <th>
                  <a href={wikiKey(k)} target="_blank" rel="noreferrer">
                    {k}
                  </a>
                </th>
                <td>{node.tags[k]}</td>
              </tr>
            ))}
        </tbody>
      </table>
      <div className="lw-section">
        <div className="lw-section-title">On {ways.length} road{ways.length === 1 ? "" : "s"}</div>
        <ul className="lw-list">
          {ways.map((w) => {
            const t = engine.session.tagsOf(w) ?? {};
            return (
              <li key={w}>
                <button className="lw-link" onClick={() => onSelect(w)}>
                  {t.name ?? t.ref ?? t.highway ?? `w${w}`}
                </button>{" "}
                <span className="lw-muted">{t.highway}</span>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="lw-row lw-links">
        <a href={`${liveWeb}/node/${node.id}`} target="_blank" rel="noreferrer">osm.org</a>
        <a href={`${liveWeb}/node/${node.id}/history`} target="_blank" rel="noreferrer">History</a>
        <a href={`${liveWeb}/edit?editor=id&node=${node.id}`} target="_blank" rel="noreferrer">Edit in iD</a>
      </div>
      <p className="lw-muted">Nodes are read-only in this version: edit their tags in iD or JOSM.</p>
    </div>
  );
}
