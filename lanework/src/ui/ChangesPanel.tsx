// The change set: every edited way with its tag diff and problems, and the exports.
import { useEffect, useState } from "react";
import { fetchOsmWays, josmUrl, jsonPatch, osmChange } from "../core/export";
import type { HeightPin } from "../core/elevation";
import type { SentChangeset, WayChange } from "../core/history";
import { ago } from "../core/project";
import { defaultComment, uploadChanges, UploadError } from "../core/upload";
import { validate } from "../core/validate";
import { download } from "./download";
import { login, logout, storedToken, userDetails, webOf, type OsmConfig, type OsmUser } from "./osm-auth";


/** Sending the change set to OSM: sign in, review, changeset comment, upload. Off without an OAuth app. */
function UploadSection({ changes, osm, errors, onUploaded }: { changes: WayChange[]; osm?: OsmConfig; errors: number; onUploaded: (ids: number[], changeset: number) => void }) {
  const [token, setToken] = useState<string | null>(() => (osm ? storedToken(osm) : null));
  const [user, setUser] = useState<OsmUser | null>(null);
  const [comment, setComment] = useState("");
  const [hashtags, setHashtags] = useState("#lanework");
  const [source, setSource] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; level?: "err" | "ok"; changeset?: number } | null>(null);
  const suggested = defaultComment(changes);
  useEffect(() => {
    if (!osm || !token) return;
    let off = false;
    userDetails(osm, token).then(
      (u) => {
        if (off) return;
        if (!u) {
          logout(osm);
          setToken(null);
        }
        setUser(u);
      },
      () => undefined,
    );
    return () => {
      off = true;
    };
  }, [osm, token]);
  if (!osm) return null;
  const web = webOf(osm);
  const where = osm.label ?? new URL(web).host;
  if (!osm.clientId && changes.length)
    return (
      <div className="lw-upload">
        <div className="lw-section-title">Upload to OSM</div>
        <p className="lw-muted">Uploading needs an OSM OAuth 2 app registered for this site ({where}). Until then, open the changes in JOSM and upload from there.</p>
      </div>
    );
  const statusLine = status && (
    <div className={`lw-status ${status.level === "err" ? "lw-err" : ""}`}>
      {status.text}
      {status.changeset ? (
        <>
          {" "}
          <a href={`${web}/changeset/${status.changeset}`} target="_blank" rel="noreferrer">
            Changeset {status.changeset}
          </a>
        </>
      ) : null}
    </div>
  );
  if (!changes.length) return statusLine || null;
  const signIn = async () => {
    setBusy(true);
    setStatus(null);
    try {
      setToken(await login(osm));
    } catch (e) {
      setStatus({ text: (e as Error).message, level: "err" });
    } finally {
      setBusy(false);
    }
  };
  const upload = async () => {
    const text = comment.trim() || suggested;
    if (!confirm(`Upload ${changes.length} way${changes.length === 1 ? "" : "s"} to ${where} as ${user?.name ?? "you"}?\n\n"${text}"\n\nThis publishes the edits to OpenStreetMap.`)) return;
    setBusy(true);
    try {
      const r = await uploadChanges({
        api: osm.api,
        token: token!,
        changes,
        meta: { comment: text, hashtags, source, createdBy: "Lanework 0.1" },
        onStep: (step, d) => setStatus({ text: { fetching: "Reading the current versions…", opening: "Opening a changeset…", uploading: `Uploading (${d})…`, closing: "Closing the changeset…" }[step] }),
      });
      const left = new Set(r.conflicts.map((c) => c.id)).size;
      const parts: string[] = [];
      if (r.uploaded.length) parts.push(`Uploaded ${r.uploaded.length} way${r.uploaded.length === 1 ? "" : "s"}.`);
      if (left) parts.push(`${left} left out: changed in OSM since the extract (${r.conflicts.slice(0, 3).map((c) => `w${c.id} ${c.key}`).join(", ")}). Check them and edit again.`);
      if (r.missing.length) parts.push(`${r.missing.length} deleted in OSM.`);
      if (!r.uploaded.length && !left && !r.missing.length) parts.push("Nothing was uploaded.");
      setStatus({ text: parts.join(" "), level: r.uploaded.length ? "ok" : "err", changeset: r.changeset || undefined });
      if (r.uploaded.length) {
        onUploaded(r.uploaded.map((u) => u.id), r.changeset);
        setComment("");
        setReviewed(false);
      }
    } catch (e) {
      const err = e as UploadError;
      if (err.status === 401) {
        logout(osm);
        setToken(null);
      }
      setStatus({ text: `${err.message}${err.changeset ? " Nothing in that changeset was saved: the upload is all or nothing." : ""}`, level: "err", changeset: err.changeset });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="lw-upload">
      <div className="lw-section-title">
        Upload to OSM <span className="lw-muted">· {where}</span>
      </div>
      {!token ? (
        <button disabled={busy} onClick={signIn}>
          Sign in to {where}
        </button>
      ) : (
        <>
          <div className="lw-row">
            <span>Signed in as <strong>{user?.name ?? "…"}</strong></span>
            <button className="lw-link" onClick={() => { logout(osm); setToken(null); setUser(null); }}>
              sign out
            </button>
          </div>
          <label className="lw-field">
            Changeset comment
            <textarea rows={2} value={comment} placeholder={suggested} onChange={(e) => setComment(e.target.value)} />
          </label>
          <div className="lw-row">
            <label className="lw-field lw-half">
              Hashtags
              <input value={hashtags} onChange={(e) => setHashtags(e.target.value)} />
            </label>
            <label className="lw-field lw-half">
              Source
              <input value={source} placeholder="survey, imagery…" onChange={(e) => setSource(e.target.value)} />
            </label>
          </div>
          <label className="lw-check">
            <input type="checkbox" checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} /> I checked every change above
          </label>
          <button className="lw-on" disabled={busy || !reviewed || errors > 0} onClick={upload} title={errors ? "fix the errors first" : undefined}>
            Upload {changes.length} way{changes.length === 1 ? "" : "s"}
          </button>
          {errors > 0 && <div className="lw-err">Fix the {errors} way{errors === 1 ? "" : "s"} with errors first.</div>}
        </>
      )}
      {statusLine}
    </div>
  );
}

