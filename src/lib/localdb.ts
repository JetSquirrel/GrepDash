// A GreptimeDB on this computer, for someone who installed GrepDash without one: find the official
// release for this OS and CPU, download it, check its SHA-256, unpack it and start it standalone.
//
// Everything that touches the system goes through `Sys`, so the steps can be checked with fakes. The
// archive (about 200 MB) is far past what the app's own file API writes at once, so the download,
// checksum and unpacking use the tools every desktop has: curl, tar, and certutil, shasum or sha256sum.

export const RELEASES_API = "https://api.github.com/repos/GreptimeTeam/greptimedb/releases/latest";
export const RELEASES_PAGE = "https://github.com/GreptimeTeam/greptimedb/releases/latest";
export const INSTALL_DOCS = "https://docs.greptime.com/getting-started/installation/greptimedb-standalone";
export const LOCAL_URL = "http://localhost:4000";

/** A child process as the steps use it. */
export interface Child {
  onLine(f: (line: string) => void): void;
  /** Resolves with the exit code (null after a signal) once the child ends. */
  exited: Promise<number | null>;
  kill(): void;
}

export interface Sys {
  /** As NSH names them: windows, macos, linux; x86_64, aarch64. */
  platform: string;
  arch: string;
  /** Where the app may keep files; null where it has none (the web). */
  dataDir: string | null;
  run(cmd: string, args: string[], timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** `cwd` must lie in the app's data folder (NSH's fs.write grant). */
  spawn(cmd: string, args: string[], cwd?: string): Child;
  fetchText(url: string): Promise<string>;
  /** Whether a GreptimeDB answers /health at the URL. */
  healthy(url: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Directory names in a directory. */
  dirs(path: string): Promise<string[]>;
  size(path: string): Promise<number>;
  remove(path: string): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface Release {
  version: string;
  asset: string;
  url: string;
  sumUrl: string;
  /** Bytes. */
  size: number;
}

export const isLocalUrl = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url.trim());

/** The release's name for this OS and CPU (`linux-amd64`), or null where GreptimeDB publishes none. */
export function releaseTarget(platform: string, arch: string): string | null {
  const os = platform === "windows" ? "windows" : platform === "macos" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "x86_64" ? "amd64" : arch === "aarch64" ? "arm64" : null;
  if (!os || !cpu || (os === "windows" && cpu === "arm64")) return null;
  return `${os}-${cpu}`;
}

/** This computer's archive in a GitHub "latest release" answer. */
export function pickRelease(json: unknown, platform: string, arch: string): Release {
  const target = releaseTarget(platform, arch);
  if (!target) throw new Error(`GreptimeDB publishes no build for ${platform} on ${arch}. Try Docker instead.`);
  const r = json as { tag_name?: string; assets?: { name: string; browser_download_url: string; size: number }[] };
  const version = String(r?.tag_name ?? "");
  const name = `greptime-${target}-${version}.tar.gz`;
  const asset = r?.assets?.find((a) => a.name === name);
  const sum = r?.assets?.find((a) => a.name === name.replace(/\.tar\.gz$/, ".sha256sum"));
  if (!version || !asset) throw new Error(`The latest GreptimeDB release has no ${target} archive`);
  // The version names a folder that a shell command line later holds: plain characters only.
  if (!SAFE_NAME.test(version)) throw new Error(`Unexpected GreptimeDB release name: ${version}`);
  if (!sum) throw new Error(`The latest GreptimeDB release has no checksum for ${name}`);
  return { version, asset: name, url: asset.browser_download_url, sumUrl: sum.browser_download_url, size: asset.size };
}

/** The first SHA-256 in a tool's output: `sha256sum`'s `<hex>  file`, certutil's hex on its own line (old ones space it). */
export function parseSha256(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const hex = line.replace(/\s+/g, "").match(/^([0-9a-f]{64})/i) ?? line.match(/\b([0-9a-f]{64})\b/i);
    if (hex) return hex[1].toLowerCase();
  }
  return null;
}

const sep = (platform: string) => (platform === "windows" ? "\\" : "/");
export const join = (platform: string, ...parts: string[]) => parts.map((p, i) => (i ? p.replace(/^[\\/]+/, "") : p.replace(/[\\/]+$/, ""))).join(sep(platform));

/**
 * NSH drops all of `process.execute` when one entry is not an absolute path on the system that packages the app,
 * and `C:\…` is not one on macOS and Linux. `//./C:/…` names the same file on Windows and is absolute everywhere.
 */
const SYSTEM32 = "//./C:/Windows/System32";

/**
 * A system tool by absolute path where its place is fixed, so another program of the same name on
 * PATH (Git's GNU tar on Windows reads `C:\…` as a remote host) is never run instead.
 * nsh.json's `process.execute` grants each by this exact spelling.
 */
