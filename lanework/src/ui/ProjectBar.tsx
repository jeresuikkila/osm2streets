// The project in the top bar: its name (click to rename), where it is (status), whether it is saved, and the Share
// popover (save the work as a project, copy its link). ProjectsDialog lists every project to open one or start new.
import { useEffect, useMemo, useRef, useState } from "react";
import { ago, describeCounts, defaultProjectName, PROJECT_STATUSES, type ProjectStatus, type ProjectSummary } from "../core/project";
import { Icon } from "./icons";
import type { ProjectSync, ProjectsConfig, SaveState } from "./projects";

const SAVE_TEXT: Record<SaveState, string> = {
  idle: "",
  local: "Not saved",
  pending: "Saving…",
  saving: "Saving…",
  saved: "Saved",
  error: "Not saved",
  conflict: "Changed elsewhere",
  copy: "Your copy",
};

export function SaveBadge({ sync, onRetry }: { sync: ProjectSync; onRetry: () => void }) {
  const s = sync.state;
  if (s === "idle") return null;
  const tone = s === "saved" ? "ok" : s === "error" || s === "conflict" ? "bad" : s === "local" || s === "copy" ? "warn" : "busy";
  const title =
    s === "local"
      ? "Your changes are kept in this browser only. Save them as a project to keep them anywhere and share them."
      : s === "copy"
        ? "This is someone else's project. Your changes stay in this tab until you save a copy."
        : s === "error"
          ? `Saving failed: ${sync.error ?? "unknown error"}. Click to try again.`
          : s === "conflict"
            ? "Someone saved this project in another window meanwhile."
            : s === "saved" && sync.project
              ? `Saved ${ago(sync.project.updatedAt)} by ${sync.project.updatedBy}`
              : undefined;
  return (
    <button type="button" className={`lw-save lw-save-${tone}`} title={title} onClick={s === "error" ? onRetry : undefined} aria-live="polite">
      {s === "saved" ? <Icon name="check" size={14} /> : s === "saving" || s === "pending" ? <span className="lw-spin" aria-hidden /> : <span className="lw-save-dot" aria-hidden />}
      {SAVE_TEXT[s]}
    </button>
  );
}

export function StatusPill({ status, onChange, disabled }: { status: ProjectStatus; onChange: (s: ProjectStatus) => void; disabled?: boolean }) {
  return (
    <label className={`lw-pstatus lw-pstatus-${status}`} title={PROJECT_STATUSES.find((p) => p.id === status)?.hint}>
      <span className="lw-pstatus-dot" aria-hidden />
      <select value={status} disabled={disabled} onChange={(e) => onChange(e.target.value as ProjectStatus)} aria-label="Project status">
        {PROJECT_STATUSES.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The project's name: a click turns it into a field; Enter or leaving it renames, Escape keeps the old name. */
export function ProjectName({ sync, fallback }: { sync: ProjectSync; fallback: string }) {
  const p = sync.project;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const canRename = !!p && p.canEdit && sync.state !== "copy";
  if (!p) return <span className="lw-pname lw-pname-scratch">{fallback}</span>;
  if (editing)
    return (
      <input
        className="lw-pname-input"
        autoFocus
        value={value}
        maxLength={120}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          setEditing(false);
          if (value.trim() && value.trim() !== p.name) sync.rename(value.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          if (e.key === "Escape") {
            setValue(p.name);
            setEditing(false);
          }
        }}
        aria-label="Project name"
      />
    );
  return (
    <button
      type="button"
      className="lw-pname"
      disabled={!canRename}
      title={canRename ? "Rename" : `${p.name} (by ${p.createdBy})`}
      onClick={() => {
        setValue(p.name);
        setEditing(true);
      }}
    >
      {p.name}
    </button>
  );
}

/** Share: save the work as a project when it is not one yet, then the link to copy. */
export function SharePopover({ sync, config, onClose }: { sync: ProjectSync; config: ProjectsConfig; onClose: () => void }) {
  const p = sync.project;
  const mine = !!p && p.canEdit && config.canSave;
  const [name, setName] = useState(() => (p && !mine ? `${p.name} (copy)` : defaultProjectName(config.placeName)));
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const off = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".lw-share-btn")) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", off);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", off);
      window.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  const link = p ? config.store.link(p.id) : "";
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* the field stays selectable */
    }
  };
  const save = async () => {
    setBusy(true);
    await sync.createFrom(name.trim() || defaultProjectName(config.placeName));
    setBusy(false);
  };
  return (
    <div className="lw-pop lw-share" ref={ref} role="dialog" aria-label="Share">
      {!config.canSave ? (
        <p className="lw-muted">Sign in to save your work as a project and share it.</p>
      ) : !mine ? (
        <>
          <div className="lw-pop-title">{p ? "Save your own copy" : "Save as a project"}</div>
          <p className="lw-muted">{p ? `${p.name} is ${p.createdBy}'s. A copy keeps your changes and has its own link.` : "A project keeps your changes on the server: open it on any device, and send its link for a review."}</p>
          <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void save()} maxLength={120} aria-label="Project name" autoFocus />
          <div className="lw-pop-actions">
            <button type="button" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="lw-primary" disabled={busy} onClick={() => void save()}>
              {busy ? "Saving…" : p ? "Save copy" : "Save project"}
            </button>
          </div>
          {sync.error && <p className="lw-err">{sync.error}</p>}
        </>
      ) : (
        <>
          <div className="lw-pop-title">Share {p!.name}</div>
          <p className="lw-muted">Anyone signed in can open this link. They see your changes and can save their own copy; only you change this project.</p>
          <div className="lw-copy">
            <input readOnly value={link} onFocus={(e) => e.target.select()} aria-label="Project link" />
            <button type="button" className="lw-primary" onClick={() => void copy()}>
              <Icon name={copied ? "check" : "copy"} size={15} /> {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="lw-pop-row">
            <span className="lw-muted">Status</span>
            <StatusPill status={p!.status} onChange={sync.setStatus} />
          </div>
        </>
      )}
    </div>
  );
}

