/** Runs each system program the installers use, once, and shows how it went: for `Programs.test.tsx`. */
import { Text, View, mount, signal } from "nsh";
import process, { run } from "process";
import { parseSha256, tool } from "./src/lib/localdb";

const results = signal<string[]>([]);
// The checksum tool needs a file: one every system has.
const file = process.platform === "windows" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";

async function attempt(name: "shell" | "curl" | "tar" | "hash", more: string[], works: (stdout: string) => boolean): Promise<string> {
  try {
    const t = tool(process.platform, name);
    const r = await run(t.cmd, [...t.args.map((a) => (a === "{file}" ? file : a)), ...more], { timeoutMs: 30_000 });
    return `${name}: ${r.code === 0 && works(r.stdout) ? "ok" : `exit ${r.code} ${r.stdout}${r.stderr}`}`;
  } catch (e) {
    // Headless apps have no data folder, where programs run. NSH looks at the grant before it looks for the folder.
    if (process.dataDir == null && String(e).includes("no app data directory")) return `${name}: granted`;
    return `${name}: ${e}`;
  }
}

void (async () => {
  results.set([
    await attempt("shell", ["echo hi"], (out) => out.trim() === "hi"),
    await attempt("curl", ["--version"], (out) => out.startsWith("curl ")),
    await attempt("tar", ["--version"], (out) => out.includes("tar")),
    await attempt("hash", [], (out) => parseSha256(out) !== null),
    "done",
  ]);
})();

mount(() => <View>{results().map((r) => <Text>{r}</Text>)}</View>);
