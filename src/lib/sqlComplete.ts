/** What an SQL editor suggests at its caret: the tables, columns, functions and keywords that fit there. */

export interface SqlSchema {
  /** The connection's database, as a table may be prefixed with it. */
  database: string;
  tables: string[];
  columns: Map<string, { name: string; type: string; semantic?: string }[]>;
}

export interface SqlSuggestion {
  label: string;
  kind: "struct" | "field" | "function" | "keyword" | "variable";
  detail?: string;
  insertText: string;
  /** The offsets it replaces, up to the caret and a closing quote after it. */
  start: number;
  end: number;
  sortText: string;
}

/** The usual ones first. Called as they are written here on GreptimeDB 1.3.2; the text is what goes between the parentheses. */
const FUNCTIONS: Record<string, string> = {
  count: "*", sum: "x", avg: "x", min: "x", max: "x", stddev: "x", median: "x", corr: "x, y", approx_distinct: "x", approx_percentile_cont: "x, 0.95",
  first_value: "x", last_value: "x", array_agg: "x", string_agg: "text, ','", uddsketch_state: "128, 0.01, x", uddsketch_calc: "0.95, sketch", hll: "x", hll_count: "hll",
  row_number: "", rank: "", lag: "x", lead: "x", anomaly_score_zscore: "x", anomaly_score_mad: "x", anomaly_score_iqr: "x, 1.5",
  now: "", current_date: "", database: "", date_bin: "'1 minute'::INTERVAL, ts", date_trunc: "'hour', ts", date_format: "ts, '%Y-%m-%d'", date_part: "'hour', ts", date_add: "ts, INTERVAL '1 day'", date_sub: "ts, INTERVAL '1 day'",
  to_unixtime: "ts", to_timestamp: "text", to_timestamp_millis: "ms",
  coalesce: "x, y", nullif: "x, y", greatest: "x, y", least: "x, y", round: "x", abs: "x", floor: "x", ceil: "x", clamp: "x, min, max",
  lower: "text", upper: "text", length: "text", concat: "a, b", substr: "text, start, length", replace: "text, from, to", split_part: "text, separator, n", trim: "text", starts_with: "text, prefix", strpos: "text, part",
  regexp_like: "text, pattern", regexp_match: "text, pattern", regexp_replace: "text, pattern, to", matches: "text, query", matches_term: "text, term",
  parse_json: "text", json_to_string: "json", json_get_string: "json, path", json_get_int: "json, path", json_get_float: "json, path", json_get_bool: "json, path", json_path_exists: "json, path",
  arrow_cast: "x, 'Int64'", arrow_typeof: "x", vec_cos_distance: "a, b",
};

/** Among those that match, the earlier here is suggested first. */
const KEYWORDS =
  "SELECT FROM WHERE GROUP BY ORDER HAVING LIMIT OFFSET DISTINCT AS AND OR NOT IN IS NULL LIKE ILIKE BETWEEN EXISTS CASE WHEN THEN ELSE END ASC DESC NULLS FIRST LAST JOIN LEFT RIGHT INNER FULL CROSS ON USING UNION ALL WITH OVER PARTITION INTERVAL CAST TRUE FALSE ALIGN RANGE FILL PREV LINEAR EXPLAIN ANALYZE VERBOSE SHOW TABLES DATABASES DESCRIBE CREATE TABLE VIEW FLOW DATABASE INSERT INTO VALUES DELETE ALTER ADD COLUMN DROP TRUNCATE TQL EVAL PRIMARY KEY TIME INDEX".split(" ");

/** Quoting a name that did not need it changes nothing, so this lists every word that may. */
const RESERVED = new Set([...KEYWORDS.map((k) => k.toLowerCase()), ..."current_date current_time current_timestamp current_user session_user localtime localtimestamp exists except extract fetch for grouping intersect lateral minus natural outer overlay pivot position qualify returning row rows sample some struct substring top trim unnest unpivot update user window any set default".split(" ")]);