/** Every project, newest first: open one, start new, delete your own. */
export function ProjectsDialog({ config, current, onClose }: { config: ProjectsConfig; current: string | null; onClose: () => void }) {
  const [list, setList] = useState<ProjectSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"place" | "all">("place");
  const [q, setQ] = useState("");
  const [confirm, setConfirm] = useState<string | null>(null);
  const load = () =>
    config.store
      .list()
      .then(setList)
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (list ?? []).filter((p) => (filter === "all" || p.place === config.place) && (!s || p.name.toLowerCase().includes(s) || p.createdBy.toLowerCase().includes(s)));
  }, [list, filter, q, config.place]);
  const placeName = (id: string) => config.placeNames?.[id] ?? (id === config.place ? config.placeName : id);
  return (
    <div className="lw-modal-back" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="lw-modal" role="dialog" aria-label="Projects">
        <div className="lw-modal-head">
          <div>
            <div className="lw-modal-title">Projects</div>
            <div className="lw-muted">Saved road edits: open one to keep working, or start fresh.</div>
          </div>
          <button type="button" className="lw-icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="close" />
          </button>
        </div>
        <div className="lw-modal-tools">
          <div className="lw-seg" role="radiogroup" aria-label="Which projects">
            <button type="button" role="radio" aria-checked={filter === "place"} className={filter === "place" ? "lw-on" : ""} onClick={() => setFilter("place")}>
              {config.placeName}
            </button>
            <button type="button" role="radio" aria-checked={filter === "all"} className={filter === "all" ? "lw-on" : ""} onClick={() => setFilter("all")}>
              Everywhere
            </button>
          </div>
          <input className="lw-modal-search" placeholder="Filter by name or person" value={q} onChange={(e) => setQ(e.target.value)} />
          <button type="button" className="lw-primary" onClick={() => config.onOpen(null, config.place)} title="An empty session in this city; your current project stays saved">
            <Icon name="plus" size={15} /> New
          </button>
        </div>
        <div className="lw-plist">
          {error && <p className="lw-err">{error}</p>}
          {!list && !error && <p className="lw-muted">Loading…</p>}
          {list && !shown.length && <p className="lw-muted lw-plist-empty">{list.length ? "No project matches." : "No projects yet. Edit some roads, then Share › Save project."}</p>}
          {shown.map((p) => (
            <div key={p.id} className={`lw-prow${p.id === current ? " lw-prow-on" : ""}`}>
              <button type="button" className="lw-prow-main" onClick={() => config.onOpen(p.id, p.place)}>
                <span className="lw-prow-name">{p.name}</span>
                <span className="lw-prow-meta">
                  {filter === "all" ? `${placeName(p.place)} · ` : ""}
                  {describeCounts(p.ways, p.pins)} · {p.updatedBy === p.createdBy ? p.createdBy : `${p.createdBy}, edited by ${p.updatedBy}`} · {ago(p.updatedAt)}
                </span>
              </button>
              <span className={`lw-pstatus lw-pstatus-${p.status} lw-pstatus-static`}>
                <span className="lw-pstatus-dot" aria-hidden />
                {PROJECT_STATUSES.find((s) => s.id === p.status)?.label}
              </span>
              {p.canEdit && p.id !== current &&
                (confirm === p.id ? (
                  <button type="button" className="lw-danger-solid" onBlur={() => setConfirm(null)} autoFocus onClick={() => void config.store.remove(p.id).then(load, (e: Error) => setError(e.message))}>
                    Delete
                  </button>
                ) : (
                  <button type="button" className="lw-icon-btn lw-danger" title="Delete this project" aria-label={`Delete ${p.name}`} onClick={() => setConfirm(p.id)}>
                    <Icon name="trash" size={16} />
                  </button>
                ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
