// Finding roads by name: OSM cuts one street into many ways (at every bridge, lane change or bus lane), so a search
// answers with streets, each the set of its loaded ways. Pure.
import type { Tags } from "./types";

export interface StreetHit {
  /** what the list shows: the name, else the ref */
  label: string;
  /** the road classes in it, most common first ("secondary", "tertiary") */
  classes: string[];
  /** every loaded way of the street */
  ways: number[];
  /** an exact way id typed */
  exact?: boolean;
}

const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The streets whose name or ref matches `query`, best first: a name that starts with the query, then one that has a
 * word starting with it, then one that merely contains it; more loaded ways before fewer. "w123" or "123" finds way 123.
 */
export function findStreets(query: string, ways: Iterable<[number, Tags]>, limit = 8): StreetHit[] {
  const q = norm(query);
  if (q.length < 2 && !/^\d+$/.test(q)) return [];
  const idQ = /^w?(\d{1,12})$/.exec(q)?.[1];
  const groups = new Map<string, { label: string; rank: number; ways: number[]; classes: Map<string, number> }>();
  let exact: StreetHit | null = null;
  for (const [id, t] of ways) {
    if (idQ && String(id) === idQ) exact = { label: t.name ?? t.ref ?? `Way ${id}`, classes: t.highway ? [t.highway] : [], ways: [id], exact: true };
    const name = t.name ?? "";
    const ref = t.ref ?? "";
    let rank = -1;
    let label = name;
    const n = norm(name);
    if (n) {
      if (n.startsWith(q)) rank = 0;
      else if (n.includes(" " + q)) rank = 1;
      else if (n.includes(q)) rank = 2;
    }
    if (rank < 0 && ref) {
      const r = norm(ref);
      if (r === q || r.split(/[;/]/).some((x) => x.trim() === q)) {
        rank = 0;
        label = name || ref;
      }
    }
    if (rank < 0) continue;
    const key = norm(label);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { label, rank, ways: [], classes: new Map() }));
    g.rank = Math.min(g.rank, rank);
    g.ways.push(id);
    if (t.highway) g.classes.set(t.highway, (g.classes.get(t.highway) ?? 0) + 1);
  }
  const hits = [...groups.values()]
    .sort((a, b) => a.rank - b.rank || b.ways.length - a.ways.length || a.label.localeCompare(b.label))
    .slice(0, limit)
    .map((g) => ({ label: g.label, classes: [...g.classes].sort((a, b) => b[1] - a[1]).map(([c]) => c), ways: g.ways.sort((a, b) => a - b) }));
  return exact ? [exact, ...hits.slice(0, limit - 1)] : hits;
}
