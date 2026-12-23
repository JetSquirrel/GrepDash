import { expect, test } from "nsh/test";
import { page, toasts } from "../state/app";
import { dashboardMode, dashboards } from "../state/dashboards";
import { activeRef, canRestore, checkInterfaceFile, COLOR_TOKENS, interfaceConfig, interfaceErrors, interfaceText, loadInterface, missingDashboards, navSections, openHome, openRef, resetInterface, restoreInterface, saveInterface, useInterfaceStore } from "../state/interface";
import { DEFAULT_INTERFACE, INTERFACE_TEMPLATE, parseInterface } from "./interface";

const parse = (src: string) => parseInterface(src, COLOR_TOKENS);
const problems = (src: string) => parse(src).errors.map((e) => `${e.line}: ${e.message}`);

test("the template is the built-in interface", () => {
  expect(parse(INTERFACE_TEMPLATE)).toEqual({ config: DEFAULT_INTERFACE, errors: [] });
  // Without sections, only what is written changes.
  expect(parse('interface {\n  home = "logs"\n}').config).toEqual({ ...DEFAULT_INTERFACE, home: "logs" });
});

test("an interface: home, sections with dashboards, shared and per-appearance colors", () => {
  const r = parse(`interface {
  home  = "dashboard:overview"
  theme = { primary = "#14a37f", radius = "4px", dark = { primary = "rgb(47, 199, 157)" } }
  section "On call" {
    items = ["dashboard:overview", "logs"]
  }
}`);
  expect(r.errors).toEqual([]);
  expect(r.config).toEqual({
    home: "dashboard:overview",
    sections: [{ title: "On call", items: ["dashboard:overview", "logs"] }],
    light: { primary: "#14a37f" },
    dark: { primary: "rgb(47, 199, 157)" },
    radius: "4px",
  });
});

test("interface mistakes are reported on their lines", () => {
  expect(problems("interface {")).toEqual(["1: a block is missing its closing }"]);
  expect(problems("")).toEqual(["1: no interface { … } block"]);
  expect(
    problems(`interface {
  home  = "nope"
  color = "x"
  theme = { primry = "#fff", primary = "greenish", radius = "big" }
  section "A" {
    items = ["logs", "settings", "billing"]
  }
  section "B" {
    items = ["logs"]
  }
  section "C" {
  }
}`),
  ).toEqual([
    '2: home must be dashboards, metrics, logs, traces, sessions, alerts, tasks, data, settings or "dashboard:<id>"',
    "3: unknown attribute color (home, theme or section blocks)",
    "4: theme: there is no color named primry",
    '4: theme: primary must be a color such as "#14a37f"',
    '4: theme: radius must be a length such as "8px"',
    '6: section "A": settings is always at the bottom of the sidebar; leave it out',
    '6: section "A": "billing" is not dashboards, metrics, logs, traces, sessions, alerts, tasks, data or "dashboard:<id>"',
    '9: section "B": logs is listed twice',
    '11: section "C": items must be a list of pages and dashboards',
  ]);
});

/** A file kept in memory. */
function fakeFile(text: string | null) {
  const file = { text, aside: null as string | null };
  useInterfaceStore({
    path: "/data/interface.hcl",
    read: async () => file.text,
    write: async (t) => void (file.text = t),
    setAside: async () => {
      file.aside = file.text;
      file.text = null;
    },
    previous: async () => file.aside,
  });
  return file;
}
const only = (...items: string[]) => `interface {\n  section "Mine" {\n    items = ${JSON.stringify(items)}\n  }\n}`;
const listed = () => navSections().flatMap((s) => s.items);

test("a change to the file shows; one with errors is reported and the last good interface stays", async () => {
  const file = fakeFile(null);
  await loadInterface();
  expect(listed()).toEqual(["dashboards", "metrics", "logs", "traces", "sessions", "alerts", "tasks", "data"]);

  file.text = only("traces", "logs");
  await checkInterfaceFile();
  expect(listed()).toEqual(["traces", "logs"]);

  const before = toasts().length;
  file.text = "interface {";
  await checkInterfaceFile();
  await checkInterfaceFile();
  expect(listed()).toEqual(["traces", "logs"]);
  expect(interfaceErrors()).toEqual([{ message: "a block is missing its closing }", line: 1 }]);
  // Said once, not at every look.
  expect(toasts().length).toBe(before + 1);

  // GrepDash opened again with the file still broken.
  interfaceConfig.set(DEFAULT_INTERFACE);
  await loadInterface();
  expect(listed()).toEqual(["traces", "logs"]);
  expect(interfaceErrors().length).toBe(1);

  file.text = only("logs");
  await checkInterfaceFile();
  expect([listed(), interfaceErrors()]).toEqual([["logs"], []]);
});

test("saving refuses errors, reset sets the file aside, and it can be brought back", async () => {
  const file = fakeFile(null);
  await loadInterface();
  expect((await saveInterface("interface { nope = 1 }")).length).toBe(1);
  expect([file.text, interfaceText()]).toEqual([null, null]);

  expect(await saveInterface(only("logs"))).toEqual([]);
  expect([file.text, listed()]).toEqual([only("logs"), ["logs"]]);

  await resetInterface();
  expect([file.text, file.aside, listed().length, canRestore()]).toEqual([null, only("logs"), 8, true]);
  await restoreInterface();
  expect([file.text, listed()]).toEqual([only("logs"), ["logs"]]);
  await resetInterface();
});

test("a dashboard in the sidebar opens, is the active item, and is left out when it is not on this device", async () => {
  dashboards.set([{ key: "k1", hcl: 'dashboard "overview" {\n  title = "Overview"\n}', updated: 0 }]);
  fakeFile(`interface {\n  home = "dashboard:overview"\n  section "Mine" {\n    items = ["dashboard:overview", "dashboard:gone", "dashboards", "logs"]\n  }\n}`);
  await loadInterface();
  expect(listed()).toEqual(["dashboard:overview", "dashboards", "logs"]);
  expect(missingDashboards()).toEqual(["gone"]);

  page.set("logs");
  openHome();
  expect([page(), activeRef(), dashboardMode()]).toEqual(["dashboards", "dashboard:overview", { kind: "view", key: "k1" }]);
  openRef("logs");
  expect(activeRef()).toBe("logs");
  // Dashboards opens the list, not the dashboard left open.
  openRef("dashboards");
  expect([activeRef(), dashboardMode()]).toEqual(["dashboards", { kind: "list" }]);

  // A home that is gone leaves the page as it is.
  dashboards.set([]);
  page.set("metrics");
  openHome();
  expect(page()).toBe("metrics");
  await resetInterface();
});