export function tool(platform: string, name: "curl" | "tar" | "hash" | "shell"): { cmd: string; args: string[] } {
  if (name === "shell") return platform === "windows" ? { cmd: `${SYSTEM32}/cmd.exe`, args: ["/d", "/c"] } : { cmd: "/bin/sh", args: ["-c"] };
  if (platform === "windows") {
    if (name === "hash") return { cmd: `${SYSTEM32}/certutil.exe`, args: ["-hashfile", "{file}", "SHA256"] };
    return { cmd: `${SYSTEM32}/${name}.exe`, args: [] };
  }
  if (platform === "macos") return name === "hash" ? { cmd: "/usr/bin/shasum", args: ["-a", "256", "{file}"] } : { cmd: `/usr/bin/${name}`, args: [] };
  return name === "hash" ? { cmd: "sha256sum", args: ["{file}"] } : { cmd: name, args: [] };
}

/** Where GrepDash keeps its GreptimeDB: binaries per version, and one data directory. */
export function layout(sys: Pick<Sys, "platform" | "dataDir">) {
  if (!sys.dataDir) throw new Error("This platform keeps no files for apps; install GreptimeDB yourself");
  const root = join(sys.platform, sys.dataDir, "greptimedb");
  return { root, data: join(sys.platform, root, "data") };
}

export interface Installed {
  version: string;
  binary: string;
  dataHome: string;
}

export type Step = { step: "download"; done: number; total: number } | { step: "verify" } | { step: "extract" };

export async function check(p: Promise<{ code: number | null; stdout: string; stderr: string }>, what: string): Promise<string> {
  const r = await p;
  if (r.code !== 0) throw new Error(`${what} failed${r.stderr.trim() ? `: ${r.stderr.trim().split(/\r?\n/).slice(-3).join(" ")}` : ` (exit ${r.code})`}`);
  return r.stdout;
}

/**
 * Downloads `url` to `file` with curl, reporting progress, then checks its SHA-256: a file that does
 * not match is deleted and the promise rejects.
 */
export async function downloadVerified(sys: Sys, d: { url: string; file: string; name: string; size: number; sha256: string }, onStep: (s: Step) => void = () => {}): Promise<void> {
  onStep({ step: "download", done: 0, total: d.size });
  const curl = tool(sys.platform, "curl");
  const child = sys.spawn(curl.cmd, ["-fsSL", "--retry", "3", "-o", d.file, d.url]);
  const errors: string[] = [];
  child.onLine((l) => errors.push(l));
  let finished = false;
  const progress = (async () => {
    while (!finished) {
      await sys.sleep(500);
      if (!finished) onStep({ step: "download", done: await sys.size(d.file).catch(() => 0), total: d.size });
    }
  })();
  const code = await child.exited;
  finished = true;
  await progress;
  if (code !== 0) throw new Error(`Downloading ${d.name} failed${errors.length ? `: ${errors.slice(-2).join(" ")}` : ` (curl exit ${code})`}`);
  onStep({ step: "download", done: d.size, total: d.size });

  onStep({ step: "verify" });
  const hash = tool(sys.platform, "hash");
  const actual = parseSha256(await check(sys.run(hash.cmd, hash.args.map((a) => (a === "{file}" ? d.file : a)), 180_000), "Checking the download"));
  if (actual !== d.sha256) {
    await sys.remove(d.file).catch(() => {});
    throw new Error(`The download of ${d.name} does not match its published SHA-256 (${actual ?? "none"} ≠ ${d.sha256}); it was deleted`);
  }
}

/** Downloads, checks and unpacks a release; resolves with the binary to start. The archive is removed after. */
export async function install(sys: Sys, release: Release, onStep: (s: Step) => void = () => {}): Promise<Installed> {
  const { root, data } = layout(sys);
  const dir = join(sys.platform, root, release.version);
  const archive = join(sys.platform, root, release.asset);
  await sys.mkdir(dir);
  await sys.mkdir(data);

  const expected = parseSha256(await sys.fetchText(release.sumUrl));
  if (!expected) throw new Error(`The checksum file for ${release.asset} holds no SHA-256`);

  await downloadVerified(sys, { url: release.url, file: archive, name: release.asset, size: release.size, sha256: expected }, onStep);

  onStep({ step: "extract" });
  await check(sys.run(tool(sys.platform, "tar").cmd, ["-xzf", archive, "-C", dir], 180_000), "Unpacking");
  await sys.remove(archive).catch(() => {});
  const binary = await findBinary(sys, dir);
  if (!binary) throw new Error(`No greptime binary in ${dir}`);
  return { version: release.version, binary, dataHome: data };
}

