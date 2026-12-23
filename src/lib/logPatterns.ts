// Log lines grouped by their shape: the parts that vary (numbers, ids, addresses) become <*>, and lines
// with the same remaining text are one pattern.

export const VARIABLE = "<*>";

const MASKS: RegExp[] = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g,
  /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g,
  /\b0x[0-9a-f]+\b/gi,
  // Hex ids: eight or more hex digits with a digit among them, so words like "deadbeef" stay.
  /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi,
  /\d+(?:\.\d+)?/g,
];

/** The shape of a line. Long lines are read up to 300 characters. */
export function templateOf(message: string): string {
  let s = message.length > 300 ? message.slice(0, 300) : message;
  for (const re of MASKS) s = s.replace(re, VARIABLE);
  return s.replace(/\s+/g, " ").trim();
}

export interface LogPattern {
  template: string;
  count: number;
  /** Lines per level, e.g. { error: 3 }. */
  levels: Record<string, number>;
  sample: string;
  first: number;
  last: number;
}

/** The patterns of some lines, the most frequent first. */
export function logPatterns(entries: readonly { message: string; level: string; time: number }[], max = 100): LogPattern[] {
  const byTemplate = new Map<string, LogPattern>();
  for (const e of entries) {
    const template = templateOf(e.message);
    let p = byTemplate.get(template);
    if (!p) byTemplate.set(template, (p = { template, count: 0, levels: {}, sample: e.message, first: e.time, last: e.time }));
    p.count++;
    p.levels[e.level] = (p.levels[e.level] ?? 0) + 1;
    if (e.time < p.first) p.first = e.time;
    if (e.time > p.last) p.last = e.time;
  }
  return [...byTemplate.values()].sort((a, b) => b.count - a.count || a.template.localeCompare(b.template)).slice(0, max);
}

/** The level most of a pattern's lines have. */
export const mainLevel = (p: LogPattern) => Object.entries(p.levels).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "info";

/** A search for a pattern's lines: its fixed pieces as phrases. Empty when nothing of it is fixed. */
export function patternSearch(template: string): string {
  return template
    .split(VARIABLE)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length >= 3)
    .map((piece) => `"${piece.replace(/[\\"]/g, "\\$&")}"`)
    .join(" ");
}
