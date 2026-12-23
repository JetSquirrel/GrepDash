// The search box's query language, compiled to a SQL condition:
//
//   timeout "gateway error"        words and phrases the message contains (any case; * is a wildcard)
//   level:error  host:web-*        a column equal to a value, or like a pattern
//   latency_ms:>500                a comparison: > >= < <=
//   trace_id:*                     the column has a value
//   log_attributes.http.method:GET a path inside a JSON column
//   -level:debug  NOT cache        not
//   a b   a AND b   a OR b   (…)   and, or, grouping
//
// A word with a colon whose left side is no column (10:30:01, http://…) is read as text.

import { escapeLiteral, isNumericType, quoteIdent } from "./greptime";

export interface QueryColumn {
  name: string;
  /** As DESC TABLE names it: String, Float64, Json, … */
  type: string;
}

export interface SearchContext {
  columns: QueryColumn[];
  /** The column bare words are looked for in. */
  message: string;
}

interface Part {
  text: string;
  quoted: boolean;
}

interface Token {
  kind: "(" | ")" | "word";
  /** A `-` directly before it. */
  neg: boolean;
  parts: Part[];
  start: number;
  end: number;
  depth: number;
}

const FIELD = /^[A-Za-z_][\w.@-]*$/;
/** Whether a column can be named in a search as it is. */
export const searchableField = (name: string) => FIELD.test(name);

function lex(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    const start = i;
    let neg = false;
    if (ch === "-" && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      neg = true;
      i++;
    }
    if (text[i] === "(") {
      out.push({ kind: "(", neg, parts: [], start, end: ++i, depth: depth++ });
      continue;
    }
    if (text[i] === ")") {
      depth = Math.max(0, depth - 1);
      out.push({ kind: ")", neg: false, parts: [], start, end: ++i, depth });
      continue;
    }
    const parts: Part[] = [];
    let plain = "";
    while (i < text.length && !/[\s()]/.test(text[i])) {
      if (text[i] === '"') {
        if (plain) parts.push({ text: plain, quoted: false });
        plain = "";
        let s = "";
        i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === "\\" && i + 1 < text.length) i++;
          s += text[i++];
        }
        i++;
        parts.push({ text: s, quoted: true });
      } else {
        plain += text[i++];
      }
    }
    if (plain) parts.push({ text: plain, quoted: false });
    out.push({ kind: "word", neg, parts, start, end: Math.min(i, text.length), depth });
  }
  return out;
}

const keyword = (t: Token | undefined, k: string) => !!t && t.kind === "word" && !t.neg && t.parts.length === 1 && !t.parts[0].quoted && t.parts[0].text === k;

/** A word of the form `field:value`, before the field is checked against the table. */
function fieldOf(t: Token): { field: string; value: Part[] } | null {
  const first = t.parts[0];
  if (!first || first.quoted) return null;
  const at = first.text.indexOf(":");
  if (at <= 0) return null;
  const field = first.text.slice(0, at);
  if (!FIELD.test(field)) return null;
  const rest = first.text.slice(at + 1);
  const value = [...(rest ? [{ text: rest, quoted: false }] : []), ...t.parts.slice(1)];
  return value.length ? { field, value } : null;
}

const likeEscape = (s: string) => escapeLiteral(s).replace(/[\\%_]/g, "\\$&");
/** A LIKE pattern from the parts of a word: `*` outside quotes matches anything. */
const likePattern = (parts: Part[]) => parts.map((p) => (p.quoted ? likeEscape(p.text) : p.text.split("*").map(likeEscape).join("%"))).join("");
const wild = (parts: Part[]) => parts.some((p) => !p.quoted && p.text.includes("*"));
const joined = (parts: Part[]) => parts.map((p) => p.text).join("");

interface Target {
  /** The SQL that reads the value. */
  sql: string;
  numeric: boolean;
  boolean: boolean;
  /** Read out of a JSON column: `float` reads it as a number. */
  json?: { column: string; path: string };
}

