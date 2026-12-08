// MCP server settings: command-line flags, each falling back to an environment variable.

import { homedir } from "node:os";
import { join } from "node:path";
import type { Connection } from "../src/lib/greptime";
import { DEFAULT_SENSITIVE_PATTERNS } from "./guard";

export interface Config {
  conn: Connection;
  /** Off: only reading SQL runs, and tools that change server state are refused. */
  allowWrite: boolean;
  /** Patterns of sensitive column names, or null when masking is off. */
  maskPatterns: string[] | null;
  maxResultBytes: number;
  audit: boolean;
  transport: "stdio" | "http";
  listenHost: string;
  listenPort: number;
  /** Origins a browser may call the HTTP transport from. Requests without an Origin header are always taken. */
  allowedOrigins: string[];
  draftsDir: string;
}

export const USAGE = `GrepDash MCP server for GreptimeDB

  grepdash-mcp [options]          the program each GrepDash release ships
  bun mcp/server.ts [options]     from source

Options (environment variable in brackets):
  --url <url>                GreptimeDB HTTP API [GREPTIMEDB_URL] (default http://localhost:4000,
                             or built from GREPTIMEDB_HTTP_PROTOCOL, GREPTIMEDB_HOST, GREPTIMEDB_HTTP_PORT)
  --database <name>          [GREPTIMEDB_DATABASE] (default public)
  --user <name>              Basic auth user [GREPTIMEDB_USER]
  --password <secret>        Basic auth password [GREPTIMEDB_PASSWORD]
  --timezone <tz>            Session time zone, e.g. +08:00 or Asia/Shanghai [GREPTIMEDB_TIMEZONE] (default +00:00)
  --allow-write <bool>       Run writing SQL and the create/delete/apply tools [GREPTIMEDB_ALLOW_WRITE] (default false)
  --mask-enabled <bool>      Mask sensitive columns in results [GREPTIMEDB_MASK_ENABLED] (default true)
  --mask-patterns <a,b>      Extra sensitive column patterns [GREPTIMEDB_MASK_PATTERNS]
  --max-result-bytes <n>     Largest tool result [GREPTIMEDB_MAX_RESULT_BYTES] (default 1048576)
  --audit-enabled <bool>     Log each tool call to stderr [GREPTIMEDB_AUDIT_ENABLED] (default true)
  --transport <stdio|http>   [GREPTIMEDB_TRANSPORT] (default stdio)
  --listen-host <host>       HTTP transport address [GREPTIMEDB_LISTEN_HOST] (default 127.0.0.1)
  --listen-port <port>       HTTP transport port [GREPTIMEDB_LISTEN_PORT] (default 8080)
  --allowed-origins <a,b>    Browser origins allowed on the HTTP transport [GREPTIMEDB_ALLOWED_ORIGINS]
  --drafts-dir <path>        Where task drafts are kept [GREPDASH_DRAFTS_DIR] (default ~/.grepdash/drafts)
  --help
`;

function parseBool(name: string, v: string): boolean {
  const s = v.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(s)) return true;
  if (["false", "0", "no", "off"].includes(s)) return false;
  throw new Error(`${name} must be true or false, not ${JSON.stringify(v)}`);
}

function parseInt(name: string, v: string, min: number): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer of at least ${min}, not ${JSON.stringify(v)}`);
  return n;
}

const list = (v: string) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function parseConfig(argv: string[], env: Record<string, string | undefined>): Config {
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument ${a}`);
    const eq = a.indexOf("=");
    if (eq > 0) flags.set(a.slice(2, eq), a.slice(eq + 1));
    else if (a === "--help") flags.set("help", "true");
    else {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      flags.set(a.slice(2), argv[++i]);
    }
  }
  const known = new Set(["url", "database", "user", "password", "timezone", "allow-write", "mask-enabled", "mask-patterns", "max-result-bytes", "audit-enabled", "transport", "listen-host", "listen-port", "allowed-origins", "drafts-dir", "help"]);
  for (const k of flags.keys()) if (!known.has(k)) throw new Error(`Unknown option --${k}`);
  const get = (flag: string, envName: string, def: string) => flags.get(flag) ?? env[envName] ?? def;

  const fromParts = env.GREPTIMEDB_HOST ? `${env.GREPTIMEDB_HTTP_PROTOCOL ?? "http"}://${env.GREPTIMEDB_HOST}:${env.GREPTIMEDB_HTTP_PORT ?? "4000"}` : "http://localhost:4000";
  const url = get("url", "GREPTIMEDB_URL", fromParts);
  if (!/^https?:\/\//.test(url)) throw new Error(`--url must start with http:// or https://, not ${JSON.stringify(url)}`);
  const transport = get("transport", "GREPTIMEDB_TRANSPORT", "stdio");
  if (transport !== "stdio" && transport !== "http") throw new Error(`--transport must be stdio or http, not ${JSON.stringify(transport)}`);
  const masking = parseBool("--mask-enabled", get("mask-enabled", "GREPTIMEDB_MASK_ENABLED", "true"));

  return {
    conn: {
      url,
      database: get("database", "GREPTIMEDB_DATABASE", "public"),
      username: get("user", "GREPTIMEDB_USER", ""),
      password: get("password", "GREPTIMEDB_PASSWORD", ""),
      timezone: get("timezone", "GREPTIMEDB_TIMEZONE", "+00:00"),
    },
    allowWrite: parseBool("--allow-write", get("allow-write", "GREPTIMEDB_ALLOW_WRITE", "false")),
    maskPatterns: masking ? [...DEFAULT_SENSITIVE_PATTERNS, ...list(get("mask-patterns", "GREPTIMEDB_MASK_PATTERNS", ""))] : null,
    maxResultBytes: parseInt("--max-result-bytes", get("max-result-bytes", "GREPTIMEDB_MAX_RESULT_BYTES", "1048576"), 1024),
    audit: parseBool("--audit-enabled", get("audit-enabled", "GREPTIMEDB_AUDIT_ENABLED", "true")),
    transport,
    listenHost: get("listen-host", "GREPTIMEDB_LISTEN_HOST", "127.0.0.1"),
    listenPort: parseInt("--listen-port", get("listen-port", "GREPTIMEDB_LISTEN_PORT", "8080"), 0),
    allowedOrigins: list(get("allowed-origins", "GREPTIMEDB_ALLOWED_ORIGINS", "")),
    draftsDir: get("drafts-dir", "GREPDASH_DRAFTS_DIR", join(homedir(), ".grepdash", "drafts")),
  };
}

export const wantsHelp = (argv: string[]) => argv.includes("--help") || argv.includes("-h");
