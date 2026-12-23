import { expect, test } from "nsh/test";
import type { Child, Sys } from "./localdb";
import { claudeCommand, installMcp, invocation, jsonConfig, mcpLayout, mcpTarget, pickMcpRelease, sumFor } from "./mcpsetup";

const HASH = "9f2c1e1d7a0b0c3c6a3e3f7f4b9e0e1c2d3a4b5c6d7e8f9011223344556677aa";
const OTHER = "1111111111111111111111111111111111111111111111111111111111111111";
const ASSETS = (version: string) => ({
  assets: [
    ...["windows-x86_64.zip", "linux-x86_64.tar.gz", "macos-arm64.zip"].map((t) => ({ name: `GrepDash-${version}-${t}`, browser_download_url: `https://dl/GrepDash-${version}-${t}`, size: 40e6 })),
    ...["windows-x86_64", "linux-x86_64", "macos-arm64"].map((t) => ({ name: `grepdash-mcp-${version}-${t}.tar.gz`, browser_download_url: `https://dl/grepdash-mcp-${version}-${t}.tar.gz`, size: 38e6 })),
    { name: "SHA256SUMS", browser_download_url: "https://dl/SHA256SUMS", size: 600 },
  ],
});
const SUMS = `${OTHER}  GrepDash-0.2.0-windows-x86_64.zip\n${HASH}  grepdash-mcp-0.2.0-windows-x86_64.tar.gz\n${OTHER}  grepdash-mcp-0.2.0-linux-x86_64.tar.gz\n`;
const CONN = { url: "http://localhost:4000", database: "public", username: "", password: "secret", timezone: "+00:00" };

test("the MCP server for each computer, and a release without one", () => {
  expect(mcpTarget("windows", "x86_64")).toBe("windows-x86_64");
  expect(mcpTarget("macos", "aarch64")).toBe("macos-arm64");
  expect(mcpTarget("linux", "x86_64")).toBe("linux-x86_64");
  expect(mcpTarget("linux", "aarch64")).toBe(null);
  const r = pickMcpRelease(ASSETS("0.2.0"), "0.2.0", "macos", "aarch64");
  expect(r.asset).toBe("grepdash-mcp-0.2.0-macos-arm64.tar.gz");
  expect(r.url).toBe("https://dl/grepdash-mcp-0.2.0-macos-arm64.tar.gz");
  expect(r.sumsUrl).toBe("https://dl/SHA256SUMS");
  // 0.1.0 shipped only the app.
  const old = { assets: ASSETS("0.1.0").assets.filter((a) => !a.name.startsWith("grepdash-mcp")) };
  expect(() => pickMcpRelease(old, "0.1.0", "windows", "x86_64")).toThrow("The GrepDash 0.1.0 release has no MCP server for windows-x86_64. Releases after 0.1.0 include one.");
  expect(() => pickMcpRelease(ASSETS("0.2.0"), "0.2.0", "linux", "aarch64")).toThrow("GrepDash publishes no MCP server for linux on aarch64. Run it from source with Bun instead.");
  expect(sumFor(SUMS, "grepdash-mcp-0.2.0-windows-x86_64.tar.gz")).toBe(HASH);
  expect(sumFor(`${HASH} *grepdash-mcp-0.2.0-linux-x86_64.tar.gz`, "grepdash-mcp-0.2.0-linux-x86_64.tar.gz")).toBe(HASH);
  expect(sumFor(SUMS, "missing.tar.gz")).toBe(null);
});

function fake(o: { hash?: string; inUse?: boolean; platform?: string } = {}) {
  const calls: string[] = [];
  const files = new Set<string>();
  const platform = o.platform ?? "windows";
  const sys: Sys = {
    platform,
    arch: "x86_64",
    dataDir: platform === "windows" ? "C:\\Users\\Jo Ann\\AppData\\Roaming\\grepdash" : "/home/jo/.local/share/grepdash",
    async run(cmd, args) {
      calls.push([cmd, ...args].join(" "));
      if (cmd.includes("certutil")) return { code: 0, stdout: `SHA256 hash:\n${o.hash ?? HASH}\nCertUtil: done`, stderr: "" };
      if (cmd.includes("tar")) {
        files.add(mcpLayout(sys).binary);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: `${o.hash ?? HASH}  file`, stderr: "" };
    },
    spawn(cmd, args): Child {
      calls.push([cmd, ...args].join(" "));
      return { onLine: () => {}, exited: Promise.resolve(0), kill: () => {} };
    },
    async fetchText(url) {
      calls.push(`fetch ${url}`);
      return SUMS;
    },
    healthy: async () => false,
    mkdir: async (p) => void calls.push(`mkdir ${p}`),
    exists: async (p) => files.has(p),
    dirs: async () => [],
    size: async () => 38e6,
    async remove(p) {
      if (o.inUse && p.endsWith(".exe")) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      files.delete(p);
      calls.push(`rm ${p}`);
    },
    sleep: async () => {},
  };
  return { sys, calls, files };
}

