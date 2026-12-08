// Safety checks for the MCP server: a read-only SQL gate, sensitive-column masking and validators for the
// pieces of SQL a tool assembles. Modelled on GreptimeTeam/greptimedb-mcp-server, adapted to GreptimeDB's
// HTTP SQL dialect.

export type Verdict = { ok: true } | { ok: false; reason: string };

/** Statements a read-only server runs. EXPLAIN and TQL are judged by what they wrap. */
const READ_STATEMENTS = new Set(["SELECT", "WITH", "SHOW", "DESC", "DESCRIBE", "EXPLAIN", "TQL", "VALUES"]);
/** Words that make a read statement write, anywhere outside quotes (SELECT … INTO, WITH … INSERT, FOR UPDATE). */
const FORBIDDEN_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "INTO"]);
/** GreptimeDB administration functions that change state when called from a SELECT. */
const ADMIN_FUNCTIONS = new Set([
  "flush_table",
  "flush_region",
  "flush_flow",
  "compact_table",
  "compact_region",
  "migrate_region",
  "add_region_follower",
  "remove_region_follower",
  "reconcile_table",
  "reconcile_database",
  "reconcile_catalog",
]);
const TQL_VERBS = new Set(["EVAL", "EVALUATE", "EXPLAIN", "ANALYZE"]);

type Token = { kind: "word"; text: string } | { kind: "punct"; text: string } | { kind: "quoted" } | { kind: "other" };

interface LexOptions {
  /** `\'` escapes a quote inside a string. */
  backslash: boolean;
  /** Block comments nest, as in standard SQL. */
  nested: boolean;
}

/**
 * Splits SQL into words, punctuation and quoted spans. Comments are dropped. Throws on input whose meaning
 * depends on the lexer (an unterminated string or comment, a MySQL executable comment).
 */
function lex(src: string, o: LexOptions): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "-" && next === "-") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      if (src[i + 2] === "!") throw new Error("MySQL executable comments are not allowed");
      let depth = 1;
      i += 2;
      while (depth > 0) {
        if (i >= src.length) throw new Error("Unterminated comment");
        if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          i += 2;
        } else if (o.nested && src[i] === "/" && src[i + 1] === "*") {
          depth++;
          i += 2;
        } else i++;
      }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      for (;;) {
        if (i >= src.length) throw new Error("Unterminated quoted text");
        if (o.backslash && ch !== "`" && src[i] === "\\") {
          i += 2;
        } else if (src[i] === ch) {
          if (src[i + 1] === ch) i += 2; // a doubled quote stays inside
          else {
            i++;
            break;
          }
        } else i++;
      }
      out.push({ kind: "quoted" });
    } else if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < src.length && /[\w$]/.test(src[i])) i++;
      out.push({ kind: "word", text: src.slice(start, i) });
    } else if (ch === ";" || ch === "(" || ch === ")" || ch === ",") {
      out.push({ kind: "punct", text: ch });
      i++;
    } else {
      out.push({ kind: "other" });
      i++;
    }
  }
  return out;
}

const word = (t: Token | undefined) => (t?.kind === "word" ? t.text.toUpperCase() : undefined);

function judgeStatement(ts: Token[], at = 0): Verdict {
  while (ts[at]?.kind === "punct" && (ts[at] as { text: string }).text === "(") at++;
  const first = word(ts[at]);
  if (!first) return { ok: false, reason: "Unrecognized statement" };
  if (!READ_STATEMENTS.has(first)) return { ok: false, reason: `Forbidden \`${first}\` operation` };
  if (first === "EXPLAIN") {
    let j = at + 1;
    for (;;) {
      const w = word(ts[j]);
      if (w === "ANALYZE" || w === "VERBOSE") j++;
      else if (w === "FORMAT") j += 2;
      else break;
    }
    return judgeStatement(ts, j);
  }
  if (first === "TQL") {
    const verb = word(ts[at + 1]);
    return verb && TQL_VERBS.has(verb) ? { ok: true } : { ok: false, reason: `Forbidden \`TQL ${verb ?? ""}\` operation` };
  }
  for (let j = at; j < ts.length; j++) {
    const w = word(ts[j]);
    if (!w) continue;
    if (FORBIDDEN_WORDS.has(w)) return { ok: false, reason: `Forbidden \`${w}\` operation` };
    const t = ts[j + 1];
    if (ADMIN_FUNCTIONS.has(w.toLowerCase()) && t?.kind === "punct" && t.text === "(") return { ok: false, reason: `Forbidden \`${w.toLowerCase()}\` administration function` };
  }
  return { ok: true };
}

/**
 * Whether SQL only reads. Every statement of a multi-statement text is judged. The text is lexed with
 * and without backslash escapes and nested comments, and must pass every way: a quote or comment the
 * database reads differently from this gate cannot hide a statement.
 */
