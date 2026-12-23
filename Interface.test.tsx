import { expect, open, test } from "nsh/test";

const size = { width: 1400, height: 1000 };
const FILE = `interface {
  home  = "dashboard:service-overview"
  theme = { primary = "#ff0000", sidebar-primary = "#00ff00" }

  section "On call" {
    items = ["dashboard:service-overview", "logs"]
  }
  section "More" {
    items = ["dashboards"]
  }
}
`;
const kept = { storage: { "grepdash.interface": JSON.stringify(FILE) }, network: {}, ...size };
type App = Awaited<ReturnType<typeof open>>;
const selected = (app: App, id: string) => app.accessibility(`id:${id}`)?.selected ?? false;

test("the saved interface decides the home page, the sidebar and the title", async () => {
  const app = await open("./App.tsx", kept);
  await app.waitFor("id:dash-edit");
  expect(selected(app, "nav-dashboard-service-overview")).toBe(true);
  expect(selected(app, "nav-dashboards")).toBe(false);
  for (const hidden of ["metrics", "traces", "tasks", "data"]) expect(app.shows(`id:nav-${hidden}`)).toBe(false);
  expect(app.texts()).toContain("On call");
  await app.press("id:nav-dashboards");
  await app.waitFor("id:dash-new");
  expect(selected(app, "nav-dashboards")).toBe(true);
  await app.press("id:nav-settings");
  await app.waitFor("id:page-settings");
});

test("on a phone the first section's items are tabs and the rest are in the menu", async () => {
  const app = await open("./App.tsx", { ...kept, width: 390, height: 844 });
  await app.waitFor("id:mobile-nav");
  expect(app.shows("id:nav-dashboard-service-overview")).toBe(true);
  expect(app.shows("id:nav-logs")).toBe(true);
  expect(app.shows("id:nav-dashboards")).toBe(false);
  expect(app.shows("id:mobile-tools")).toBe(true);
});

test("the reset shortcut brings the built-in interface back, and Settings brings the old one back", async () => {
  const app = await open("./App.tsx", kept);
  await app.waitFor("id:dash-edit");
  await app.keyboard.press("mod+alt+shift+d");
  await app.waitFor("id:nav-metrics");
  expect(app.shows("id:nav-dashboard-service-overview")).toBe(false);
  await app.press("id:nav-settings");
  await app.waitFor("id:interface-restore");
  await app.press("id:interface-restore");
  await app.waitFor("id:nav-dashboard-service-overview");
  expect(JSON.parse(app.storage()["grepdash.interface"])).toBe(FILE);
});

test("Settings edits the interface: errors by line and no save, then saved and shown", async () => {
  const app = await open("./App.tsx", { network: {}, ...size });
  await app.waitFor("id:nav-settings");
  await app.press("id:nav-settings");
  await app.waitFor("id:interface-open");
  expect(app.shows("id:interface-hcl")).toBe(false);
  await app.press("id:interface-open");
  await app.waitFor("id:interface-hcl");
  const write = async (text: string) => {
    await app.type("id:interface-hcl", " "); // Focuses it.
    await app.keyboard.press("mod+a");
    await app.type("id:interface-hcl", text);
  };
  await write('interface { home = "nope" }');
  await app.waitFor("id:interface-problems");
  expect(app.texts().some((t) => t.startsWith("line 1: home must be"))).toBe(true);
  await write('interface { section "Mine" { items = ["logs"] } }');
  await app.waitUntil(() => !app.shows("id:interface-problems"));
  await app.press("id:interface-save");
  await app.waitUntil(() => !app.shows("id:nav-metrics"));
  expect(app.shows("id:nav-logs")).toBe(true);
  expect(app.texts()).toContain("Mine");
});
