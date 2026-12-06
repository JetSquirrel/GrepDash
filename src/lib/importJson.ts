// JSON numbers can be wider than JavaScript's safe integers. Keep their digits
// for the import payload and use a string when displaying them in the UI.
export class ExactInteger {
  constructor(readonly digits: string) {}

  toJSON(): string {
    return this.digits;
  }

  toString(): string {
    return this.digits;
  }
}

const INTEGER = /^-?(?:0|[1-9]\d*)$/;
const JSON_TOKEN = /("(?:\\.|[^"\\])*")|(?<![\w.+-])(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.+-])/g;

export function parseImportJson(text: string): unknown {
  if (!/\d{16}/.test(text)) return JSON.parse(text);
  const strings = new Set<string>();
  const integers = new Set<string>();
  for (const [, quoted, numeric] of text.matchAll(JSON_TOKEN)) {
    if (quoted) strings.add(JSON.parse(quoted));
    if (numeric && INTEGER.test(numeric) && !Number.isSafeInteger(Number(numeric))) integers.add(numeric);
  }
  if (!integers.size) return JSON.parse(text);

  // Pick markers that cannot collide with user-supplied strings, including escaped strings.
  let prefix = "\0integer:";
  while ([...integers].some((digits) => strings.has(prefix + digits))) prefix += ":";
  const exact = new Map([...integers].map((digits) => [prefix + digits, new ExactInteger(digits)]));
  const withMarkers = text.replace(JSON_TOKEN, (token, _quoted, numeric) =>
    integers.has(numeric) ? JSON.stringify(prefix + numeric) : token,
  );
  return JSON.parse(withMarkers, (_key, value) => (typeof value === "string" ? exact.get(value) ?? value : value));
}

/** Serializes parsed JSON values and field edits, preserving wide integers as JSON numbers. */
export function stringifyImportJson(value: unknown): string {
  if (value instanceof ExactInteger) return value.digits;
  if (Array.isArray(value)) return "[" + value.map(stringifyImportJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    return "{" + Object.entries(value).map(([key, item]) => JSON.stringify(key) + ":" + stringifyImportJson(item)).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function importFieldCorrection(original: unknown, text: string): unknown {
  if (typeof original !== "number" && !(original instanceof ExactInteger)) return text;
  const trimmed = text.trim();
  if (/^-?\d+$/.test(trimmed)) {
    const digits = BigInt(trimmed).toString();
    return Number.isSafeInteger(Number(digits)) ? Number(digits) : new ExactInteger(digits);
  }
  return trimmed && Number.isFinite(Number(trimmed)) ? Number(trimmed) : text;
}
