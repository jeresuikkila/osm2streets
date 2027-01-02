// Projects in the editor: the host's store (where projects live: a server, a folder, anything) and the hook that
// keeps the open project in step with the edit session. An open project is the engine's draft store: every change
// is written to it and saved after a short pause; a save names the version it started from, so two windows on one
// project never overwrite each other silently (the second gets a conflict to settle).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Draft } from "../core/history";
import { draftCounts, sameDraft, type Project, type ProjectStatus, type ProjectSummary, type ProjectView } from "../core/project";
import { localDraftStore, type DraftStore, type EditorEngine } from "./engine";

export interface ProjectPatch {
  name?: string;
  status?: ProjectStatus;
  notes?: string;
  draft?: Draft;
  view?: ProjectView | null;
}

export type ProjectSaveResult = { ok: true; project: ProjectSummary } | { ok: false; current: ProjectSummary };

/** Where projects live. The host implements it (sisumaps: D1 through /api/lanework/projects). */
export interface ProjectStore {
  list(): Promise<ProjectSummary[]>;
  get(id: string): Promise<Project | null>;
  create(p: { name: string; place: string; draft: Draft; view: ProjectView | null; status?: ProjectStatus; notes?: string }): Promise<Project>;
  /** saves only while the project is still at version `base` */
  save(id: string, base: number, patch: ProjectPatch): Promise<ProjectSaveResult>;
  remove(id: string): Promise<void>;
  /** the address that opens the project (Share copies it) */
  link(id: string): string;
}

/** What the host hands the editor to turn projects on. */
export interface ProjectsConfig {
  store: ProjectStore;
  /** the place the editor shows (a city id), and its name */
  place: string;
  placeName: string;
  /** the project the editor opens with (loaded by the host); null: work in progress kept in this browser */
  open: Project | null;
  /** saving is allowed (signed in); without it projects open read-only, as a copy to work on */
  canSave: boolean;
  /** open another project, or none (null): the host remounts the editor on it */
  onOpen: (id: string | null, place: string) => void;
  /** the work on screen became a project (saved for the first time): the host puts its id in the address */
  onCreated: (p: ProjectSummary) => void;
  /** names of the host's places, for the projects list */
  placeNames?: Record<string, string>;
}

export type SaveState =
  /** nothing to save (no project, no changes) */
  | "idle"
  /** changes kept in this browser only */
  | "local"
  | "saving"
  | "saved"
  /** waiting for the pause after a change */
  | "pending"
  | "error"
  /** someone saved the project meanwhile */
  | "conflict"
  /** someone else's project: changes stay a local copy */
  | "copy";

const SAVE_DELAY = 1200;

export interface ProjectSync {
  project: ProjectSummary | null;
  state: SaveState;
  error: string | null;
  /** the project the engine's draft is kept in (null: the browser) */
  draftStore: DraftStore;
  /** save the work on screen as a new project (also: a copy of someone else's) */
  createFrom: (name: string) => Promise<ProjectSummary | null>;
  rename: (name: string) => void;
  setStatus: (s: ProjectStatus) => void;
  /** a conflict: overwrite what was saved meanwhile with the work on screen */
  keepMine: () => void;
  retry: () => void;
  noteView: (v: ProjectView) => void;
}

/**
 * The open project and its saving. `engineRef` is set once the editor has its engine (the store is created before
 * it: the engine reads its first draft from it).
 */
