// A reader and writer for the part of HCL (HashiCorp Configuration Language, native syntax) that dashboards
// use: blocks with labels, attributes, strings with escapes, heredocs, numbers, booleans, null, lists and
// objects, and #, // and /* */ comments. Expressions beyond literals (${…}, functions, operators) are not
// HCL that dashboards need, and read as errors.

export type HclValue = string | number | boolean | null | HclValue[] | { [key: string]: HclValue };

export interface HclBlock {
  type: string;
  labels: string[];
  body: HclBody;
  line: number;
  /** The line of its closing }. */
  endLine: number;
}

export interface HclBody {
  attrs: Record<string, { value: HclValue; line: number }>;
  blocks: HclBlock[];
}

export class HclError extends Error {
  constructor(
    message: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`line ${line}: ${message}`);
  }
}

type Tok =
  | { t: "ident"; v: string; line: number; col: number }
  | { t: "string"; v: string; line: number; col: number }
  | { t: "number"; v: number; line: number; col: number }
  | { t: "punct"; v: string; line: number; col: number }
  | { t: "nl"; line: number; col: number }
  | { t: "eof"; line: number; col: number };

function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const col = () => i - lineStart + 1;
  const err = (m: string): never => {
    throw new HclError(m, line, col());
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      toks.push({ t: "nl", line, col: col() });
      i++;
      line++;
      lineStart = i;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "#" || (c === "/" && src[i + 1] === "/")) {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) err("unterminated /* comment");
      for (let j = i; j < end; j++)
        if (src[j] === "\n") {
          line++;
          lineStart = j + 1;
        }
      i = end + 2;
      continue;
    }
    const startLine = line;
    const startCol = col();
    if (c === '"') {
      let out = "";
      i++;
      while (true) {
        if (i >= src.length || src[i] === "\n") err("unterminated string");
        const ch = src[i];
        if (ch === '"') {
          i++;
          break;
        }
        if (ch === "\\") {
          const n = src[i + 1];
          const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
          if (n in map) {
            out += map[n];
            i += 2;
          } else if (n === "u") {
            out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
            i += 6;
          } else err(`unknown escape \\${n}`);
          continue;
        }
        // $${ and %%{ are HCL's escapes for a literal ${ and %{.
        if ((ch === "$" || ch === "%") && src[i + 1] === ch && src[i + 2] === "{") {
          out += `${ch}{`;
          i += 3;
          continue;
        }
        out += ch;
        i++;
      }
      toks.push({ t: "string", v: out, line: startLine, col: startCol });
      continue;
    }
    if (c === "<" && src[i + 1] === "<") {
      // <<EOT … EOT, or <<-EOT with the common indentation removed.
      const m = /^<<(-?)([A-Za-z_][\w]*)[ \t]*\r?\n/.exec(src.slice(i));
      if (!m) err("a heredoc starts with <<NAME or <<-NAME and a line break");
      const [whole, dash, tag] = m!;
      i += whole.length;
      line++;
      lineStart = i;
      const lines: string[] = [];
      while (true) {
        if (i >= src.length) throw new HclError(`heredoc ${tag} is never closed`, startLine, startCol);
        let end = src.indexOf("\n", i);
        if (end < 0) end = src.length;
        const text = src.slice(i, end).replace(/\r$/, "");
        i = end + 1;
        line++;
        lineStart = i;
        if (text.trim() === tag) break;
        lines.push(text);
      }
      let body = lines;
      if (dash) {
        const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)![0].length));
        body = lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
      }
      toks.push({ t: "string", v: body.join("\n"), line: startLine, col: startCol });
      // The heredoc's closing line ends the attribute.
      toks.push({ t: "nl", line: line - 1, col: 1 });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "-" && /[0-9]/.test(src[i + 1] ?? ""))) {
      const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i))!;
      toks.push({ t: "number", v: Number(m[0]), line: startLine, col: startCol });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][\w-]*/.exec(src.slice(i))!;
      toks.push({ t: "ident", v: m[0], line: startLine, col: startCol });
      i += m[0].length;
      continue;
    }
    if ("{}[]=,:()".includes(c)) {
      toks.push({ t: "punct", v: c, line: startLine, col: startCol });
      i++;
      continue;
    }
    if (c === "$" && src[i + 1] === "{") err("template interpolation ${…} is not supported in dashboards; write the value out");
    err(`unexpected character ${JSON.stringify(c)}`);
  }
  toks.push({ t: "eof", line, col: col() });
  return toks;
}

