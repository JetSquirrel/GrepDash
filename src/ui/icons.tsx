import { Canvas, Path2D, token, type Tokens } from "nsh";

const rect = (x: number, y: number, w: number, h: number, r = 2) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${w - 2 * r}a${r} ${r} 0 0 1 -${r} -${r}v-${h - 2 * r}a${r} ${r} 0 0 1 ${r} -${r}z`;
const circle = (cx: number, cy: number, r: number) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 -${2 * r} 0`;

/** Stroke icons on a 24-point grid (lines 1.75 wide, round ends); `fill` ones are filled. */
const ICONS = {
  query: "M5 17l5-5-5-5 M12 18h7",
  metrics: "M4 4v16h16 M8 15l3.5-4 3 3L19 8",
  logs: "M8 6h12 M8 12h12 M8 18h8 M4 6h.01 M4 12h.01 M4 18h.01",
  traces: "M4 5h7 M7 10h10 M10 15h6 M6 20h5",
  database: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  ingest: "M12 3v11 M7.5 9.5L12 14l4.5-4.5 M4 16v2.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V16",
  pipeline: `${circle(6, 6, 2.5)} ${circle(18, 18, 2.5)} M8.5 6H14a3 3 0 0 1 3 3v6.5 M6 8.5V15a3 3 0 0 0 3 3h6.5`,
  flow: "M13 3L5 13.5h6.5L10.5 21 19 10.5h-6.5L13 3z",
  settings: `M4 7h9 M17 7h3 M4 17h3 M11 17h9 ${circle(15, 7, 2)} ${circle(9, 17, 2)}`,
  play: "M7 4.5v15l12.5-7.5L7 4.5z",
  stop: rect(6, 6, 12, 12, 1.5),
  plus: "M12 5v14 M5 12h14",
  x: "M6 6l12 12 M18 6L6 18",
  search: `${circle(11, 11, 7)} M20 20l-4-4`,
  refresh: "M20 12a8 8 0 1 1-2.35-5.65L20 8.5 M20 3.5v5h-5",
  copy: `${rect(9, 9, 12, 12, 2)} M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5`,
  download: "M12 4v11 M7.5 10.5L12 15l4.5-4.5 M5 20h14",
  chevronRight: "M9 6l6 6-6 6",
  chevronDown: "M6 9l6 6 6-6",
  chevronLeft: "M15 6l-6 6 6 6",
  sun: `${circle(12, 12, 4)} M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4`,
  moon: "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z",
  monitor: `${rect(3, 4, 18, 12, 2)} M8 20h8 M12 16v4`,
  table: `${rect(3, 4, 18, 16, 2)} M3 10h18 M9 10v10`,
  column: "M6 5h12 M12 5v14",
  key: `${circle(8, 15, 4)} M10.8 12.2L20 3 M16.5 6.5l3 3`,
  clock: `${circle(12, 12, 9)} M12 7v5l3 2`,
  history: "M3.5 12a8.5 8.5 0 1 0 2.5-6 M3 3.5V8h4.5 M12 7.5V12l3 2",
  trash: "M4 7h16 M10 11v6 M14 11v6 M6 7l1 13h10l1-13 M9 7V4h6v3",
  edit: "M4 20h4L19 9l-4-4L4 16v4z M13.5 6.5l4 4",
  check: "M5 12.5l4.5 4.5L19 7",
  alert: `${circle(12, 12, 9)} M12 7.5v5.5 M12 16.5v.01`,
  info: `${circle(12, 12, 9)} M12 11v5.5 M12 7.5v.01`,
  server: `${rect(3, 4, 18, 7, 2)} ${rect(3, 13, 18, 7, 2)} M7 7.5h.01 M7 16.5h.01`,
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1 M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  plan: "M4 5h7 M8 12h7 M12 19h8 M6 5v7h2 M10 12v7h2",
  panel: `${rect(3, 4, 18, 16, 2)} M9 4v16`,
  filter: "M4 5h16l-6 8v6l-4-2v-4L4 5z",
  external: "M14 4h6v6 M20 4l-9 9 M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
  format: "M4 7h16 M4 12h10 M4 17h13",
  save: "M5 3h11l4 4v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M8 3v5h7 M8 21v-7h8v7",
  pause: "M8 5v14 M16 5v14",
  live: `${circle(12, 12, 2)} M7.8 7.8a6 6 0 0 0 0 8.4 M16.2 7.8a6 6 0 0 1 0 8.4 M5 5a10 10 0 0 0 0 14 M19 5a10 10 0 0 1 0 14`,
  map: `${circle(6, 6, 2.5)} ${circle(18, 6, 2.5)} ${circle(12, 18, 2.5)} M8.5 6h7 M7.2 8.2l3.6 7.6 M16.8 8.2l-3.6 7.6`,
  chart: "M4 20V10 M10 20V4 M16 20v-7 M22 20H2",
  code: "M8 7l-5 5 5 5 M16 7l5 5-5 5",
  bolt: "M13 3L5 13.5h6.5L10.5 21 19 10.5h-6.5L13 3z",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
  sort: "M7 4v16 M3.5 16.5L7 20l3.5-3.5 M17 20V4 M13.5 7.5L17 4l3.5 3.5",
  dot: circle(12, 12, 3.5),
} as const;

export type IconName = keyof typeof ICONS;

const FILLED = new Set<IconName>(["play", "stop", "dot"]);
const DOTS = new Set<IconName>(["more"]);
const cache = new Map<IconName, Path2D>();
const path = (name: IconName) => {
  let p = cache.get(name);
  if (!p) cache.set(name, (p = new Path2D(ICONS[name])));
  return p;
};

type ColorToken = { [K in keyof Tokens]: Tokens[K] extends string ? K : never }[keyof Tokens];

/** An icon, in a theme color (a token name) or any CSS color. */
export function Icon(props: { name: IconName; size?: number; color?: ColorToken | (string & {}); strokeWidth?: number; testID?: string }) {
  const size = () => props.size ?? 16;
  return (
    <Canvas
      testID={props.testID}
      accessible={false}
      style={{ width: size(), height: size(), flexShrink: 0 }}
      draw={(cx, s) => {
        const c = props.color ?? "muted-foreground";
        const color = c.startsWith("#") || c.startsWith("rgb") ? c : token(c as ColorToken);
        const k = s.width / 24;
        cx.scale(k, k);
        cx.lineCap = "round";
        cx.lineJoin = "round";
        cx.lineWidth = DOTS.has(props.name) ? 3.2 : (props.strokeWidth ?? 1.75);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        if (FILLED.has(props.name)) cx.fill(path(props.name));
        else cx.stroke(path(props.name));
      }}
    />
  );
}

/** GrepDash's mark: a rounded tile in the primary color with three rising bars. */
export function Logo(props: { size?: number }) {
  const size = () => props.size ?? 28;
  return (
    <Canvas
      accessible={false}
      style={{ width: size(), height: size(), flexShrink: 0 }}
      draw={(cx, s) => {
        const k = s.width / 24;
        cx.scale(k, k);
        cx.fillStyle = token("primary");
        cx.fill(new Path2D(rect(0, 0, 24, 24, 6)));
        cx.fillStyle = token("primary-foreground");
        cx.fill(new Path2D(`${rect(5, 13, 3.5, 6, 1.2)} ${rect(10.25, 9, 3.5, 10, 1.2)} ${rect(15.5, 5, 3.5, 14, 1.2)}`));
      }}
    />
  );
}