/** The uploads made from this draft, newest first, each with its changeset on the OSM website. */
function SentSection({ sent, osm }: { sent: SentChangeset[]; osm?: OsmConfig }) {
  const web = osm ? webOf(osm) : "https://www.openstreetmap.org";
  const roads = sent.reduce((n, c) => n + c.ways.length, 0);
  return (
    <details className="lw-sent">
      <summary>
        Sent to OSM: {sent.length} {sent.length === 1 ? "changeset" : "changesets"}, {roads} {roads === 1 ? "road" : "roads"}
      </summary>
      <p className="lw-muted">Kept with the work so the streets build still draws them until its OSM data has them.</p>
      <ul>
        {[...sent].reverse().map((c) => (
          <li key={c.changeset}>
            <a href={`${web}/changeset/${c.changeset}`} target="_blank" rel="noreferrer">Changeset {c.changeset}</a>
            <span className="lw-muted"> · {c.ways.length} {c.ways.length === 1 ? "road" : "roads"} · {ago(c.at)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ChangesPanel({ changes, sourceId, onSelect, onRevert, onDiscard, osm, onUploaded, pins = [], sent = [] }: {
  changes: WayChange[];
  /** height pins: not OSM data, they go out in the JSON patch */
  pins?: HeightPin[];
  sourceId: string;
  onSelect: (id: number) => void;
  onRevert: (id: number) => void;
  onDiscard: () => void;
  osm?: OsmConfig;
  onUploaded: (ids: number[], changeset: number) => void;
  /** uploads made from this draft */
  sent?: SentChangeset[];
}) {
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const toJosm = async () => {
    setBusy(true);
    setStatus("Sending to JOSM…");
    let ok = 0;
    try {
      for (const c of changes) {
        // JOSM's remote control answers plain GETs; no-cors is enough to trigger it
        await fetch(josmUrl(c), { mode: "no-cors" });
        ok++;
      }
      setStatus(`Sent ${ok} way${ok === 1 ? "" : "s"} to JOSM: review them there and upload.`);
    } catch {
      setStatus("JOSM did not answer: start JOSM and turn on Preferences → Remote Control.");
    } finally {
      setBusy(false);
    }
  };
  const toOsc = async () => {
    setBusy(true);
    setStatus("Fetching the current ways from the OSM API…");
    try {
      const current = await fetchOsmWays(changes.map((c) => c.id));
      const r = osmChange(changes, current);
      download(`lanework-${stamp}.osc`, r.xml, "application/xml");
      const parts = [`${changes.length - r.conflicts.length - r.missing.length} ways written.`];
      if (r.conflicts.length) parts.push(`${new Set(r.conflicts.map((c) => c.id)).size} left out: changed in OSM since the extract (${r.conflicts.slice(0, 3).map((c) => `w${c.id} ${c.key}`).join(", ")}).`);
      if (r.missing.length) parts.push(`${r.missing.length} deleted in OSM.`);
      setStatus(parts.join(" "));
    } catch (e) {
      setStatus(`Could not reach the OSM API: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  const errors = changes.filter((c) => validate(c.tags).some((i) => i.level === "error")).length;
  return (
    <div className="lw-changes">
      <div className="lw-changes-head">
        <strong>{changes.length} changed way{changes.length === 1 ? "" : "s"}</strong>
        {errors > 0 && <span className="lw-err">{errors} with errors</span>}
        {pins.length > 0 && <span className="lw-muted">{pins.length} height pin{pins.length === 1 ? "" : "s"}</span>}
      </div>
      <ul>
        {changes.map((c) => (
          <li key={c.id}>
            <button className="lw-link" onClick={() => onSelect(c.id)}>
              {c.tags.name ?? c.tags.ref ?? c.tags.highway} <span className="lw-muted">w{c.id}</span>
            </button>
            <div className="lw-diff">
              {Object.entries(c.set).map(([k, v]) => (
                <div key={k}>
                  <span className="lw-plus">+</span> {k}={v}
                  {c.base[k] !== undefined && <span className="lw-muted"> (was {c.base[k]})</span>}
                </div>
              ))}
              {c.remove.map((k) => (
                <div key={k}>
                  <span className="lw-minus">−</span> {k}
                  <span className="lw-muted"> (was {c.base[k]})</span>
                </div>
              ))}
            </div>
            <button className="lw-x" title="revert this way" onClick={() => onRevert(c.id)}>
              ↺
            </button>
          </li>
        ))}
      </ul>
      {pins.length > 0 && (
        <p className="lw-muted">
          Height pins are Lanework's own (OSM has no tag for a road's profile): they are in the JSON patch, for the streets pipeline, and never uploaded to OSM.
        </p>
      )}
      {changes.length + pins.length > 0 && (
        <div className="lw-export">
          <button disabled={busy || !changes.length} onClick={toJosm} title="JOSM remote control on 127.0.0.1:8111: loads each way and sets the tags">
            Open in JOSM
          </button>
          <button disabled={busy || !changes.length} onClick={toOsc} title="osmChange with the current versions from the OSM API">
            Download .osc
          </button>
          <button disabled={busy} onClick={() => download(`lanework-${stamp}.json`, JSON.stringify(jsonPatch(changes, sourceId, new Date(), pins), null, 2), "application/json")} title="tag changes and height pins, for pipelines">
            JSON patch
          </button>
          <button className="lw-danger" disabled={busy} onClick={() => confirm("Discard every change?") && onDiscard()}>
            Discard all
          </button>
        </div>
      )}
      {status && <div className="lw-status">{status}</div>}
      {<UploadSection changes={changes} osm={osm} errors={errors} onUploaded={onUploaded} />}
      {sent.length > 0 && <SentSection sent={sent} osm={osm} />}
    </div>
  );
}
