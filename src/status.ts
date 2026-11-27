import { signal } from "nsh";
import { connection } from "./config";
import { health } from "./greptime";

export type Status = { state: "checking" } | { state: "ok"; version: string } | { state: "error"; message: string };

export const status = signal<Status>({ state: "checking" });

export async function checkConnection() {
  status.set({ state: "checking" });
  try {
    status.set({ state: "ok", version: await health(connection()) });
  } catch (e) {
    status.set({ state: "error", message: e instanceof Error ? e.message : String(e) });
  }
}
