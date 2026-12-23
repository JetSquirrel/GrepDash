// Layout edits made on the drawn dashboard (drag a panel, resize it, remove it), written back into the
// dashboard's HCL as text edits: the moved block keeps its comments, attribute alignment and heredocs,
// and the rest of the file is left as it was. Lines here count from 1, as the parser's do.

import { parseDashboard, type Dashboard, type Panel, type Row } from "./dashboard";

/** Where a dragged panel goes: before another panel, or at the end of a row (by its title; "" for the panels outside rows). */
export type Drop = { before: string } | { endOf: string };

export const GRID = 24;
export const MIN_WIDTH = 2;
export const MIN_HEIGHT = 2;
export const MAX_HEIGHT = 40;

const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];
const isComment = (line: string) => /^\s*(#|\/\/)/.test(line);
const isBlank = (line: string) => !line.trim();

function find(d: Dashboard, id: string): { panel: Panel; row: Row } | null {
  for (const row of d.rows) for (const panel of row.panels) if (panel.id === id) return { panel, row };
  return null;
}

/** A panel's lines as 0-based [from, to], with the comment lines right above it. */
function span(lines: string[], p: Panel): [number, number] {
  let from = p.line - 1;
  while (from > 0 && isComment(lines[from - 1])) from--;
  return [from, p.endLine - 1];
}

/** Whether each line of the block (from its first line) lies inside a heredoc's text or ends one: those keep their indentation. */
function heredocLines(block: string[]): boolean[] {
  const out: boolean[] = [];
  let tag: string | null = null;
  for (const l of block) {
    if (tag) {
      out.push(true);
      if (l.trim() === tag) tag = null;
      continue;
    }
    out.push(false);
    const m = /<<-?([A-Za-z_]\w*)\s*$/.exec(l);
    if (m) tag = m[1];
  }
  return out;
}

/** The block's lines re-indented from `from` to `to`, heredoc text untouched. */
function reindent(block: string[], from: string, to: string): string[] {
  const keep = heredocLines(block);
  return block.map((l, i) => (keep[i] || isBlank(l) ? l : l.startsWith(from) ? to + l.slice(from.length) : to + l.trimStart()));
}

/**
 * Lines with [from, to] taken out, and one blank line next to the gap with them when the gap would
 * otherwise leave two, or a blank line before a closing }.
 */
function cut(lines: string[], from: number, to: number): string[] {
  const out = [...lines.slice(0, from), ...lines.slice(to + 1)];
  const before = out[from - 1];
  const after = out[from];
  if (before !== undefined && isBlank(before) && (after === undefined || isBlank(after) || /^\s*}/.test(after))) out.splice(from - 1, 1);
  else if (after !== undefined && isBlank(after) && (before === undefined || /{\s*$/.test(before))) out.splice(from, 1);
  return out;
}

/** Block lines go in at `at` (0-based) with a blank line between them and the blocks around. */
function insert(lines: string[], at: number, block: string[]): string[] {
  const before = lines[at - 1];
  const after = lines[at];
  const lead = before !== undefined && !isBlank(before) && !/{\s*$/.test(before) ? [""] : [];
  const trail = after !== undefined && !isBlank(after) && !/^\s*}/.test(after) ? [""] : [];
  return [...lines.slice(0, at), ...lead, ...block, ...trail, ...lines.slice(at)];
}

const reads = (src: string) => {
  const r = parseDashboard(src);
  return r.dashboard && !r.errors.length ? r.dashboard : null;
};

/** The HCL with panel `id` moved; null when the dashboard does not read, the place is unknown, or nothing would change. */
export function movePanel(src: string, id: string, to: Drop): string | null {
  const d = reads(src);
  const at = d && find(d, id);
  if (!d || !at) return null;
  if ("before" in to && to.before === id) return null;
  if (!("before" in to ? find(d, to.before) : d.rows.some((r) => r.title === to.endOf))) return null;
  const lines = src.split("\n");
  const [from, end] = span(lines, at.panel);
  // A block that shares a line with something else cannot be moved by lines.
  if (lines[at.panel.line - 1].trimStart().split(/\s+/)[0] !== "panel" || lines[end].trim() !== "}") return null;
  const block = lines.slice(from, end + 1);
  const oldIndent = indentOf(lines[at.panel.line - 1]);

  const rest = cut(lines, from, end);
  const after = reads(rest.join("\n"));
  if (!after) return null;
  let index: number;
  let indent: string;
  if ("before" in to) {
    const target = find(after, to.before)!.panel;
    index = span(rest, target)[0];
    indent = indentOf(rest[target.line - 1]);
  } else {
    const row = after.rows.find((r) => r.title === to.endOf);
    const last = row?.panels[row.panels.length - 1];
    if (last) {
      index = last.endLine;
      indent = indentOf(rest[last.line - 1]);
    } else if (row?.line && row.endLine) {
      index = row.endLine - 1;
      indent = indentOf(rest[row.line - 1]) + (oldIndent.includes("\t") ? "\t" : "  ");
    } else return null;
  }
  const next = insert(rest, index, reindent(block, oldIndent, indent)).join("\n");
  return next === src ? null : next;
}

/** The HCL with panel `id` removed. */
export function removePanel(src: string, id: string): string | null {
  const d = reads(src);
  const at = d && find(d, id);
  if (!d || !at) return null;
  const lines = src.split("\n");
  const [from, end] = span(lines, at.panel);
  if (lines[end].trim() !== "}") return null;
  return cut(lines, from, end).join("\n");
}

/** The HCL with panel `id` sized to `width` of 24 columns by `height` rows; an attribute the block lacks is added. */
export function resizePanel(src: string, id: string, width: number, height: number): string | null {
  const d = reads(src);
  const at = d && find(d, id);
  if (!d || !at) return null;
  const w = Math.min(GRID, Math.max(MIN_WIDTH, Math.round(width)));
  const h = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(height)));
  if (w === at.panel.width && h === at.panel.height) return null;
  const lines = src.split("\n");
  const first = at.panel.line - 1;
  const last = at.panel.endLine - 1;
  if (first === last) return null;
  const inner = indentOf(lines.slice(first + 1, last).find((l) => !isBlank(l)) ?? `${indentOf(lines[first])}  x`);
  let added = 0;
  for (const [key, value] of [["width", w], ["height", h]] as const) {
    const end = last + added;
    let done = false;
    for (let i = first + 1; i < end; i++) {
      // Only the panel's own attributes: its nested blocks (query, builder) are indented further.
      if (indentOf(lines[i]) !== inner) continue;
      const m = new RegExp(`^(\\s*${key}\\s*=\\s*)\\d+(.*)$`).exec(lines[i]);
      if (m) {
        lines[i] = `${m[1]}${value}${m[2]}`;
        done = true;
        break;
      }
    }
    if (!done) {
      // After `title` and `type` (or the opening line), where the templates keep the size.
      let i = first + 1;
      for (let j = first + 1; j < end; j++) if (indentOf(lines[j]) === inner && /^\s*(title|type|height|width)\s*=/.test(lines[j])) i = j + 1;
      lines.splice(i, 0, `${inner}${key} = ${value}`);
      added++;
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- where a drag lands

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelRect extends Rect {
  id: string;
  /** Its row's title. */
  row: string;
}

export interface RowRect extends Rect {
  title: string;
}

const inside = (r: Rect, x: number, y: number) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
const distance = (r: Rect, x: number, y: number) => Math.hypot(Math.max(r.x - x, 0, x - (r.x + r.width)), Math.max(r.y - y, 0, y - (r.y + r.height)));

/**
 * Where a panel dropped at (x, y) goes. Where it was: nowhere (null). On a row's header: the end of that
 * row. On (or nearest to) another panel: before it when on its left half, else after it; one as wide as
 * the dashboard has nothing beside it, so there its upper and lower halves decide. `panels` come in the
 * dashboard's order.
 */
export function dropAt(panels: PanelRect[], rows: RowRect[], dragged: string, x: number, y: number): Drop | null {
  const header = rows.find((r) => inside(r, x, y));
  if (header) return { endOf: header.title };
  const own = panels.find((p) => p.id === dragged);
  if (own && inside(own, x, y)) return null;
  const others = panels.filter((p) => p.id !== dragged);
  if (!others.length) return null;
  const hit = others.find((p) => inside(p, x, y)) ?? others.reduce((a, b) => (distance(b, x, y) < distance(a, x, y) ? b : a));
  const full = Math.max(...panels.map((p) => p.x + p.width)) - Math.min(...panels.map((p) => p.x));
  if (hit.width >= full - 1 ? y < hit.y + hit.height / 2 : x < hit.x + hit.width / 2) return { before: hit.id };
  const i = panels.findIndex((p) => p.id === hit.id);
  const next = panels.slice(i + 1).find((p) => p.id !== dragged);
  return next && next.row === hit.row ? { before: next.id } : { endOf: hit.row };
}

/** The move one place earlier (-1) or later (+1) in the dashboard's reading order, crossing rows; null at either end. */
export function stepDrop(d: Dashboard, id: string, dir: -1 | 1): Drop | null {
  const order = d.rows.flatMap((r) => r.panels.map((p) => ({ id: p.id, row: r.title })));
  const i = order.findIndex((p) => p.id === id);
  if (i < 0) return null;
  if (dir < 0) return i > 0 ? { before: order[i - 1].id } : null;
  const next = order[i + 1];
  if (!next) return null;
  const after = order[i + 2];
  return after && after.row === next.row ? { before: after.id } : { endOf: next.row };
}

// ---------------------------------------------------------------- where the panels stand

/** What one row of a panel's `height` stands, in points. */
export const UNIT = 30;
/** The space around panels, part of what each one takes. */
export const GAP = 10;
const HEADER = 34;

/** Where a panel stands: from column `col` over `span` of the 24, `y` points down. */
export interface Place {
  row: string;
  col: number;
  span: number;
  y: number;
  height: number;
}

export interface Placement {
  panels: Map<string, Place>;
  /** The titled rows' headers. */
  headers: Map<string, { y: number; height: number }>;
  height: number;
}

/** Where each panel stands: side by side in their row's order, on a new line when one does not fit. */
export function place(rows: Row[], collapsed: (row: string) => boolean = () => false, spanOf: (p: Panel) => number = (p) => p.width): Placement {
  const panels: Placement["panels"] = new Map();
  const headers: Placement["headers"] = new Map();
  let y = 0;
  for (const row of rows) {
    if (row.title) {
      headers.set(row.title, { y, height: HEADER });
      y += HEADER;
      if (collapsed(row.title)) continue;
    }
    let col = 0;
    let line = 0;
    for (const p of row.panels) {
      const span = Math.min(GRID, Math.max(1, spanOf(p)));
      if (col + span > GRID) {
        y += line;
        col = line = 0;
      }
      const height = p.height * UNIT + GAP;
      panels.set(p.id, { row: row.title, col, span, y, height });
      col += span;
      line = Math.max(line, height);
    }
    y += line;
  }
  return { panels, headers, height: y };
}

/** The placement in points, for `dropAt`: `width` is the dashboard's. */
export function rectsOf(at: Placement, width: number): { panels: PanelRect[]; rows: RowRect[] } {
  return {
    panels: [...at.panels].map(([id, p]) => ({ id, row: p.row, x: (p.col / GRID) * width, y: p.y, width: (p.span / GRID) * width, height: p.height })),
    rows: [...at.headers].map(([title, h]) => ({ title, x: 0, width, ...h })),
  };
}

/** The rows with panel `id` where `movePanel` would write it. */
export function movedRows(rows: Row[], id: string, to: Drop): Row[] {
  const panel = rows.flatMap((r) => r.panels).find((p) => p.id === id);
  if (!panel) return rows;
  return rows.map((r) => {
    const panels = r.panels.filter((p) => p.id !== id);
    const at = "before" in to ? panels.findIndex((p) => p.id === to.before) : r.title === to.endOf ? panels.length : -1;
    return { ...r, panels: at < 0 ? panels : [...panels.slice(0, at), panel, ...panels.slice(at)] };
  });
}

/** The size a panel gets when its right and bottom edges are dragged by (dx, dy): whole columns and rows, no wider than fits beside what is left of it. */
export function draggedSize(at: Place, width: number, dx: number, dy: number): { width: number; height: number } {
  const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
  return {
    width: clamp(Math.round(at.span + (dx / width) * GRID), MIN_WIDTH, Math.max(MIN_WIDTH, GRID - at.col)),
    height: clamp(Math.round((at.height - GAP + dy) / UNIT), MIN_HEIGHT, MAX_HEIGHT),
  };
}

export const resizedRows = (rows: Row[], id: string, size: { width: number; height: number }): Row[] =>
  rows.map((r) => (r.panels.some((p) => p.id === id) ? { ...r, panels: r.panels.map((p) => (p.id === id ? { ...p, ...size } : p)) } : r));
