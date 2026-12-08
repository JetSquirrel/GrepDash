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
 * Where a panel dropped at (x, y) goes. On a row's header: the end of that row. On (or nearest to)
 * another panel: before it when on its left half, else after it. `panels` come in the dashboard's order.
 */
export function dropAt(panels: PanelRect[], rows: RowRect[], dragged: string, x: number, y: number): Drop | null {
  const header = rows.find((r) => inside(r, x, y));
  if (header) return { endOf: header.title };
  const others = panels.filter((p) => p.id !== dragged);
  if (!others.length) return null;
  const hit = others.find((p) => inside(p, x, y)) ?? others.reduce((a, b) => (distance(b, x, y) < distance(a, x, y) ? b : a));
  if (x < hit.x + hit.width / 2) return { before: hit.id };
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