/**
 * Reads a key of a JSON column. OpenTelemetry attributes are one flat object whose keys have dots in them
 * ({"http.method": "GET"}), read as ["http.method"]; other JSON nests ({"http": {"method": …}}), read as
 * http.method. A name can be either, so both are tried; a key GreptimeDB's paths cannot spell is only the first.
 */
export function jsonRead(fn: "json_get_string" | "json_get_float", column: string, path: string): string {
  const col = quoteIdent(column);
  const flat = `${fn}(${col}, '${escapeLiteral(`["${path.replace(/[\\"]/g, "\\$&")}"]`)}')`;
  if (!/^\w+(\.\w+)+$/.test(path)) return flat;
  return `coalesce(${flat}, ${fn}(${col}, '${escapeLiteral(path)}'))`;
}

function resolve(field: string, cx: SearchContext): Target | null {
  const col = cx.columns.find((c) => c.name === field) ?? cx.columns.find((c) => c.name.toLowerCase() === field.toLowerCase());
  if (col) return { sql: quoteIdent(col.name), numeric: isNumericType(col.type), boolean: /^bool/i.test(col.type) };
  // The longest JSON column the name starts with, the rest being a path inside it.
  const json = cx.columns
    .filter((c) => /^json/i.test(c.type) && field.startsWith(`${c.name}.`))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (!json) return null;
  const path = field.slice(json.name.length + 1);
  return { sql: jsonRead("json_get_string", json.name, path), numeric: false, boolean: false, json: { column: json.name, path } };
}

function literal(t: Target, field: string, value: string): string {
  if (t.numeric) {
    if (value.trim() === "" || !Number.isFinite(Number(value))) throw new Error(`${field} is a number, and "${value}" is not`);
    return String(Number(value));
  }
  if (t.boolean) {
    if (!/^(true|false)$/i.test(value)) throw new Error(`${field} is true or false, not "${value}"`);
    return value.toLowerCase();
  }
  return `'${escapeLiteral(value)}'`;
}

function fieldCondition(field: string, value: Part[], neg: boolean, cx: SearchContext, t: Target): string {
  const not = (cond: string) => (neg ? `NOT (${cond})` : cond);
  const only = value.length === 1 && !value[0].quoted ? value[0].text : null;
  if (only === "*") return `${t.sql} IS ${neg ? "" : "NOT "}NULL`;
  const cmp = only ? /^(>=|<=|>|<)(.+)$/.exec(only) : null;
  if (cmp) {
    const n = cmp[2];
    if (t.json && Number.isFinite(Number(n))) return not(`${jsonRead("json_get_float", t.json.column, t.json.path)} ${cmp[1]} ${Number(n)}`);
    return not(`${t.sql} ${cmp[1]} ${literal(t, field, n)}`);
  }
  if (wild(value)) {
    const text = t.numeric || t.boolean ? `CAST(${t.sql} AS STRING)` : t.sql;
    return not(`${text} LIKE '${likePattern(value)}'`);
  }
  const lit = literal(t, field, joined(value));
  // Lines without the column are not lines with that value: they stay when it is excluded.
  return neg ? `(${t.sql} <> ${lit} OR ${t.sql} IS NULL)` : `${t.sql} = ${lit}`;
}

