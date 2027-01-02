// Which side traffic keeps to, from a point (rough boxes: clear cut for cities). Pure.
import type { DriveSide } from "./types";

const LEFT: [number, number, number, number][] = [
  [-11, 49.8, 2, 61], // Britain and Ireland
  [112, -44, 154, -10], // Australia
  [166, -48, 179, -34], // New Zealand
  [129, 30, 146, 46], // Japan
  [68, 6, 89, 30], // India
  [16, -35, 33, -22], // South Africa
  [103.5, 1.1, 104.1, 1.5], // Singapore
  [113.8, 22.1, 114.5, 22.6], // Hong Kong
];

export function driveSideAt(lon: number, lat: number): DriveSide {
  return LEFT.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n) ? -1 : 1;
}
