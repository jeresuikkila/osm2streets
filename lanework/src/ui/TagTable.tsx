// Every tag of the selection, editable: the lane model is a view of these, never a second copy.
import { useState } from "react";
import type { Tags } from "../core/types";
import type { Edit } from "./CrossSection";

const LANE_KEYS = /^(lanes|turn:|bus:|psv:|width|layer|bridge|tunnel|oneway|sidewalk|cycleway|parking|busway|incline|shoulder|highway|maxspeed|covered)/;

export function TagTable({ tags, base, edit }: { tags: Tags; base: Tags; edit: Edit }) {
  const [newKey, setNewKey] = useState("");
  const [newVal, setNewVal] = useState("");
  const [all, setAll] = useState(false);
  const keys = Object.keys(tags).sort((a, b) => Number(!LANE_KEYS.test(a)) - Number(!LANE_KEYS.test(b)) || a.localeCompare(b));
  const removed = Object.keys(base).filter((k) => !(k in tags));
  const shown = all ? keys : keys.filter((k) => LANE_KEYS.test(k) || tags[k] !== base[k]);
  const commit = (k: string, v: string) => {
    if (v === tags[k]) return;
    edit(v === "" ? `Remove ${k}` : `Set ${k}`, () => ({ [k]: v === "" ? null : v }));
  };
  return (
    <div className="lw-tags">
      <div className="lw-tags-head">
        <span>Tags</span>
        <label>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> all {keys.length}
        </label>
      </div>
      <table>
        <tbody>
          {shown.map((k) => (
            <tr key={k} className={tags[k] !== base[k] ? "lw-changed" : ""}>
              <th title={k}>{k}</th>
              <td>
                <input
                  key={`${k}=${tags[k]}`}
                  defaultValue={tags[k]}
                  spellCheck={false}
                  onBlur={(e) => commit(k, e.currentTarget.value.trim())}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                    if (e.key === "Escape") {
                      e.currentTarget.value = tags[k];
                      e.currentTarget.blur();
                    }
                  }}
                />
              </td>
              <td>
                <button className="lw-x" title={`remove ${k}`} onClick={() => edit(`Remove ${k}`, () => ({ [k]: null }))}>
                  ×
                </button>
              </td>
            </tr>
          ))}
          {removed.map((k) => (
            <tr key={`-${k}`} className="lw-removed">
              <th>{k}</th>
              <td>
                <s>{base[k]}</s>
              </td>
              <td>
                <button className="lw-x" title={`restore ${k}`} onClick={() => edit(`Restore ${k}`, () => ({ [k]: base[k] }))}>
                  ↺
                </button>
              </td>
            </tr>
          ))}
          <tr>
            <th>
              <input placeholder="key" value={newKey} onChange={(e) => setNewKey(e.target.value)} spellCheck={false} />
            </th>
            <td>
              <input
                placeholder="value"
                value={newVal}
                spellCheck={false}
                onChange={(e) => setNewVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newKey.trim() && newVal.trim()) {
                    edit(`Set ${newKey.trim()}`, () => ({ [newKey.trim()]: newVal.trim() }));
                    setNewKey("");
                    setNewVal("");
                  }
                }}
              />
            </td>
            <td />
          </tr>
        </tbody>
      </table>
    </div>
  );
}