/** After one of these a word is not another name of the table before it. */
const NOT_ALIAS = new Set("where group order having limit offset join left right inner full cross natural on using union except intersect align range fill set values as window select from with qualify".split(" "));
const TABLE_AFTER = new Set(["from", "join", "into", "update", "table", "describe", "truncate"]);

export const sqlName = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`);

interface Token {
  kind: "word" | "quoted" | "text" | "comment" | "number" | "sign";
  text: string;
  start: number;
  end: number;
  /** It ran to the end of the text without its closing mark. */
  open: boolean;
}

function tokens(sql: string): Token[] {
  const out: Token[] = [];
  const re = /(--[^\n]*)|(\/\*[\s\S]*?(?:\*\/|$))|('(?:[^']|'')*(?:'|$))|("(?:[^"]|"")*(?:"|$))|(\d[\w.]*)|([\p{L}_$][\p{L}\p{N}_$]*)|(\S)/gu;
  for (let m = re.exec(sql); m; m = re.exec(sql)) {
    const text = m[0];
    const kind = m[1] || m[2] ? "comment" : m[3] ? "text" : m[4] ? "quoted" : m[5] ? "number" : m[6] ? "word" : "sign";
    // An odd number of quotes means the last one never closed.
    const open = kind === "text" || kind === "quoted" ? (text.split(text[0]).length - 1) % 2 === 1 : m[1] ? true : !!m[2] && !(text.length >= 4 && text.endsWith("*/"));
    out.push({ kind, text, start: m.index, end: m.index + text.length, open });
  }
  return out;
}

const nameOf = (t: Token | undefined) => (t?.kind === "word" ? t.text.toLowerCase() : t?.kind === "quoted" ? t.text.replace(/^"|"$/g, "").replace(/""/g, '"') : null);
const isName = (t: Token | undefined) => t?.kind === "word" || t?.kind === "quoted";
const keyword = (t: Token | undefined) => (t?.kind === "word" ? t.text.toLowerCase() : "");

/** The tables a statement reads, by the names it calls them, and the names its WITH gives. */
function sources(ts: Token[]): { tables: Map<string, string>; ctes: string[] } {
  const found = new Map<string, string>();
  const ctes: string[] = [];
  for (let i = 0; i < ts.length; i++) {
    if (isName(ts[i]) && keyword(ts[i + 1]) === "as" && ts[i + 2]?.text === "(" && (keyword(ts[i - 1]) === "with" || ts[i - 1]?.text === ",")) ctes.push(nameOf(ts[i])!);
    if (!["from", "join", "into", "update"].includes(keyword(ts[i]))) continue;
    for (let j = i + 1; isName(ts[j]) && !NOT_ALIAS.has(keyword(ts[j])); ) {
      while (ts[j + 1]?.text === "." && isName(ts[j + 2])) j += 2;
      const table = nameOf(ts[j])!;
      j++;
      if (keyword(ts[j]) === "as") j++;
      let alias = table;
      if (isName(ts[j]) && !NOT_ALIAS.has(keyword(ts[j]))) alias = nameOf(ts[j++])!;
      found.set(alias, table);
      if (ts[j]?.text !== ",") break;
      j++;
    }
  }
  return { tables: found, ctes };
}

/** Whether the caret is where a table is named: after FROM and the like, or a comma of its list. */
function wantsTable(before: Token[]): boolean {
  let i = before.length - 1;
  if (TABLE_AFTER.has(keyword(before[i]))) return true;
  if (before[i]?.text !== ",") return false;
  // Back over `a, b AS c,` to what starts the list; anything else (a parenthesis, WHERE) is another list.
  for (; i >= 0; i--) {
    const k = keyword(before[i]);
    if (k === "from") return true;
    if (k !== "as" && (NOT_ALIAS.has(k) || !(isName(before[i]) || before[i].text === "," || before[i].text === "."))) return false;
  }
  return false;
}

const MOST = 200;

/**
 * The suggestions at `offset` of `sql`. None inside a string or a comment, where a new name is given (after AS),
 * or once the word is complete: the list would take the Enter meant for the next line.
 */
export function completeSql(sql: string, offset: number, schema: SqlSchema): SqlSuggestion[] {
  const upTo = tokens(sql.slice(0, offset));
  const last = upTo[upTo.length - 1];
  if (last && (last.kind === "text" || last.kind === "comment") && last.open) return [];
  const quoted = last?.kind === "quoted" && last.open;
  const typing = quoted || (last?.kind === "word" && last.end === offset);
  if (last?.kind === "number" && last.end === offset) return [];
  if (last?.kind === "quoted" && !last.open && last.end === offset) return [];
  const typed = !typing ? "" : quoted ? last.text.slice(1) : last.text;
  const start = typing ? last.start : offset;
  const rest = sql.slice(offset);
  const end = quoted && rest.startsWith('"') ? offset + 1 : offset;

  const all = tokens(sql).filter((t) => t.kind !== "comment");
  const from = all.filter((t) => t.text === ";" && t.end <= start).pop()?.end ?? 0;
  const to = all.find((t) => t.text === ";" && t.start >= offset)?.start ?? sql.length;
  const before = (typing ? upTo.slice(0, -1) : upTo).filter((t) => t.kind !== "comment" && t.start >= from);
  // The word being typed is not one of the statement's names yet.
  const statement = [...before, ...all.filter((t) => t.start >= end && t.end <= to)];
  const { tables, ctes } = sources(statement);
  const prev = before[before.length - 1];
  if (keyword(prev) === "as") return [];

  const out: SqlSuggestion[] = [];
  const q = typed.toLowerCase();
  const add = (kind: SqlSuggestion["kind"], label: string, insertText: string, order: number, detail?: string, place = 0) => {
    const at = label.toLowerCase().indexOf(q);
    if (at < 0 || (at > 0 && (kind === "keyword" || kind === "function"))) return;
    out.push({ label, kind, detail, insertText, start, end, sortText: `${at > 0 ? 1 : 0}${order}${String(place).padStart(3, "0")}${label.toLowerCase()}` });
  };
  const addTables = (order: number) => {
    for (const t of schema.tables) add("struct", t, sqlName(t), order, "table");
  };
  const addColumns = (table: string, order: number, seen: Set<string>) => {
    for (const c of schema.columns.get(table) ?? []) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      add("field", c.name, sqlName(c.name), order, tables.size > 1 || !tables.size ? `${c.type} · ${table}` : c.type);
    }
  };

  if (prev?.text === ".") {
    const owner = nameOf(before[before.length - 2]);
    if (owner === null) return [];
    // `FROM public.` reads as a table named public until the table is typed.
    const table = [tables.get(owner), owner].find((t) => t !== undefined && schema.columns.has(t));
    if (table !== undefined) addColumns(table, 0, new Set());
    else if (owner === schema.database.toLowerCase() || owner === schema.database) addTables(0);
  } else if (wantsTable(before)) {
    for (const c of ctes) add("variable", c, sqlName(c), 0, "WITH");
    addTables(1);
  } else {
    const seen = new Set<string>();
    for (const t of new Set(tables.values())) addColumns(t, 0, seen);
    // Before FROM is written any table's column may be meant.
    if (!tables.size && q) for (const t of schema.tables) addColumns(t, 2, seen);
    if (!quoted) {
      for (const [alias, table] of tables) if (alias !== table) add("variable", alias, sqlName(alias), 1, table);
      if (q) Object.entries(FUNCTIONS).forEach(([f, args], i) => add("function", f, rest.startsWith("(") ? f : args ? `${f}(` : `${f}()`, 3, `(${args})`, i));
      // One letter is as likely a table's short name.
      if (q.length > 1) KEYWORDS.forEach((k, i) => add("keyword", k, typed[0] === typed[0].toLowerCase() ? k.toLowerCase() : k, 4, undefined, i));
    }
  }
  if (quoted) for (const s of out) s.insertText = `"${s.label.replace(/"/g, '""')}"`;
  if (!quoted && q && out.some((s) => s.insertText.toLowerCase() === q)) return [];
  return out.sort((a, b) => (a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0)).slice(0, MOST);
}
