import { exists, mkdir, readdir, stat, unlink } from "fs/promises";
import { computed, signal } from "nsh";
import process, { run, spawn } from "process";
import { errorMessage } from "../lib/greptime";
import { install, isLocalUrl, layout, LOCAL_URL, onPath, pickRelease, RELEASES_API, start, type Child, type Installed, type Release, type Running, type Step, type Sys } from "../lib/localdb";
import { toast } from "./app";
import { activeProfile, addProfile, checkConnection, connection, profiles, saveProfile, status, useProfile } from "./connection";
import { sameServer } from "../lib/sharedDraft";
import { load, save } from "./store";

/** The system as the install steps use it: NSH's process and fs modules, and fetch. */
function realSys(): Sys {
  // Where the platform has no processes or files (the web), these throw or are null: nothing to manage then.
  const read = <T,>(f: () => T, fallback: T): T => {
    try {
      return f() ?? fallback;
    } catch {
      return fallback;
    }
  };
  return {
    platform: read(() => process.platform, "unknown"),
    arch: read(() => process.arch, "unknown"),
    dataDir: read<string | null>(() => process.dataDir, null),
    async run(cmd, args, timeoutMs) {
      const r = await run(cmd, args, { timeoutMs: timeoutMs ?? 30_000 });
      return { code: r.code ?? null, stdout: r.stdout, stderr: r.stderr };
    },
    spawn(cmd, args, cwd): Child {
      const c = spawn(cmd, args, { lines: true, cwd: cwd ?? null });
      const early: string[] = [];
      let listener: ((l: string) => void) | null = null;
      const emit = (l: string) => (listener ? listener(l) : early.push(l));
      c.on("stdout", emit);
      c.on("stderr", emit);
      const exited = new Promise<number | null>((resolve) => c.on("exit", (r) => resolve(r.code ?? null)));
      return {
        onLine(f) {
          listener = f;
          early.splice(0).forEach(f);
        },
        exited,
        kill: () => c.kill(),
      };
    },
    async fetchText(url) {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return r.text();
    },
    async healthy(url) {
      try {
        return (await fetch(`${url}/health`)).ok;
      } catch {
        return false;
      }
    },
    mkdir: async (p) => void (await mkdir(p, { recursive: true })),
    exists: (p) => exists(p),
    dirs: async (p) => (await readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name),
    size: async (p) => (await stat(p)).size,
    remove: (p) => unlink(p),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

let sys: Sys = realSys();
/** The system the install steps use (a fake in tests). */
export const currentSys = () => sys;
/** Tests replace the system with a fake. */
export function useSys(s: Sys) {
  sys = s;
}

export interface LocalDb extends Installed {
  /** Start it whenever GrepDash opens. */
  autoStart: boolean;
}

export type Phase = { kind: "idle" } | { kind: "installing"; step: Step } | { kind: "starting" } | { kind: "running"; external: boolean } | { kind: "error"; message: string };

export const localDb = signal<LocalDb | null>(null);
export const phase = signal<Phase>({ kind: "idle" });
export const localLog = signal<string[]>([]);
export const latest = signal<Release | null>(null);
export const latestError = signal<string | null>(null);
export const found = signal<{ binary: string; version: string } | null>(null);

/** Whether GrepDash can install and run programs here: a desktop with an app data directory. */
export const canManage = () => sys.dataDir != null && ["windows", "macos", "linux"].includes(sys.platform);
export const platformName = () => `${sys.platform} ${sys.arch}`;
export const installRoot = () => (sys.dataDir ? layout(sys).root : "");
export const sysPlatform = () => sys.platform;

/** The phase as the cards show it: a GreptimeDB started elsewhere is known by its answers, and gone when they stop. */
export const localPhase = computed((): Phase => {
  const p = phase();
  const here = sameServer(connection().url, LOCAL_URL);
  if (p.kind === "idle" && here && status().state === "ok") return { kind: "running", external: true };
  if (p.kind === "running" && p.external && here && status().state === "error") return { kind: "idle" };
  return p;
});

let running: Running | null = null;

function remember(d: LocalDb | null) {
  localDb.set(d);
  save("localdb", d);
}

export async function loadLocalDb() {
  const saved = await load<LocalDb>("localdb");
  if (saved && typeof saved.binary === "string") localDb.set(saved);
}

/** What there is to install, and whether a greptime is already on PATH. */
export async function lookAround() {
  if (!canManage()) return;
  if (!localDb() && !found()) found.set(await onPath(sys));
  if (latest() || localDb()) return;
  latestError.set(null);
  try {
    latest.set(pickRelease(JSON.parse(await sys.fetchText(RELEASES_API)), sys.platform, sys.arch));
  } catch (e) {
    latestError.set(errorMessage(e));
  }
}

const pushLog = (l: string) => localLog.update((xs) => [...xs.slice(-199), l]);

/** Downloads, checks and unpacks the latest release, then starts it. */
export async function installLatest() {
  const r = latest();
  if (!r) return;
  phase.set({ kind: "installing", step: { step: "download", done: 0, total: r.size } });
  try {
    const done = await install(sys, r, (step) => phase.set({ kind: "installing", step }));
    remember({ ...done, autoStart: true });
    toast("GreptimeDB installed", "success", `${done.version}, in ${installRoot()}`);
  } catch (e) {
    phase.set({ kind: "error", message: errorMessage(e) });
    return;
  }
  await startLocal();
}

/** Uses the greptime found on PATH, keeping its data with GrepDash's. */
export function useFound() {
  const f = found();
  if (!f) return;
  remember({ version: f.version, binary: f.binary, dataHome: layout(sys).data, autoStart: false });
  void startLocal();
}

/** Starts the installed GreptimeDB (or finds one already answering) and points GrepDash at it. */
export async function startLocal() {
  const d = localDb();
  if (!d || running) return;
  phase.set({ kind: "starting" });
  localLog.set([]);
  try {
    if (await sys.healthy(LOCAL_URL)) {
      phase.set({ kind: "running", external: true });
    } else {
      await sys.mkdir(d.dataHome);
      running = await start(sys, d, pushLog);
      phase.set({ kind: "running", external: false });
      void running.child.exited.then((code) => {
        running = null;
        if (phase().kind === "running") phase.set(code === 0 || code === null ? { kind: "idle" } : { kind: "error", message: `GreptimeDB stopped (exit ${code})` });
        void checkConnection();
      });
    }
  } catch (e) {
    running = null;
    phase.set({ kind: "error", message: errorMessage(e) });
    return;
  }
  connectLocal();
}

export function stopLocal() {
  running?.child.kill();
  running = null;
  phase.set({ kind: "idle" });
  void checkConnection();
}

/** Makes a connection to localhost:4000 the active one (adding it when there is none), then checks it. */
export function connectLocal() {
  if (!isLocalUrl(activeProfile().conn.url)) {
    const existing = profiles().find((p) => isLocalUrl(p.conn.url));
    if (existing) useProfile(existing.id);
    else {
      const p = addProfile();
      saveProfile({ ...p, name: "This computer" });
      useProfile(p.id);
    }
  }
  void checkConnection();
}

export function setAutoStart(on: boolean) {
  const d = localDb();
  if (d) remember({ ...d, autoStart: on });
}

/** At launch: start the installed GreptimeDB when asked to and GrepDash points at this computer. */
export async function autoStartLocal() {
  const d = localDb();
  if (!d?.autoStart || !canManage() || !isLocalUrl(connection().url)) return;
  await startLocal();
}
