import type { Page } from "../state/app";
import { HclError, parseHcl, type HclBody, type HclValue } from "./hcl";

/**
 * The interface as HCL: what the sidebar lists, the page GrepDash opens on, and its colors.
 *
 *   interface {
 *     home  = "dashboard:service-overview"
 *     theme = { primary = "#14a37f", dark = { primary = "#2fc79d" } }
 *
 *     section "Observe" {
 *       items = ["dashboard:service-overview", "logs", "traces"]
 *     }
 *   }
 *
 * An item is a page, or `dashboard:<id>` for one dashboard, by the name in its `dashboard "<id>"` block.
 * Pages no section lists are hidden from the sidebar. Settings is always at its bottom.
 */

/** A page, or `dashboard:<id>`. */
export type Ref = string;

export interface InterfaceSection {
  title: string;
  items: Ref[];
}

export interface InterfaceConfig {
  home: Ref;
  sections: InterfaceSection[];
  /** Token values over the built-in theme's, for each appearance. */
  light: Record<string, string>;
  dark: Record<string, string>;
  radius?: string;
}

export interface Problem {
  message: string;
  line: number;
}

export interface InterfaceResult {
  /** Null when there are errors. */
  config: InterfaceConfig | null;
  errors: Problem[];
}

const DASHBOARD_REF = "dashboard:";
/** The dashboard's id in a `dashboard:<id>` item, or null for a page. */
export const dashboardOf = (ref: Ref) => (ref.startsWith(DASHBOARD_REF) ? ref.slice(DASHBOARD_REF.length) : null);

const NAV_PAGES: Page[] = ["dashboards", "metrics", "logs", "traces", "sessions", "alerts", "tasks", "data"];

export const DEFAULT_INTERFACE: InterfaceConfig = {
  home: "dashboards",
  sections: [
    { title: "Observe", items: ["dashboards", "metrics", "logs", "traces", "sessions", "alerts"] },
    { title: "Data tools", items: ["tasks", "data"] },
  ],
  light: {},
  dark: {},
};

/** What the editor starts from: the built-in interface, written out. */
export const INTERFACE_TEMPLATE = `# What the sidebar lists, the page GrepDash opens on, and its colors.
# An item is a page (dashboards, metrics, logs, traces, sessions, alerts, tasks, data)
# or one dashboard: "dashboard:service-overview".
interface {
  home = "dashboards"

  # theme = { primary = "#14a37f", dark = { primary = "#2fc79d" } }

  section "Observe" {
    items = ["dashboards", "metrics", "logs", "traces", "sessions", "alerts"]
  }

  section "Data tools" {
    items = ["tasks", "data"]
  }
}
`;

const COLOR = /^(#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|(rgba?|hsla?|oklch|oklab|color-mix|var)\(.+\))$/i;
const LENGTH = /^\d+(\.\d+)?(px|rem)$/;

/** Reads an interface file. `tokens` are the color names the theme has. */
export function parseInterface(src: string, tokens: string[]): InterfaceResult {
  const errors: Problem[] = [];
  const fail = (message: string, line: number) => void errors.push({ message, line });
  const done = (config: InterfaceConfig | null): InterfaceResult => ({ config: errors.length ? null : config, errors });

  let file: HclBody;
  try {
    file = parseHcl(src);
  } catch (e) {
    fail(e instanceof HclError ? e.message.replace(/^line \d+: /, "") : String(e), e instanceof HclError ? e.line : 1);
    return done(null);
  }
  for (const [k, a] of Object.entries(file.attrs)) fail(`${k} goes inside the interface block`, a.line);
  for (const b of file.blocks) if (b.type !== "interface") fail(`unknown block ${b.type}`, b.line);
  const blocks = file.blocks.filter((b) => b.type === "interface");
  if (blocks.length !== 1) {
    fail(blocks.length ? "one interface block per file" : "no interface { … } block", blocks[1]?.line ?? 1);
    return done(null);
  }
  const { attrs, blocks: inner } = blocks[0].body;
  const config: InterfaceConfig = { home: DEFAULT_INTERFACE.home, sections: [], light: {}, dark: {} };

  const isRef = (v: HclValue, pages: string[]): v is string => typeof v === "string" && (pages.includes(v) || !!dashboardOf(v)?.trim());
  for (const [k, a] of Object.entries(attrs)) {
    if (k === "home") {
      if (isRef(a.value, [...NAV_PAGES, "settings"])) config.home = a.value;
      else fail(`home must be ${[...NAV_PAGES, "settings"].join(", ")} or "dashboard:<id>"`, a.line);
    } else if (k === "theme") readTheme(a.value, a.line);
    else fail(`unknown attribute ${k} (home, theme or section blocks)`, a.line);
  }

  function readTheme(v: HclValue, line: number) {
    if (!isObject(v)) return fail('theme is { primary = "#14a37f" }', line);
    const colors = (from: Record<string, HclValue>, into: Record<string, string>[]) => {
      for (const [name, value] of Object.entries(from)) {
        if (!tokens.includes(name)) fail(`theme: there is no color named ${name}`, line);
        else if (typeof value !== "string" || !COLOR.test(value.trim())) fail(`theme: ${name} must be a color such as "#14a37f"`, line);
        else for (const t of into) t[name] = value.trim();
      }
    };
    const { light, dark, radius, ...both } = v;
    colors(both, [config.light, config.dark]);
    // An appearance's own colors win over the shared ones.
    for (const [name, own, into] of [["light", light, config.light], ["dark", dark, config.dark]] as const) {
      if (own === undefined) continue;
      if (isObject(own)) colors(own, [into]);
      else fail(`theme: ${name} is { primary = "#14a37f" }`, line);
    }
    if (radius === undefined) return;
    if (typeof radius === "string" && LENGTH.test(radius)) config.radius = radius;
    else fail('theme: radius must be a length such as "8px"', line);
  }

  const seen = new Set<string>();
  for (const b of inner) {
    if (b.type !== "section") {
      fail(`unknown block ${b.type} (only section)`, b.line);
      continue;
    }
    const title = b.labels[0] ?? "";
    const where = `section "${title}"`;
    for (const [k, a] of Object.entries(b.body.attrs)) if (k !== "items") fail(`${where}: unknown attribute ${k}`, a.line);
    for (const x of b.body.blocks) fail(`${where}: unknown block ${x.type}`, x.line);
    const items = b.body.attrs.items;
    if (!items || !Array.isArray(items.value)) {
      fail(`${where}: items must be a list of pages and dashboards`, items?.line ?? b.line);
      continue;
    }
    const refs: Ref[] = [];
    for (const v of items.value) {
      if (v === "settings") fail(`${where}: settings is always at the bottom of the sidebar; leave it out`, items.line);
      else if (!isRef(v, NAV_PAGES)) fail(`${where}: ${JSON.stringify(v)} is not ${NAV_PAGES.join(", ")} or "dashboard:<id>"`, items.line);
      else if (seen.has(v)) fail(`${where}: ${v} is listed twice`, items.line);
      else {
        seen.add(v);
        refs.push(v);
      }
    }
    config.sections.push({ title, items: refs });
  }
  if (!inner.some((b) => b.type === "section")) config.sections = DEFAULT_INTERFACE.sections;
  return done(config);
}

const isObject = (v: HclValue | undefined): v is Record<string, HclValue> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Every dashboard the interface names, once. */
export function dashboardsIn(c: InterfaceConfig): string[] {
  return [...new Set([c.home, ...c.sections.flatMap((s) => s.items)].map(dashboardOf).filter((d): d is string => d !== null))];
}