export function checkReadOnly(sqlText: string): Verdict {
  if (!sqlText.trim()) return { ok: false, reason: "Empty query not allowed" };
  for (const backslash of [false, true])
    for (const nested of [false, true]) {
      let tokens: Token[];
      try {
        tokens = lex(sqlText, { backslash, nested });
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
      const statements: Token[][] = [[]];
      for (const t of tokens) {
        if (t.kind === "punct" && t.text === ";") statements.push([]);
        else statements[statements.length - 1].push(t);
      }
      const real = statements.filter((s) => s.length);
      if (!real.length) return { ok: false, reason: "Empty query not allowed" };
      for (const s of real) {
        const v = judgeStatement(s);
        if (!v.ok) return v;
      }
    }
  return { ok: true };
}

// ---------------------------------------------------------------- masking

export const MASK = "******";

export const DEFAULT_SENSITIVE_PATTERNS = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "token",
  "api_key",
  "apikey",
  "access_key",
  "private_key",
  "credential",
  "auth",
  "authorization",
  "credit_card",
  "card_number",
  "cvv",
  "cvc",
  "pin",
  "bank_account",
  "account_number",
  "iban",
  "swift",
  "ssn",
  "social_security",
  "id_card",
  "passport",
];

/** Words of a column name: `userApiKey`, `user_api_key` and `User-API-Key` all read user, api, key. */
const tokens = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Whether a column holds sensitive values. Patterns of five letters or more match anywhere in the name,
 * separators ignored (`api_key` matches `X-Api-Key`). Shorter ones must be a whole word, so `pin` matches
 * `user_pin` but not `shipping`, and `auth` matches `basicAuth` but not `author`.
 */
export function isSensitive(column: string, patterns: string[]): boolean {
  const words = tokens(column);
  const flat = squash(column);
  return patterns.some((p) => {
    const s = squash(p);
    if (!s) return false;
    return s.length >= 5 ? flat.includes(s) : words.includes(s);
  });
}

/** Rows with sensitive columns' non-null values replaced by the mask. */
export function maskRows(columns: string[], rows: unknown[][], patterns: string[] | null): unknown[][] {
  if (!patterns) return rows;
  const hide = columns.map((c) => isSensitive(c, patterns));
  if (!hide.some(Boolean)) return rows;
  return rows.map((r) => r.map((v, i) => (hide[i] && v != null ? MASK : v)));
}

// ---------------------------------------------------------------- validators for assembled SQL

/** A table name, optionally schema- or catalog-qualified, unquoted. */
export const TABLE_NAME = /^[A-Za-z_][\w]*(\.[A-Za-z_][\w]*){0,2}$/;
/** A duration as TQL and ALIGN take it. */
export const DURATION = /^\d+(ms|s|m|h|d|w|y)$/;
export const FILL = /^(NULL|PREV|LINEAR|-?\d+(\.\d+)?)$/i;
export const PIPELINE_NAME = /^[A-Za-z_][\w]*$/;

/** A SQL fragment that goes inside a generated statement: no comments, no statement break, balanced parentheses. */
export function checkFragment(name: string, s: string): void {
  if (/--|\/\*|\*\/|;/.test(s)) throw new Error(`${name} must not contain comments or ';'`);
  let depth = 0;
  for (const ch of s.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"/g, "")) {
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) break;
  }
  if (depth !== 0) throw new Error(`${name} has unbalanced parentheses`);
}

/** `db.table` quoted segment by segment. */
export function quoteTable(name: string): string {
  if (!TABLE_NAME.test(name)) throw new Error(`Invalid table name ${JSON.stringify(name)}: use letters, digits and _, optionally schema-qualified`);
  return name
    .split(".")
    .map((s) => `"${s}"`)
    .join(".");
}

/**
 * A time for TQL: RFC 3339, Unix seconds, `now`, or `now-<duration>` (e.g. `now-1h`). Returns Unix
 * seconds, so no user text reaches the statement.
 */
export function parseTqlTime(v: string, now = Date.now()): number {
  const s = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const rel = /^now(?:\s*-\s*(\d+)(ms|s|m|h|d|w|y))?$/i.exec(s);
  if (rel) {
    const unit: Record<string, number> = { ms: 1, s: 1e3, m: 6e4, h: 3.6e6, d: 8.64e7, w: 6.048e8, y: 3.1536e10 };
    return (now - (rel[1] ? Number(rel[1]) * unit[rel[2].toLowerCase()] : 0)) / 1000;
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new Error(`Invalid time ${JSON.stringify(v)}: use RFC 3339, Unix seconds, now or now-1h`);
  return ms / 1000;
}
