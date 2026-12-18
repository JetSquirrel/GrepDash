import { expect, test } from "nsh/test";
import { findBinary, install, isLocalUrl, launchCommand, manualSteps, onPath, parseSha256, pickRelease, releaseTarget, start, type Child, type Sys } from "./localdb";

const HASH = "286f28cf1ded01c16332f71202e065d1d52fcd3520c47f667103c81b222a595a";

const RELEASE_JSON = {
  tag_name: "v1.3.2",
  assets: ["windows-amd64", "linux-amd64", "linux-arm64", "darwin-arm64", "darwin-amd64"].flatMap((t) => [
    { name: `greptime-${t}-v1.3.2.tar.gz`, browser_download_url: `https://github.com/dl/greptime-${t}-v1.3.2.tar.gz`, size: 203_809_403 },
    { name: `greptime-${t}-v1.3.2.sha256sum`, browser_download_url: `https://github.com/dl/greptime-${t}-v1.3.2.sha256sum`, size: 66 },
  ]),
};

interface Fake extends Sys {
  calls: string[];
  files: Set<string>;
}

/** A computer whose tools answer as told; it records every command. */
function fake(o: { platform?: string; arch?: string; hash?: string; curlExit?: number; healthyAfter?: number; serverExit?: number; onPath?: string } = {}): Fake {
  const calls: string[] = [];
  const files = new Set<string>();
  let polls = 0;
  const child = (exit: Promise<number | null>, lines: string[] = []): Child => ({
    onLine: (f) => lines.forEach(f),
    exited: exit,
    kill: () => calls.push("kill"),
  });
  return {
    calls,
    files,
    platform: o.platform ?? "windows",
    arch: o.arch ?? "x86_64",
    dataDir: o.platform === "linux" ? "/home/u/.local/share/grepdash" : "C:\\Users\\u\\AppData\\Roaming\\grepdash",
    async run(cmd, args) {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "greptime") {
        if (!o.onPath) throw Object.assign(new Error("not found"), { code: "ENOENT" });
        return { code: 0, stdout: o.onPath, stderr: "" };
      }
      if (/certutil|sha256sum|shasum/.test(cmd)) {
        const file = args.find((a) => a.endsWith(".tar.gz"))!;
        return { code: 0, stdout: cmd.includes("certutil") ? `SHA256 hash of ${file}:\n${(o.hash ?? HASH).toUpperCase()}\nCertUtil: -hashfile command completed successfully.` : `${o.hash ?? HASH}  ${file}`, stderr: "" };
      }
      if (/tar/.test(cmd)) {
        const dir = args[args.indexOf("-C") + 1];
        const sub = o.platform === "linux" ? `${dir}/greptime-linux-amd64-v1.3.2` : `${dir}\\greptime-windows-amd64-v1.3.2`;
        files.add(o.platform === "linux" ? `${sub}/greptime` : `${sub}\\greptime.exe`);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    spawn(cmd, args, cwd) {
      calls.push([cmd, ...args].join(" ") + (cwd ? ` (in ${cwd})` : ""));
      if (/curl/.test(cmd)) return child(Promise.resolve(o.curlExit ?? 0), o.curlExit ? ["curl: (22) The requested URL returned error: 404"] : []);
      return child(o.serverExit !== undefined ? Promise.resolve(o.serverExit) : new Promise(() => {}), ["INFO greptime: Starting standalone", "ERROR address in use"]);
    },
    async fetchText(url) {
      calls.push(`fetch ${url}`);
      return `${HASH}\n`;
    },
    async healthy() {
      return ++polls > (o.healthyAfter ?? 0);
    },
    async mkdir(p) {
      calls.push(`mkdir ${p}`);
    },
    exists: async (p) => files.has(p),
    dirs: async (p) => [...files].filter((f) => f.startsWith(p)).map((f) => f.slice(p.length + 1).split(/[\\/]/)[0]).filter((d) => !/greptime(\.exe)?$/.test(d)),
    size: async () => 100_000_000,
    async remove(p) {
      calls.push(`rm ${p}`);
    },
    sleep: async () => {},
  };
}

test("each computer's release, and where there is none", () => {
  expect(releaseTarget("windows", "x86_64")).toBe("windows-amd64");
  expect(releaseTarget("macos", "aarch64")).toBe("darwin-arm64");
  expect(releaseTarget("linux", "aarch64")).toBe("linux-arm64");
  expect(releaseTarget("windows", "aarch64")).toBe(null);
  expect(releaseTarget("ios", "aarch64")).toBe(null);
  const r = pickRelease(RELEASE_JSON, "macos", "aarch64");
  expect(r).toEqual({
    version: "v1.3.2",
    asset: "greptime-darwin-arm64-v1.3.2.tar.gz",
    url: "https://github.com/dl/greptime-darwin-arm64-v1.3.2.tar.gz",
    sumUrl: "https://github.com/dl/greptime-darwin-arm64-v1.3.2.sha256sum",
    size: 203_809_403,
  });
  expect(() => pickRelease(RELEASE_JSON, "windows", "aarch64")).toThrow(/no build for windows on aarch64/);
  expect(() => pickRelease({ tag_name: "v9", assets: [] }, "linux", "x86_64")).toThrow(/no linux-amd64 archive/);
});

test("SHA-256 is read from certutil, sha256sum and shasum, and checksum files", () => {
  expect(parseSha256(`${HASH.toUpperCase()}\n`)).toBe(HASH);
  expect(parseSha256(`SHA256 hash of x.tar.gz:\n${HASH}\nCertUtil: -hashfile command completed successfully.`)).toBe(HASH);
  expect(parseSha256(`SHA256 hash of file x:\n${HASH.match(/../g)!.join(" ")}\n`)).toBe(HASH);
  expect(parseSha256(`${HASH}  greptime.tar.gz`)).toBe(HASH);
  expect(parseSha256("nothing here")).toBe(null);
});

test("local URLs", () => {
  expect(isLocalUrl("http://localhost:4000")).toBe(true);
  expect(isLocalUrl("http://127.0.0.1:4000/")).toBe(true);
  expect(isLocalUrl("https://db.example.com:4000")).toBe(false);
  expect(isLocalUrl("http://localhost.example.com")).toBe(false);
});

test("Windows: downloads with System32's curl, checks with certutil, unpacks with its tar, and finds greptime.exe", async () => {
  const sys = fake();
  const steps: string[] = [];
  const r = pickRelease(RELEASE_JSON, "windows", "x86_64");
  const done = await install(sys, r, (s) => steps.push(s.step));
  const root = "C:\\Users\\u\\AppData\\Roaming\\grepdash\\greptimedb";
  const archive = `${root}\\greptime-windows-amd64-v1.3.2.tar.gz`;
  expect(done).toEqual({ version: "v1.3.2", binary: `${root}\\v1.3.2\\greptime-windows-amd64-v1.3.2\\greptime.exe`, dataHome: `${root}\\data` });
  expect(sys.calls).toEqual([
    `mkdir ${root}\\v1.3.2`,
    `mkdir ${root}\\data`,
    `fetch ${r.sumUrl}`,
    `//./C:/Windows/System32/curl.exe -fsSL --retry 3 -o ${archive} ${r.url}`,
    `//./C:/Windows/System32/certutil.exe -hashfile ${archive} SHA256`,
    `//./C:/Windows/System32/tar.exe -xzf ${archive} -C ${root}\\v1.3.2`,
    `rm ${archive}`,
  ]);
  expect(steps[0]).toBe("download");
  expect(steps.slice(-2)).toEqual(["verify", "extract"]);
});

test("Linux uses curl, sha256sum and tar from PATH", async () => {
  const sys = fake({ platform: "linux" });
  const done = await install(sys, pickRelease(RELEASE_JSON, "linux", "x86_64"));
  expect(done.binary).toBe("/home/u/.local/share/grepdash/greptimedb/v1.3.2/greptime-linux-amd64-v1.3.2/greptime");
  expect(sys.calls.filter((c) => /^(curl|sha256sum|tar) /.test(c)).map((c) => c.split(" ")[0])).toEqual(["curl", "sha256sum", "tar"]);
});

test("a download that does not match its SHA-256 is deleted and nothing is unpacked", async () => {
  const sys = fake({ hash: "0".repeat(64) });
  let error = "";
  await install(sys, pickRelease(RELEASE_JSON, "windows", "x86_64")).catch((e) => (error = e.message));
  expect(error).toMatch(/does not match its published SHA-256/);
  expect(sys.calls.some((c) => c.startsWith("rm "))).toBe(true);
  expect(sys.calls.some((c) => c.includes("tar.exe"))).toBe(false);
});

test("a failed download says what curl said", async () => {
  const sys = fake({ curlExit: 22 });
  let error = "";
  await install(sys, pickRelease(RELEASE_JSON, "windows", "x86_64")).catch((e) => (error = e.message));
  expect(error).toBe("Downloading greptime-windows-amd64-v1.3.2.tar.gz failed: curl: (22) The requested URL returned error: 404");
});

test("an installed copy starts through the shell with relative paths; one on PATH starts directly", () => {
  const winRoot = "C:\\Users\\Jo Ann\\AppData\\Roaming\\grepdash\\greptimedb";
  const win = { platform: "windows", dataDir: "C:\\Users\\Jo Ann\\AppData\\Roaming\\grepdash" };
  expect(launchCommand(win, { version: "v1.3.2", binary: `${winRoot}\\v1.3.2\\greptime-windows-amd64-v1.3.2\\greptime.exe`, dataHome: `${winRoot}\\data` })).toEqual({
    cmd: "//./C:/Windows/System32/cmd.exe",
    args: ["/d", "/c", "v1.3.2\\greptime-windows-amd64-v1.3.2\\greptime.exe standalone start --data-home data"],
    cwd: winRoot,
  });
  const mac = { platform: "macos", dataDir: "/Users/jo/Library/Application Support/grepdash" };
  const macRoot = `${mac.dataDir}/greptimedb`;
  expect(launchCommand(mac, { version: "v1.3.2", binary: `${macRoot}/v1.3.2/greptime-darwin-arm64-v1.3.2/greptime`, dataHome: `${macRoot}/data` })).toEqual({
    cmd: "/bin/sh",
    args: ["-c", "exec ./v1.3.2/greptime-darwin-arm64-v1.3.2/greptime standalone start --data-home ./data"],
    cwd: macRoot,
  });
  expect(launchCommand(mac, { version: "v1.3.2", binary: "greptime", dataHome: `${macRoot}/data` })).toEqual({
    cmd: "greptime",
    args: ["standalone", "start", "--data-home", `${macRoot}/data`],
  });
  expect(() => launchCommand(mac, { version: "x", binary: `${macRoot}/v1;rm -rf ~/greptime`, dataHome: `${macRoot}/data` })).toThrow(/Unexpected GreptimeDB path/);
  expect(() => pickRelease({ ...RELEASE_JSON, tag_name: "v1&calc" }, "linux", "x86_64")).toThrow();
});

test("starting waits for /health, and a server that exits first reports its last lines", async () => {
  const installed = { version: "v1.3.2", binary: "C:\\g\\greptime.exe", dataHome: "C:\\g\\data" };
  const sys = fake({ healthyAfter: 3 });
  const lines: string[] = [];
  const r = await start(sys, installed, (l) => lines.push(l));
  expect(sys.calls).toEqual(["C:\\g\\greptime.exe standalone start --data-home C:\\g\\data"]);
  expect(r.log).toEqual(["INFO greptime: Starting standalone", "ERROR address in use"]);
  expect(lines.length).toBe(2);

  let error = "";
  await start(fake({ healthyAfter: 99, serverExit: 1 }), installed).catch((e) => (error = e.message));
  expect(error).toBe("GreptimeDB stopped (exit 1): INFO greptime: Starting standalone · ERROR address in use");

  const slow = fake({ healthyAfter: Infinity });
  await start(slow, installed, () => {}, 0).catch((e) => (error = e.message));
  expect(error).toMatch(/did not answer at http:\/\/localhost:4000/);
});

test("a greptime on PATH is found with its version; manual steps always offer Docker", async () => {
  expect(await onPath(fake({ onPath: "greptimedb\nbranch: main\nversion: 1.3.2\n" }))).toEqual({ binary: "greptime", version: "v1.3.2" });
  expect(await onPath(fake())).toBe(null);
  expect(manualSteps("windows").map((s) => s.title)).toEqual(["With Docker"]);
  expect(manualSteps("macos").map((s) => s.title)).toEqual(["With Docker", "With GreptimeDB's install script"]);
  expect(await findBinary(fake(), "C:\\nowhere")).toBe(null);
});