test("installs the MCP server into the app's data folder after checking its SHA-256", async () => {
  const { sys, calls } = fake();
  const release = pickMcpRelease(ASSETS("0.2.0"), "0.2.0", "windows", "x86_64");
  const steps: string[] = [];
  const done = await installMcp(sys, release, (s) => steps.push(s.step));
  const dir = "C:\\Users\\Jo Ann\\AppData\\Roaming\\grepdash\\mcp";
  expect(done).toEqual({ version: "0.2.0", binary: `${dir}\\grepdash-mcp.exe` });
  expect(calls).toEqual([
    `mkdir ${dir}`,
    "fetch https://dl/SHA256SUMS",
    `//./C:/Windows/System32/curl.exe -fsSL --retry 3 -o ${dir}\\grepdash-mcp-0.2.0-windows-x86_64.tar.gz https://dl/grepdash-mcp-0.2.0-windows-x86_64.tar.gz`,
    `//./C:/Windows/System32/certutil.exe -hashfile ${dir}\\grepdash-mcp-0.2.0-windows-x86_64.tar.gz SHA256`,
    `//./C:/Windows/System32/tar.exe -xzf ${dir}\\grepdash-mcp-0.2.0-windows-x86_64.tar.gz -C ${dir}`,
    `rm ${dir}\\grepdash-mcp-0.2.0-windows-x86_64.tar.gz`,
  ]);
  expect([...new Set(steps)]).toEqual(["download", "verify", "extract"]);
});

test("a download that does not match is deleted, and a copy in use is left alone", async () => {
  const release = pickMcpRelease(ASSETS("0.2.0"), "0.2.0", "windows", "x86_64");
  const bad = fake({ hash: OTHER });
  let err = "";
  await installMcp(bad.sys, release).catch((e) => (err = String(e)));
  expect(err).toContain("does not match its published SHA-256");
  expect(bad.calls.some((c) => c.startsWith("//./C:/Windows/System32/tar.exe"))).toBe(false);

  const busy = fake({ inUse: true });
  busy.files.add(mcpLayout(busy.sys).binary);
  await installMcp(busy.sys, release).catch((e) => (err = String(e)));
  expect(err).toContain("The MCP server is in use: quit the assistants that run it, then try again");
  expect(busy.files.has(mcpLayout(busy.sys).binary)).toBe(true);
  expect(busy.calls.some((c) => c.startsWith("//./C:/Windows/System32/tar.exe"))).toBe(false);
});

test("the setup an assistant needs, without the password", () => {
  const bin = "C:\\Users\\Jo Ann\\AppData\\Roaming\\grepdash\\mcp\\grepdash-mcp.exe";
  const plain = invocation(bin, CONN, { allowWrite: false });
  expect(claudeCommand(plain)).toBe(`claude mcp add grepdash -- "${bin}" --url http://localhost:4000 --database public`);
  expect(JSON.parse(jsonConfig(plain))).toEqual({ mcpServers: { grepdash: { command: bin, args: ["--url", "http://localhost:4000", "--database", "public"] } } });

  const drafts = invocation(bin, CONN, { allowWrite: false, draftsDir: "/Users/jo/Library/Application Support/grepdash/drafts" });
  expect(claudeCommand(drafts).endsWith('--drafts-dir "/Users/jo/Library/Application Support/grepdash/drafts"')).toBe(true);

  const auth = invocation("/home/jo/.local/share/grepdash/mcp/grepdash-mcp", { ...CONN, url: "https://db.example.com", database: "prod", username: "ops", timezone: "Asia/Shanghai" }, { allowWrite: true });
  expect(claudeCommand(auth)).toBe(
    'claude mcp add grepdash -e GREPTIMEDB_USER=ops -e "GREPTIMEDB_PASSWORD=<password>" -- /home/jo/.local/share/grepdash/mcp/grepdash-mcp --url https://db.example.com --database prod --timezone Asia/Shanghai --allow-write true',
  );
  const json = jsonConfig(auth);
  expect(JSON.parse(json).mcpServers.grepdash.env).toEqual({ GREPTIMEDB_USER: "ops", GREPTIMEDB_PASSWORD: "<password>" });
  expect(json.includes("secret")).toBe(false);
  expect(claudeCommand(auth).includes("secret")).toBe(false);
});
