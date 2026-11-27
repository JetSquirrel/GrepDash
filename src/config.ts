import { Storage, signal } from "nsh";
import type { Connection } from "./greptime";

/** The local UTC offset as GreptimeDB takes it in x-greptime-timezone ("+08:00"). */
export function localOffset(): string {
  const m = -new Date().getTimezoneOffset();
  const sign = m >= 0 ? "+" : "-";
  const a = Math.abs(m);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

export const DEFAULT_CONNECTION: Connection = {
  url: "http://localhost:4000",
  database: "public",
  username: "",
  password: "",
  timezone: localOffset(),
};

const KEY = "grepdash.connection";

/** The connection every page queries through. Saved on the device, the password included only when asked. */
export const connection = signal<Connection>({ ...DEFAULT_CONNECTION });
export const rememberPassword = signal(false);

export async function loadConnection() {
  try {
    const raw = await Storage.getItem(KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as Partial<Connection> & { remember?: boolean };
    rememberPassword.set(!!saved.remember);
    connection.set({ ...DEFAULT_CONNECTION, ...saved, password: saved.remember ? (saved.password ?? "") : "" });
  } catch {
    // A broken entry: start from the defaults.
  }
}

export async function saveConnection(c: Connection, remember: boolean) {
  connection.set(c);
  rememberPassword.set(remember);
  const stored = { ...c, password: remember ? c.password : "", remember };
  try {
    await Storage.setItem(KEY, JSON.stringify(stored));
  } catch {
    // Storage full or blocked: the connection still applies for this session.
  }
}
