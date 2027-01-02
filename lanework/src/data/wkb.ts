// WKB -> the lines of an OSM way, without DuckDB's spatial extension. LineString (and a Polygon's outer ring, for
// closed ways a converter turned into an area), both byte orders, ISO and EWKB, Z / M dropped. Pure.
import type { LonLat } from "../core/types";

/** A Point's lon/lat (both byte orders, ISO and EWKB, Z / M dropped). */
export function wkbPoint(bytes: Uint8Array): LonLat | null {
  if (bytes.byteLength < 21 || (bytes[0] !== 0 && bytes[0] !== 1)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = bytes[0] === 1;
  let type = view.getUint32(1, little);
  let pos = 5;
  if (type & 0x20000000) pos += 4;
  type = (type & 0x0fffffff) % 1000;
  if (type !== 1 || pos + 16 > bytes.byteLength) return null;
  return [view.getFloat64(pos, little), view.getFloat64(pos + 8, little)];
}

export function wkbLine(bytes: Uint8Array): LonLat[] | null {
  if (bytes.byteLength < 9 || (bytes[0] !== 0 && bytes[0] !== 1)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const little = bytes[0] === 1;
  let pos = 1;
  let type = view.getUint32(pos, little);
  pos += 4;
  let dims = 2;
  if (type & 0x80000000) dims++;
  if (type & 0x40000000) dims++;
  if (type & 0x20000000) pos += 4;
  type &= 0x0fffffff;
  const iso = Math.floor(type / 1000);
  if (iso === 1 || iso === 2) dims = 3;
  if (iso === 3) dims = 4;
  type %= 1000;
  const readPoints = (): LonLat[] | null => {
    const n = view.getUint32(pos, little);
    pos += 4;
    if (pos + n * dims * 8 > bytes.byteLength) return null;
    const out: LonLat[] = new Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = [view.getFloat64(pos, little), view.getFloat64(pos + 8, little)];
      pos += dims * 8;
    }
    return out;
  };
  try {
    if (type === 2) return readPoints();
    if (type === 3) {
      const rings = view.getUint32(pos, little);
      pos += 4;
      return rings > 0 ? readPoints() : null;
    }
  } catch {
    return null;
  }
  return null;
}
