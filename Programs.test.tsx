import { expect, open, test } from "nsh/test";
import process from "process";

// The programs the installers use, under nsh.json's grants: the fake systems in src/lib/*.test.ts never meet them.
// Headless, this checks that NSH grants them; with `--target windows`, `macos` or `linux` it runs them.
test("nsh.json lets the installers run this system's shell, curl, tar and checksum tool", async () => {
  const app = await open("./ProgramsFixture.tsx", { platform: process.platform as "windows" | "macos" | "linux" });
  await app.waitFor("text:done", { timeout: 60_000 });
  const lines = app.texts();
  const how = lines[0] === "shell: granted" ? "granted" : "ok";
  expect(lines).toEqual([`shell: ${how}`, `curl: ${how}`, `tar: ${how}`, `hash: ${how}`, "done"]);
}, 90_000);
