import { appInfo, signal } from "nsh";
import { errorMessage } from "../lib/greptime";
import type { Step } from "../lib/localdb";
import { installMcp, mcpLayout, mcpTarget, pickMcpRelease, releaseApi, type McpInstalled } from "../lib/mcpsetup";
import { toast } from "./app";
import { canManage, currentSys } from "./localdb";
import { load, save } from "./store";

export type McpPhase = { kind: "idle" } | { kind: "installing"; step: Step } | { kind: "error"; message: string };

export const mcpInstalled = signal<McpInstalled | null>(null);
export const mcpPhase = signal<McpPhase>({ kind: "idle" });
export const mcpAllowWrite = signal(false);

/** Whether this computer can get the MCP server from a release: a desktop GrepDash builds one for. */
export const canInstallMcp = () => canManage() && mcpTarget(currentSys().platform, currentSys().arch) != null;
export const appVersion = () => appInfo().version ?? "";

/** The copy recorded earlier, if its file is still there. */
export async function loadMcp() {
  const saved = await load<McpInstalled>("mcp");
  if (!saved || typeof saved.binary !== "string") return;
  if (await currentSys().exists(saved.binary).catch(() => false)) mcpInstalled.set(saved);
  else save("mcp", null);
}

/** Downloads the MCP server of this app's version, checks it and unpacks it into the app's data folder. */
export async function installMcpServer() {
  const sys = currentSys();
  const version = appVersion();
  mcpPhase.set({ kind: "installing", step: { step: "download", done: 0, total: 0 } });
  try {
    if (!version) throw new Error("This build of GrepDash has no version to match a release");
    const release = pickMcpRelease(JSON.parse(await sys.fetchText(releaseApi(version))), version, sys.platform, sys.arch);
    const done = await installMcp(sys, release, (step) => mcpPhase.set({ kind: "installing", step }));
    mcpInstalled.set(done);
    save("mcp", done);
    mcpPhase.set({ kind: "idle" });
    toast("MCP server installed", "success", done.binary);
  } catch (e) {
    const msg = errorMessage(e);
    // GitHub answers 404 for a version it has no release of (a development build, say).
    mcpPhase.set({ kind: "error", message: /HTTP 404/.test(msg) ? `GitHub has no GrepDash ${version} release to take the MCP server from.` : msg });
  }
}

/** Where the server goes: shown before it is installed. */
export const mcpPath = () => (currentSys().dataDir ? mcpLayout(currentSys()).binary : "");