export function useProjectSync(config: ProjectsConfig | undefined, localKey: string | null, engineRef: { current: EditorEngine | null }): ProjectSync {
  const open = config?.open ?? null;
  const [project, setProject] = useState<ProjectSummary | null>(open);
  const [state, setState] = useState<SaveState>(open ? (open.canEdit && config?.canSave ? "saved" : "copy") : "idle");
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ project, config, saving: false, again: false, timer: 0 as ReturnType<typeof setTimeout> | 0, view: null as ProjectView | null, saved: open?.draft ?? null });
  live.current.project = project;
  live.current.config = config;
  const editable = (p: ProjectSummary | null) => !!p && p.canEdit && !!live.current.config?.canSave;

  const flush = useCallback(async () => {
    const L = live.current;
    const p = L.project;
    const store = L.config?.store;
    const engine = engineRef.current;
    if (!p || !store || !engine || !editable(p)) return;
    if (L.saving) {
      L.again = true;
      return;
    }
    const draft = engine.currentDraft();
    const patch: ProjectPatch = { view: L.view ?? undefined };
    if (!sameDraft(draft, L.saved)) patch.draft = draft;
    if (!patch.draft && !patch.view) {
      setState("saved");
      return;
    }
    L.saving = true;
    setState("saving");
    try {
      const r = await store.save(p.id, p.version, patch);
      if (r.ok) {
        if (patch.draft) L.saved = patch.draft;
        L.view = null;
        setProject(r.project);
        L.project = r.project;
        setError(null);
        setState("saved");
      } else {
        conflictAt.current = r.current.version;
        setState("conflict");
      }
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
      setState("error");
    } finally {
      L.saving = false;
      if (L.again) {
        L.again = false;
        void flush();
      }
    }
  }, [engineRef]); // eslint-disable-line react-hooks/exhaustive-deps
  const conflictAt = useRef<number | null>(null);

  const schedule = useCallback(() => {
    const L = live.current;
    if (L.timer) clearTimeout(L.timer);
    L.timer = setTimeout(() => {
      L.timer = 0;
      void flush();
    }, SAVE_DELAY);
  }, [flush]);

  // one store for the life of the editor: it forwards to the browser or to the open project
  const local = useMemo(() => (localKey ? localDraftStore(localKey) : null), [localKey]);
  const draftStore = useMemo<DraftStore>(
    () => ({
      read: () => (live.current.project ? (open?.id === live.current.project.id ? open.draft : null) : local?.read() ?? null),
      write: (d) => {
        const L = live.current;
        if (!L.project) {
          local?.write(d);
          setState(d ? "local" : "idle");
          return;
        }
        if (!editable(L.project)) {
          setState("copy");
          return;
        }
        if (conflictAt.current !== null) return; // settled by keepMine or by reloading
        if (sameDraft(d ?? { version: 2, source: "", ways: [], pins: [] }, L.saved ?? { version: 2, source: "", ways: [], pins: [] }) && !L.view) return;
        setState("pending");
        schedule();
      },
    }),
    [open, local, schedule], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // a scratch session with a stored draft shows it as kept locally
  useEffect(() => {
    if (!open && local?.read()) setState("local");
  }, [open, local]);

  // leaving the page saves what is waiting
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden" && (live.current.timer || live.current.view)) {
        clearTimeout(live.current.timer);
        live.current.timer = 0;
        void flush();
      }
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      if (live.current.timer) {
        clearTimeout(live.current.timer);
        void flush();
      }
    };
  }, [flush]);

  const createFrom = useCallback(
    async (name: string): Promise<ProjectSummary | null> => {
      const c = live.current.config;
      const engine = engineRef.current;
      if (!c || !engine || !c.canSave) return null;
      setState("saving");
      try {
        const draft = engine.currentDraft();
        const created = await c.store.create({ name, place: c.place, draft, view: live.current.view });
        const summary: ProjectSummary = { ...created };
        delete (summary as Partial<Project>).draft;
        live.current.saved = draft;
        live.current.view = null;
        live.current.project = summary;
        conflictAt.current = null;
        setProject(summary);
        // the edits on screen now live in the project: the browser's copy goes
        local?.write(null);
        engine.setDraftStore(draftStore, true);
        setState("saved");
        setError(null);
        c.onCreated(summary);
        return summary;
      } catch (e) {
        setError(String((e as Error)?.message ?? e));
        setState("error");
        return null;
      }
    },
    [engineRef, local, draftStore],
  );

  const patchMeta = useCallback(async (patch: ProjectPatch) => {
    const L = live.current;
    const p = L.project;
    if (!p || !L.config || !editable(p)) return;
    setProject({ ...p, ...(patch.name ? { name: patch.name } : {}), ...(patch.status ? { status: patch.status } : {}) });
    try {
      const r = await L.config.store.save(p.id, p.version, patch);
      if (r.ok) {
        L.project = r.project;
        setProject(r.project);
      } else {
        conflictAt.current = r.current.version;
        setState("conflict");
      }
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
      setState("error");
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const keepMine = useCallback(() => {
    const L = live.current;
    if (!L.project || conflictAt.current === null) return;
    L.project = { ...L.project, version: conflictAt.current };
    conflictAt.current = null;
    L.saved = null;
    void flush();
  }, [flush]);

  return {
    project,
    state,
    error,
    draftStore,
    createFrom,
    rename: (name) => void patchMeta({ name }),
    setStatus: (status) => void patchMeta({ status }),
    keepMine,
    retry: () => void flush(),
    // the camera is saved with the next change, or when the page is left
    noteView: (v) => {
      live.current.view = v;
    },
  };
}

export const countsOf = draftCounts;