/** The greptime binary in an unpacked release: at its top, or in its one `greptime-…` folder. */
export async function findBinary(sys: Sys, dir: string): Promise<string | null> {
  const exe = sys.platform === "windows" ? "greptime.exe" : "greptime";
  const candidates = [join(sys.platform, dir, exe), ...(await sys.dirs(dir).catch(() => [])).map((d) => join(sys.platform, dir, d, exe))];
  for (const c of candidates) if (await sys.exists(c)) return c;
  return null;
}

export interface Running {
  child: Child;
  /** The last lines GreptimeDB wrote. */
  log: string[];
}

/**
 * Starts GreptimeDB standalone (HTTP on localhost:4000, its default) and resolves once /health answers.
 * Rejects with its last lines when it exits first or is not up in time.
 */
export async function start(sys: Sys, installed: Installed, onLine: (line: string) => void = () => {}, timeoutMs = 60_000): Promise<Running> {
  const log: string[] = [];
  const launch = launchCommand(sys, installed);
  const child = sys.spawn(launch.cmd, launch.args, launch.cwd);
  child.onLine((l) => {
    log.push(l);
    if (log.length > 200) log.shift();
    onLine(l);
  });
  let exit: number | null | undefined;
  void child.exited.then((c) => (exit = c));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exit !== undefined) throw new Error(`GreptimeDB stopped (exit ${exit})${tail(log)}`);
    if (await sys.healthy(LOCAL_URL)) return { child, log };
    await sys.sleep(500);
  }
  child.kill();
  throw new Error(`GreptimeDB did not answer at ${LOCAL_URL} within ${Math.round(timeoutMs / 1000)} s${tail(log)}`);
}

const SAFE_NAME = /^[\w.-]+$/;

/**
 * How to start an installed GreptimeDB. NSH grants commands only by exact name or absolute path, and
 * the copy GrepDash installed sits in a per-user folder no grant can name, so it starts through the
 * system shell (granted by path): from GrepDash's greptimedb folder, with paths relative to it, so no
 * user name or space ever reaches the command line. `exec` (sh) and the Windows job object end
 * greptime itself when it is stopped. A `greptime` on PATH starts directly.
 */
export function launchCommand(sys: Pick<Sys, "platform" | "dataDir">, installed: Installed): { cmd: string; args: string[]; cwd?: string } {
  const root = sys.dataDir ? layout(sys).root : null;
  const s = sep(sys.platform);
  const rel = (p: string) => (root && p.startsWith(root + s) ? p.slice(root.length + 1) : null);
  const bin = rel(installed.binary);
  const data = rel(installed.dataHome);
  if (!bin || !data) return { cmd: installed.binary, args: ["standalone", "start", "--data-home", installed.dataHome] };
  if (![...bin.split(s), ...data.split(s)].every((part) => SAFE_NAME.test(part))) throw new Error(`Unexpected GreptimeDB path: ${installed.binary}`);
  const shell = tool(sys.platform, "shell");
  const line = sys.platform === "windows" ? `${bin} standalone start --data-home ${data}` : `exec ./${bin} standalone start --data-home ./${data}`;
  return { cmd: shell.cmd, args: [...shell.args, line], cwd: root! };
}

const tail = (log: string[]) => (log.length ? `: ${log.slice(-3).join(" · ")}` : "");

/** A `greptime` on PATH, with its version, if there is one. */
export async function onPath(sys: Sys): Promise<{ binary: string; version: string } | null> {
  try {
    const r = await sys.run("greptime", ["--version"], 10_000);
    if (r.code !== 0) return null;
    const v = /v?(\d+\.\d+\.\d+)/.exec(r.stdout)?.[1];
    return { binary: "greptime", version: v ? `v${v}` : "unknown" };
  } catch {
    return null;
  }
}

/** Other ways to get a GreptimeDB, as commands to copy. */
export function manualSteps(platform: string): { title: string; text: string }[] {
  // A named volume reads the same in cmd, PowerShell and a Unix shell.
  const docker =
    "docker run -p 127.0.0.1:4000-4003:4000-4003 -v greptimedb_data:/greptimedb_data --name greptime --rm greptime/greptimedb:latest standalone start --http-addr 0.0.0.0:4000 --rpc-bind-addr 0.0.0.0:4001 --mysql-addr 0.0.0.0:4002 --postgres-addr 0.0.0.0:4003";
  const steps = [{ title: "With Docker", text: docker }];
  if (platform !== "windows") steps.push({ title: "With GreptimeDB's install script", text: "curl -fsSL https://raw.githubusercontent.com/greptimeteam/greptimedb/main/scripts/install.sh | sh\n./greptime standalone start" });
  return steps;
}