/** The SQL condition a search stands for, or "" for an empty one. Throws an Error that says what is wrong with it. */
export function compileSearch(text: string, cx: SearchContext): string {
  const tokens = lex(text);
  let i = 0;

  const primary = (): string => {
    const t = tokens[i];
    if (!t) throw new Error("The search ends where a word should follow");
    if (keyword(t, "NOT")) {
      i++;
      return `NOT (${primary()})`;
    }
    if (t.kind === ")") throw new Error("A ) has no ( before it");
    if (t.kind === "(") {
      i++;
      if (tokens[i]?.kind === ")") throw new Error("Nothing between ( and )");
      const inner = or(false);
      if (tokens[i]?.kind !== ")") throw new Error("A ( is never closed");
      i++;
      return t.neg ? `NOT (${inner})` : `(${inner})`;
    }
    if (keyword(t, "AND") || keyword(t, "OR")) throw new Error(`${t.parts[0].text} needs a word on both sides`);
    i++;
    const f = fieldOf(t);
    const target = f ? resolve(f.field, cx) : null;
    if (f && target) return fieldCondition(f.field, f.value, t.neg, cx, target);
    const cond = `${quoteIdent(cx.message)} ILIKE '%${likePattern(t.parts)}%'`;
    return t.neg ? `NOT (${cond})` : cond;
  };
  const and = (): string => {
    const terms = [primary()];
    while (i < tokens.length && tokens[i].kind !== ")" && !keyword(tokens[i], "OR")) {
      if (keyword(tokens[i], "AND")) i++;
      terms.push(primary());
    }
    return terms.join(" AND ");
  };
  /** `wrap`: in parentheses when it has alternatives, as a group's own parentheses are not there to do it. */
  const or = (wrap: boolean): string => {
    const terms = [and()];
    while (keyword(tokens[i], "OR")) {
      i++;
      terms.push(and());
    }
    return terms.length > 1 && wrap ? `(${terms.join(" OR ")})` : terms.join(" OR ");
  };

  if (!tokens.length) return "";
  const cond = or(true);
  if (i < tokens.length) throw new Error("A ) has no ( before it");
  return cond;
}

// ---------------------------------------------------------------- filters, as words of the search

const quoted = (value: string) => `"${value.replace(/[\\"]/g, "\\$&")}"`;

/** The word that keeps (or, negated, leaves out) the lines whose column has a value; null is "no value". */
export function filterWord(field: string, value: string | null, negate: boolean): string {
  if (value === null) return `${negate ? "" : "-"}${field}:*`;
  return `${negate ? "-" : ""}${field}:${quoted(value)}`;
}

/** What a top-level word of the search says about a column's value. */
function filterOf(t: Token): { field: string; value: string | null; negate: boolean } | null {
  if (t.kind !== "word" || t.depth !== 0) return null;
  const f = fieldOf(t);
  if (!f) return null;
  if (f.value.length === 1 && !f.value[0].quoted && f.value[0].text === "*") return { field: f.field, value: null, negate: !t.neg };
  if (wild(f.value) || (f.value.length === 1 && !f.value[0].quoted && /^[<>]/.test(f.value[0].text))) return null;
  return { field: f.field, value: joined(f.value), negate: t.neg };
}

/** Whether the search keeps ("in") or leaves out ("out") a column's value by a word of its own. */
export function filterState(query: string, field: string, value: string | null): "in" | "out" | null {
  const tokens = lex(query);
  if (tokens.some((t) => keyword(t, "OR") && t.depth === 0)) return null;
  for (const t of tokens) {
    const f = filterOf(t);
    if (f && f.field === field && f.value === value) return f.negate ? "out" : "in";
  }
  return null;
}

/** The search with a filter on a column's value added, or taken out when it is already there. */
export function toggleFilter(query: string, field: string, value: string | null, negate: boolean): string {
  const tokens = lex(query);
  // With an OR at the top, a word added at the end would only join its last alternative.
  const grouped = tokens.some((t) => keyword(t, "OR") && t.depth === 0);
  let had = false;
  let rest = query;
  if (!grouped) {
    for (const t of tokens.slice().reverse()) {
      const f = filterOf(t);
      if (!f || f.field !== field || f.value !== value) continue;
      if (f.negate === negate) had = true;
      rest = rest.slice(0, t.start) + rest.slice(t.end);
    }
  }
  rest = rest.replace(/\s+/g, " ").trim();
  if (had) return rest;
  const word = filterWord(field, value, negate);
  if (!rest) return word;
  return grouped ? `(${rest}) ${word}` : `${rest} ${word}`;
}