export function parseHcl(src: string): HclBody {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const next = () => toks[p++];
  const err = (m: string, t: Tok = peek()): never => {
    throw new HclError(m, t.line, t.col);
  };
  const skipNl = () => {
    while (peek().t === "nl") p++;
  };
  const isPunct = (v: string, t: Tok = peek()) => t.t === "punct" && t.v === v;
  const describe = (t: Tok): string => {
    if (t.t === "eof") return "the end of the file";
    if (t.t === "nl") return "a line break";
    return JSON.stringify(t.v);
  };

  const value = (): HclValue => {
    skipNl();
    const t = next();
    if (t.t === "string" || t.t === "number") return t.v;
    if (t.t === "ident") {
      if (t.v === "true") return true;
      if (t.v === "false") return false;
      if (t.v === "null") return null;
      return err(`expected a value, found ${t.v} (strings are quoted)`, t);
    }
    if (isPunct("[", t)) {
      const out: HclValue[] = [];
      skipNl();
      while (!isPunct("]")) {
        out.push(value());
        skipNl();
        if (isPunct(",")) {
          p++;
          skipNl();
        } else if (!isPunct("]")) err(`expected , or ] in a list, found ${describe(peek())}`);
      }
      p++;
      return out;
    }
    if (isPunct("{", t)) {
      const out: Record<string, HclValue> = {};
      skipNl();
      while (!isPunct("}")) {
        const k = next();
        if (k.t !== "ident" && k.t !== "string") err(`expected a key in an object, found ${describe(k)}`, k);
        const key = String((k as { v: unknown }).v);
        const eq = next();
        if (!isPunct("=", eq) && !isPunct(":", eq)) err(`expected = after ${key}`, eq);
        out[key] = value();
        skipNl();
        if (isPunct(",")) {
          p++;
          skipNl();
        }
      }
      p++;
      return out;
    }
    return err(`expected a value, found ${describe(t)}`, t);
  };

  /** The line of the } that closed the latest block. */
  let closedAt = 0;
  const body = (closing: boolean): HclBody => {
    const out: HclBody = { attrs: {}, blocks: [] };
    while (true) {
      skipNl();
      const t = peek();
      if (t.t === "eof") {
        if (closing) err("a block is missing its closing }");
        return out;
      }
      if (isPunct("}")) {
        if (!closing) err("unexpected }");
        closedAt = next().line;
        return out;
      }
      if (t.t !== "ident") err(`expected an attribute or a block, found ${describe(t)}`);
      p++;
      const name = (t as { v: string }).v;
      if (isPunct("=")) {
        p++;
        if (name in out.attrs) err(`${name} is set twice`, t);
        out.attrs[name] = { value: value(), line: t.line };
        const end = peek();
        if (end.t !== "nl" && end.t !== "eof" && !isPunct("}")) err(`expected a line break after ${name}, found ${describe(end)}`);
        continue;
      }
      const labels: string[] = [];
      while (peek().t === "string" || peek().t === "ident") labels.push(String((next() as { v: unknown }).v));
      if (!isPunct("{")) err(`expected = or { after ${name}, found ${describe(peek())}`);
      p++;
      const inner = body(true);
      out.blocks.push({ type: name, labels, body: inner, line: t.line, endLine: closedAt });
    }
  };

  return body(false);
}

// ---------------------------------------------------------------- writing

const IDENT = /^[A-Za-z_][\w-]*$/;

export function quoteHcl(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t").replace(/\$\{/g, "$${").replace(/%\{/g, "%%{")}"`;
}

function writeValue(v: HclValue, indent: string): string {
  if (v === null) return "null";
  if (typeof v === "string") {
    if (v.includes("\n")) {
      // Multi-line text (SQL) reads best as a heredoc.
      let tag = "EOT";
      while (v.split("\n").some((l) => l.trim() === tag)) tag += "_";
      const inner = `${indent}  `;
      return `<<-${tag}\n${v
        .split("\n")
        .map((l) => (l ? inner + l : l))
        .join("\n")}\n${inner}${tag}`;
    }
    return quoteHcl(v);
  }
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const items = v.map((x) => writeValue(x, `${indent}  `));
    const flat = `[${items.join(", ")}]`;
    return flat.length <= 80 && !flat.includes("\n") ? flat : `[\n${items.map((x) => `${indent}  ${x},`).join("\n")}\n${indent}]`;
  }
  const entries = Object.entries(v).map(([k, x]) => `${IDENT.test(k) ? k : quoteHcl(k)} = ${writeValue(x, `${indent}  `)}`);
  const flat = `{ ${entries.join(", ")} }`;
  return flat.length <= 80 && !flat.includes("\n") ? flat : `{\n${entries.map((e) => `${indent}  ${e}`).join("\n")}\n${indent}}`;
}

export interface WriteBlock {
  type: string;
  labels?: string[];
  attrs?: [string, HclValue | undefined][];
  blocks?: WriteBlock[];
}

/** HCL text for blocks, attributes aligned on their `=` as `terraform fmt` does. */
export function writeHcl(blocks: WriteBlock[], indent = ""): string {
  return blocks
    .map((b) => {
      const head = `${indent}${b.type}${(b.labels ?? []).map((l) => ` ${quoteHcl(l)}`).join("")} {`;
      const attrs = (b.attrs ?? []).filter(([, v]) => v !== undefined) as [string, HclValue][];
      const width = Math.max(0, ...attrs.filter(([, v]) => !(typeof v === "string" && v.includes("\n"))).map(([k]) => k.length));
      const lines = attrs.map(([k, v]) => `${indent}  ${k.padEnd(typeof v === "string" && v.includes("\n") ? k.length : width)} = ${writeValue(v, `${indent}  `)}`);
      const inner = b.blocks?.length ? writeHcl(b.blocks, `${indent}  `) : "";
      const parts = [lines.join("\n"), inner].filter(Boolean);
      return `${head}\n${parts.join("\n\n")}${parts.length ? "\n" : ""}${indent}}`;
    })
    .join("\n\n");
}
