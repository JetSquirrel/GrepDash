import { computed, signal } from "nsh";
import { databases, errorMessage, GreptimeError, health, type Connection } from "../lib/greptime";
import { latest } from "../lib/latest";
import { load, save } from "./store";

/** The local UTC offset as GreptimeDB takes it in x-greptime-timezone ("+08:00"). */
export function localOffset(): string {
  const m = -new Date().getTimezoneOffset();
  const a = Math.abs(m);
  return `${m >= 0 ? "+" : "-"}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

export interface Profile {
  id: string;
  name: string;
  conn: Connection;
  /** The password is kept on the device only when asked. */
  remember: boolean;
}

export const DEFAULT_CONNECTION: Connection = { url: "http://localhost:4000", database: "public", username: "", password: "", timezone: localOffset() };

const newId = () => Math.random().toString(36).slice(2, 10);

export const profiles = signal<Profile[]>([{ id: "local", name: "Local", conn: { ...DEFAULT_CONNECTION }, remember: false }]);
export const activeId = signal("local");
export const activeProfile = computed(() => profiles().find((p) => p.id === activeId()) ?? profiles()[0]);
/** The connection every page queries through. */
export const connection = computed(() => activeProfile().conn);

interface Saved {
  profiles: Profile[];
  active: string;
}

function persist() {
  save("connections", {
    profiles: profiles().map((p) => ({ ...p, conn: { ...p.conn, password: p.remember ? p.conn.password : "" } })),
    active: activeId(),
  } satisfies Saved);
}

export async function loadConnections() {
  const saved = await load<Saved & { url?: string }>("connections");
  if (saved?.profiles?.length) {
    profiles.set(saved.profiles.map((p) => ({ ...p, conn: { ...DEFAULT_CONNECTION, ...p.conn } })));
    activeId.set(saved.profiles.some((p) => p.id === saved.active) ? saved.active : saved.profiles[0].id);
    return;
  }
  // The single connection GrepDash 0.1 kept.
  const old = await load<Partial<Connection> & { remember?: boolean }>("connection");
  if (old) profiles.set([{ id: "local", name: "Local", conn: { ...DEFAULT_CONNECTION, ...old, password: old.remember ? (old.password ?? "") : "" }, remember: !!old.remember }]);
}

export function saveProfile(p: Profile) {
  profiles.update((ps) => (ps.some((x) => x.id === p.id) ? ps.map((x) => (x.id === p.id ? p : x)) : [...ps, p]));
  persist();
}

export function addProfile(): Profile {
  const p: Profile = { id: newId(), name: `Connection ${profiles().length + 1}`, conn: { ...DEFAULT_CONNECTION }, remember: false };
  saveProfile(p);
  return p;
}

export function removeProfile(id: string) {
  if (profiles().length <= 1) return;
  profiles.update((ps) => ps.filter((p) => p.id !== id));
  if (activeId() === id) activeId.set(profiles()[0].id);
  persist();
  void checkConnection();
}

export function useProfile(id: string) {
  activeId.set(id);
  persist();
  void checkConnection();
}

export function setDatabase(db: string) {
  const p = activeProfile();
  saveProfile({ ...p, conn: { ...p.conn, database: db } });
  dbVersion.update((n) => n + 1);
}

/** Bumped when the database changes: pages that list its tables load again. */
export const dbVersion = signal(0);

export type Status = { state: "checking" } | { state: "ok"; version: string } | { state: "error"; message: string; refused: boolean };
export const status = signal<Status>({ state: "checking" });
export const databaseList = signal<string[]>([]);

const beginCheck = latest();

export async function checkConnection() {
  const current = beginCheck();
  const c = connection();
  status.set({ state: "checking" });
  try {
    const version = await health(c);
    if (!current()) return;
    status.set({ state: "ok", version });
    const found = await databases(c).catch(() => []);
    if (current()) databaseList.set(found);
  } catch (e) {
    if (!current()) return;
    // `refused`: it answers, but not to this user. Asking again would only repeat the wrong password.
    status.set({ state: "error", message: errorMessage(e), refused: e instanceof GreptimeError && (e.status === 401 || e.status === 403) });
    databaseList.set([]);
  }
}

/** While the server does not answer, asks again every few seconds; once it does, the open page loads again. */
export function watchConnection(every = 3000) {
  const look = async () => {
    const s = status();
    const c = connection();
    if (s.state === "error" && !s.refused) {
      const up = await health(c).then(() => true, () => false);
      if (up && status() === s && connection() === c) {
        await checkConnection();
        dbVersion.update((n) => n + 1);
      }
    }
    setTimeout(() => void look(), every);
  };
  setTimeout(() => void look(), every);
}
