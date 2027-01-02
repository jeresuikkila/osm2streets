// The editor's icons: 20 px strokes drawn here (no icon package), currentColor, 1.75 px lines.
import type { ReactNode } from "react";

const PATHS: Record<string, ReactNode> = {
  select: <path d="M5 3.5l11 6.2-4.6 1.4 2.9 5.4-2 1-2.9-5.4L6 15.5z" />,
  height: (
    <>
      <path d="M10 3v14" />
      <path d="M6.5 6.5L10 3l3.5 3.5M6.5 13.5L10 17l3.5-3.5" />
    </>
  ),
  history: (
    <>
      <path d="M3.5 10a6.5 6.5 0 1 0 2-4.7" />
      <path d="M3.5 3.8v3.4h3.4M10 6.5V10l2.5 1.6" />
    </>
  ),
  layers: (
    <>
      <path d="M10 3l7 3.8-7 3.8-7-3.8z" />
      <path d="M3 10.3l7 3.8 7-3.8M3 13.6l7 3.8 7-3.8" />
    </>
  ),
  palette: (
    <>
      <path d="M10 3a7 7 0 1 0 0 14c1 0 1.5-.7 1.2-1.6-.4-1.2.4-2.4 1.7-2.4H15a2 2 0 0 0 2-2A7 7 0 0 0 10 3z" />
      <circle cx="6.6" cy="9" r=".9" fill="currentColor" />
      <circle cx="9.5" cy="6.3" r=".9" fill="currentColor" />
      <circle cx="13" cy="7.6" r=".9" fill="currentColor" />
    </>
  ),
  download: (
    <>
      <path d="M10 3.5v9M6.5 9L10 12.5 13.5 9" />
      <path d="M4 14v2.5h12V14" />
    </>
  ),
  help: (
    <>
      <circle cx="10" cy="10" r="7" />
      <path d="M8 8a2 2 0 1 1 2.8 1.8c-.5.3-.8.7-.8 1.2v.5" />
      <circle cx="10" cy="14" r=".8" fill="currentColor" />
    </>
  ),
  undo: <path d="M7.5 5L4 8.5 7.5 12M4.5 8.5H12a4 4 0 0 1 0 8H9" />,
  redo: <path d="M12.5 5L16 8.5 12.5 12M15.5 8.5H8a4 4 0 0 0 0 8h3" />,
  alert: (
    <>
      <path d="M10 3.5l7 12.5H3z" />
      <path d="M10 8.5v3.2" />
      <circle cx="10" cy="13.8" r=".8" fill="currentColor" />
    </>
  ),
  sparkle: <path d="M10 3l1.6 4.4L16 9l-4.4 1.6L10 15l-1.6-4.4L4 9l4.4-1.6zM15.5 13.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" />,
  share: (
    <>
      <path d="M10 3v9.5M6.5 6.5L10 3l3.5 3.5" />
      <path d="M5.5 9.5H4.5v7h11v-7h-1" />
    </>
  ),
  send: <path d="M3.5 10L16.5 4l-4.5 12.5-2.4-5.1z M9.6 11.4L16.5 4" />,
  folder: <path d="M3 5.5h5l1.5 1.8H17v8.7H3z" />,
  grid: (
    <>
      <rect x="3.5" y="3.5" width="5" height="5" rx="1" />
      <rect x="11.5" y="3.5" width="5" height="5" rx="1" />
      <rect x="3.5" y="11.5" width="5" height="5" rx="1" />
      <rect x="11.5" y="11.5" width="5" height="5" rx="1" />
    </>
  ),
  search: (
    <>
      <circle cx="8.8" cy="8.8" r="5" />
      <path d="M12.6 12.6L16.5 16.5" />
    </>
  ),
  check: <path d="M4.5 10.5l3.5 3.5 7.5-8" />,
  cloud: <path d="M6 15.5a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 14.3 7a3.3 3.3 0 0 1 .2 6.6V15.5z" />,
  plus: <path d="M10 4v12M4 10h12" />,
  close: <path d="M5 5l10 10M15 5L5 15" />,
  dots: (
    <>
      <circle cx="5" cy="10" r="1.1" fill="currentColor" />
      <circle cx="10" cy="10" r="1.1" fill="currentColor" />
      <circle cx="15" cy="10" r="1.1" fill="currentColor" />
    </>
  ),
  road: <path d="M7 3L4.5 17M13 3l2.5 14M10 4v2.5M10 9v2.5M10 14v2.5" />,
  trash: <path d="M4.5 6h11M8 6V4h4v2M6 6l.8 10.5h6.4L14 6" />,
  copy: (
    <>
      <rect x="7" y="7" width="9" height="9" rx="1.5" />
      <path d="M13 7V4.5H4.5V13H7" />
    </>
  ),
  chevron: <path d="M7 8l3 3 3-3" />,
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="lw-ico" width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden focusable="false">
      {PATHS[name]}
    </svg>
  );
}
