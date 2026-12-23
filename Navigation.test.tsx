// Regression tests for the sidebar "can't click" bad case (December 2026).
//
// In the macOS dev host (`nsh run`, nsh 0.8.1), right after a fresh launch with GreptimeDB unreachable:
//  - clicks on sidebar rows (role="tab") reached the row, or its label or icon, but no page opened;
//  - the title said "Settings" while the highlight stayed on "Dashboards";
//  - the status drew "Disconnected" over "Connecting…".
// After any hot reload the same code worked.
//
// What these tests can and cannot see: the test driver presses "the nearest view around it that hears
// presses", so it never lands on a child the way a real AppKit click can, and the dev-host freeze itself
// did not reproduce here, headless or with `--target macos`. They pin down every symptom from the bad case
// so the app's side of it stays correct. Run them on the real host too:
//   nsh test Navigation.test.tsx --target macos
import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

const size = { width: 1400, height: 900 };
/** As in the bad case: macOS (a mouse to hover with), and no response listed for any request, so every call to GreptimeDB fails as with nothing on :4000. */
const unreachable = { platform: "macos" as const, network: {} };

const OBSERVE = ["dashboards", "metrics", "logs", "traces", "sessions", "alerts"] as const;
const TOOLS = ["tasks", "data"] as const;
const ROWS = [...OBSERVE, ...TOOLS, "settings"] as const;
type Row = (typeof ROWS)[number];

/** The page shown, the selected row and the highlighted row all name `id`, and no other row is selected or highlighted. */
function expectOn(app: App, id: Row) {
  expect(app.shows(`id:page-${id}`)).toBe(true);
  for (const row of ROWS) {
    const selected = app.accessibility(`id:nav-${row}`)?.selected ?? false;
    const highlighted = Boolean(app.viewStyle(`id:nav-${row}`)?.backgroundColor);
    expect({ row, selected, highlighted }).toEqual({ row, selected: row === id, highlighted: row === id });
  }
}

async function go(app: App, id: Row, position?: { x: number; y: number }) {
  await app.press(`id:nav-${id}`, position ? { position } : null);
  await app.waitFor(`id:page-${id}`);
  expectOn(app, id);
}

test("bad case: the sidebar navigates while GreptimeDB is unreachable, and the highlight follows the page", async () => {
  const app = await open("./App.tsx", { ...unreachable, ...size });
  await app.waitFor("text:Disconnected");
  expectOn(app, "dashboards");
  for (const id of ["metrics", "logs", "traces", "sessions", "alerts", "tasks", "data", "settings", "dashboards"] as const) await go(app, id);
});

test("bad case: after the status opens Settings, the sidebar still navigates and Settings is the only row highlighted", async () => {
  const app = await open("./App.tsx", { ...unreachable, ...size });
  await app.waitFor("text:Disconnected");
  await app.hover("id:status");
  await app.press("id:status");
  await app.waitFor("id:page-settings");
  expectOn(app, "settings");
  await go(app, "metrics");
  await go(app, "data");
});

test("bad case: the status shows one state at a time, never Disconnected and Connecting… together", async () => {
  const app = await open("./App.tsx", { ...unreachable, ...size });
  await app.waitFor("text:Disconnected");
  const states = () => app.texts().filter((t) => t === "Disconnected" || t === "Connecting…");
  expect(states()).toEqual(["Disconnected"]);
  // A retry from Settings goes back through Connecting… and must end on a single Disconnected again.
  await app.press("id:status");
  await app.waitFor("id:page-settings");
  await app.waitUntil(() => states().length === 1 && states()[0] === "Disconnected");
  await go(app, "logs");
  expect(states()).toEqual(["Disconnected"]);
});

test("bad case: a press on a row's icon, its label or its empty end opens the page", async () => {
  const app = await open("./App.tsx", { ...unreachable, ...size });
  await app.waitFor("text:Disconnected");
  const row = app.layout("id:nav-metrics")!;
  const middleY = row.height / 2;
  await go(app, "metrics", { x: 18, y: middleY }); // the icon
  await go(app, "logs", { x: 60, y: middleY }); // the label
  await go(app, "traces", { x: row.width - 8, y: middleY }); // past the label, the row's own padding
  await go(app, "data", { x: 18, y: middleY });
});

test("bad case: rows still navigate after the window crosses the sidebar's collapse width and back", async () => {
  const app = await open("./App.tsx", { ...unreachable, width: 800, height: 700 });
  await app.waitFor("id:sidebar");
  await go(app, "metrics"); // collapsed: icons only
  await app.setViewport(size.width, size.height);
  await app.waitFor("text:Start a task");
  await go(app, "logs"); // expanded
  await go(app, "data");
  await app.setViewport(800, 700);
  await go(app, "dashboards"); // collapsed again
});
