// GrepDash's MCP server for AI assistants (Claude Code, Claude Desktop, editors): each GrepDash release
// publishes it as a standalone program per OS and CPU. This installs the one matching the app's version
// into the app's data folder, then writes the setup an assistant needs, pointed at that file.

import type { Connection } from "./greptime";
import { check, downloadVerified, join, tool, type Step, type Sys } from "./localdb";

export const REPO = "JetSquirrel/GrepDash";
export const MCP_DOCS = `https://github.com/${REPO}#mcp-server`;
/** The name assistants list the server under. */
export const SERVER_NAME = "grepdash";

/** The release's name for this OS and CPU, as the app's own packages use it; null where none is built. */
export function mcpTarget(platform: string, arch: string): string | null {
  const t = `${platform}-${arch}`;
  return ["windows-x86_64", "linux-x86_64", "macos-aarch64"].includes(t) ? t.replace("aarch64", "arm64") : null;
}

export const mcpAsset = (version: string, target: string) => `grepdash-mcp-${version}-${target}.tar.gz`;
export const exeName = (platform: string) => (platform === "windows" ? "grepdash-mcp.exe" : "grepdash-mcp");

export interface McpRelease {
  version: string;
  asset: string;
  url: string;
  sumsUrl: string;
  /** Bytes. */
  size: number;
}

/** The MCP server for this computer in a GitHub "release by tag" answer. */
export function pickMcpRelease(json: unknown, version: string, platform: string, arch: string): McpRelease {
  const target = mcpTarget(platform, arch);
  if (!target) throw new Error(`GrepDash publishes no MCP server for ${platform} on ${arch}. Run it from source with Bun instead.`);
  const r = json as { assets?: { name: string; browser_download_url: string; size: number }[] };
  const asset = mcpAsset(version, target);
  const a = r?.assets?.find((x) => x.name === asset);
  const sums = r?.assets?.find((x) => x.name === "SHA256SUMS");
  if (!a) throw new Error(`The GrepDash ${version} release has no MCP server for ${target}. Releases after 0.1.0 include one.`);
  if (!sums) throw new Error(`The GrepDash ${version} release has no SHA256SUMS`);
  return { version, asset, url: a.browser_download_url, sumsUrl: sums.browser_download_url, size: a.size };
}

export const releaseApi = (version: string) => `https://api.github.com/repos/${REPO}/releases/tags/v${version}`;

/** The SHA-256 a `sha256sum` listing gives one file. */
export function sumFor(listing: string, name: string): string | null {
  for (const line of listing.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return null;
}

export function mcpLayout(sys: Pick<Sys, "platform" | "dataDir">) {
  if (!sys.dataDir) throw new Error("This platform keeps no files for apps; run the MCP server from source with Bun");
  const dir = join(sys.platform, sys.dataDir, "mcp");
  return { dir, binary: join(sys.platform, dir, exeName(sys.platform)) };
}

export interface McpInstalled {
  version: string;
  binary: string;
}

/**
 * Downloads, checks and unpacks the MCP server over any earlier copy. An assistant that runs the old
 * copy holds it open on Windows, so it is removed only after the new one checks out, and a failure to
 * remove it says what to do.
 */
export async function installMcp(sys: Sys, release: McpRelease, onStep: (s: Step) => void = () => {}): Promise<McpInstalled> {
  const { dir, binary } = mcpLayout(sys);
  const archive = join(sys.platform, dir, release.asset);
  await sys.mkdir(dir);
  const expected = sumFor(await sys.fetchText(release.sumsUrl), release.asset);
  if (!expected) throw new Error(`SHA256SUMS lists no ${release.asset}`);
  await downloadVerified(sys, { url: release.url, file: archive, name: release.asset, size: release.size, sha256: expected }, onStep);

  onStep({ step: "extract" });
  try {
    if (await sys.exists(binary)) await sys.remove(binary);
  } catch {
    await sys.remove(archive).catch(() => {});
    throw new Error("The MCP server is in use: quit the assistants that run it, then try again");
  }
  // The archive holds the one program at its top, with its executable bit; tar keeps it.
  await check(sys.run(tool(sys.platform, "tar").cmd, ["-xzf", archive, "-C", dir], 120_000), "Unpacking");
  await sys.remove(archive).catch(() => {});
  if (!(await sys.exists(binary))) throw new Error(`${release.asset} holds no ${exeName(sys.platform)}`);
  return { version: release.version, binary };
}

// ---------------------------------------------------------------- what an assistant needs

export interface Invocation {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const PASSWORD_PLACEHOLDER = "<password>";

/**
 * How an assistant starts the server for a connection. A password never leaves the app: when the
 * connection has a user, the setup carries a placeholder for the password, to fill in by hand.
 * `draftsDir` is where GrepDash looks for the task drafts the assistant prepares.
 */
export function invocation(binary: string, conn: Connection, opts: { allowWrite: boolean; draftsDir?: string }): Invocation {
  const args = ["--url", conn.url.trim() || "http://localhost:4000", "--database", conn.database.trim() || "public"];
  const tz = conn.timezone.trim();
  if (tz && tz !== "+00:00") args.push("--timezone", tz);
  if (opts.allowWrite) args.push("--allow-write", "true");
  if (opts.draftsDir) args.push("--drafts-dir", opts.draftsDir);
  const env: Record<string, string> = {};
  if (conn.username.trim()) {
    env.GREPTIMEDB_USER = conn.username.trim();
    env.GREPTIMEDB_PASSWORD = PASSWORD_PLACEHOLDER;
  }
  return { command: binary, args, env };
}

/** An argument as a shell reads it: bare when plain, else in double quotes (cmd, PowerShell and sh agree on those). */
export const shellArg = (a: string) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);

/** The Claude Code command that adds the server. */
export function claudeCommand(inv: Invocation): string {
  const env = Object.entries(inv.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  return ["claude", "mcp", "add", SERVER_NAME, ...env, "--", inv.command, ...inv.args].map(shellArg).join(" ");
}

/** The `mcpServers` entry Claude Desktop, Cursor and most editors read. */
export function jsonConfig(inv: Invocation): string {
  const entry: Record<string, unknown> = { command: inv.command, args: inv.args };
  if (Object.keys(inv.env).length) entry.env = inv.env;
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2);
}
