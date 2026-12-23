import { exists, readFile, rename, writeFile } from "fs/promises";
import { computed, setTheme, signal, type Theme } from "nsh";
import manifest from "../../nsh.json";
import { errorMessage } from "../lib/greptime";
import { dashboardOf, dashboardsIn, DEFAULT_INTERFACE, parseInterface, type InterfaceConfig, type InterfaceSection, type Problem, type Ref } from "../lib/interface";
import { join } from "../lib/localdb";
import { parseDashboard } from "../lib/dashboard";
import { page, toast, type Page } from "./app";
import { dashboardMode, dashboards } from "./dashboards";
import { canManage, currentSys } from "./localdb";
import { load, save } from "./store";

const BASE = (manifest as unknown as { theme: { cssVars: { theme: Record<string, string>; light: Record<string, string>; dark: Record<string, string> } } }).theme.cssVars;
export const COLOR_TOKENS = Object.keys(BASE.light);

// ---------------------------------------------------------------- where it is kept

/** Where the interface is kept: a file on desktop, for editors and assistants to change, and the app's storage elsewhere. */
export interface InterfaceStore {
  /** The file, or null when there is none to edit outside the app. */
  path: string | null;
  /** Null when there is none: the built-in interface. */
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** Sets the current one aside; `previous` reads it then. */
  setAside(): Promise<void>;
  previous(): Promise<string | null>;
}

function realStore(): InterfaceStore {
  if (!canManage())
    return {
      path: null,
      read: () => load<string>("interface"),
      write: async (text) => save("interface", text),
      async setAside() {
        save("interface.previous", await load<string>("interface"));
        save("interface", null);
      },
      previous: () => load<string>("interface.previous"),
    };
  const { platform, dataDir } = currentSys();
  const path = join(platform, dataDir!, "interface.hcl");
  const aside = join(platform, dataDir!, "interface.previous.hcl");
  const read = async (p: string) => ((await exists(p)) ? await readFile(p, "utf8") : null);
  return {
    path,
    read: () => read(path),
    write: (text) => writeFile(path, text),
    setAside: async () => void ((await exists(path)) && (await rename(path, aside))),
    previous: () => read(aside),
  };
}

let store: InterfaceStore | null = null;
/** Tests replace the file with a fake. */
export function useInterfaceStore(s: InterfaceStore) {
  store = s;
}
const kept = () => (store ??= realStore());

// ---------------------------------------------------------------- what applies

/** The text as last read or saved; null for the built-in interface. */
export const interfaceText = signal<string | null>(null);
/** The interface shown: the last one without errors. */
export const interfaceConfig = signal<InterfaceConfig>(DEFAULT_INTERFACE);
/** What is wrong with `interfaceText`, which is then not shown. */
export const interfaceErrors = signal<Problem[]>([]);
export const interfacePath = signal<string | null>(null);
/** An interface was set aside and can be brought back. */
export const canRestore = signal(false);

function themeOf(c: InterfaceConfig): Theme | null {
  if (!c.radius && !Object.keys(c.light).length && !Object.keys(c.dark).length) return null;
  // setTheme takes a whole theme, so the built-in one's other values go along.
  return { cssVars: { theme: { ...BASE.theme, ...(c.radius ? { radius: c.radius } : {}) }, light: { ...BASE.light, ...c.light }, dark: { ...BASE.dark, ...c.dark } } };
}

/** Shows an interface, or returns what is wrong with it and changes nothing. */
function show(text: string | null): Problem[] {
  const r = text?.trim() ? parseInterface(text, COLOR_TOKENS) : { config: DEFAULT_INTERFACE, errors: [] };
  if (!r.config) return r.errors;
  try {
    setTheme(themeOf(r.config));
  } catch (e) {
    return [{ message: `theme: ${errorMessage(e).replace(/^setTheme: /, "")}`, line: 1 }];
  }
  interfaceConfig.set(r.config);
  return [];
}

/** Takes what the file says now. One with errors is reported, and the interface shown stays. */
function take(text: string | null) {
  interfaceText.set(text);
  const errors = show(text);
  interfaceErrors.set(errors);
  if (!errors.length) save("interface.good", text);
  return errors;
}

export async function loadInterface() {
  interfacePath.set(kept().path);
  let text: string | null = null;
  try {
    text = await kept().read();
    canRestore.set((await kept().previous()) != null);
  } catch (e) {
    interfaceErrors.set([{ message: errorMessage(e), line: 1 }]);
    return;
  }
  // A file broken while GrepDash was closed: the last good one shows.
  if (take(text).length) show(await load<string>("interface.good"));
}

/** Opens the page the interface names as home. */
export function openHome() {
  const { home } = interfaceConfig();
  if (canOpen(home)) openRef(home);
}

/** Looks at the file once: a change made outside GrepDash shows, or its errors are reported. */
export async function checkInterfaceFile() {
  const before = interfaceText();
  let text: string | null;
  try {
    text = await kept().read();
  } catch {
    return; // Being replaced, or not readable now: the next look takes it.
  }
  // Saved or reset here meanwhile: what was read may be older than that.
  if (text === before || interfaceText() !== before) return;
  const errors = take(text);
  if (errors.length) toast("interface.hcl has errors", "error", `Line ${errors[0].line}: ${errors[0].message}. The interface stays as it was.`);
}

/** Follows the file while GrepDash runs. */
export function watchInterface() {
  if (!kept().path) return;
  const look = () => void checkInterfaceFile().finally(() => setTimeout(look, 1000));
  setTimeout(look, 1000);
}

/** Saves and shows an interface; with errors it is neither saved nor shown. */
export async function saveInterface(text: string): Promise<Problem[]> {
  const { errors } = parseInterface(text, COLOR_TOKENS);
  if (errors.length) return errors;
  const refused = show(text);
  if (refused.length) return refused;
  await kept().write(text);
  take(text);
  return [];
}

/** Back to the built-in interface; the current one is set aside. */
export async function resetInterface() {
  try {
    if ((await kept().read()) != null) {
      await kept().setAside();
      canRestore.set(true);
    }
    take(null);
    toast("Interface reset", "success", canRestore() ? "Bring the old one back in Settings → Interface" : undefined);
  } catch (e) {
    // The file could not be moved: show the built-in interface all the same.
    show(null);
    toast("Could not set interface.hcl aside", "error", errorMessage(e));
  }
}

export async function restoreInterface() {
  const text = await kept().previous();
  if (text == null) return;
  // One with errors goes back to its file too, to be corrected.
  await kept().write(text);
  take(text);
}

// ---------------------------------------------------------------- navigation

/** The dashboards by the id in their HCL; of two with one id, the first. */
const byId = computed(() => {
  const out = new Map<string, { key: string; title: string }>();
  for (const d of dashboards()) {
    const id = parseDashboard(d.hcl).dashboard;
    if (id && !out.has(id.id)) out.set(id.id, { key: d.key, title: id.title });
  }
  return out;
});

export const dashboardTitle = (ref: Ref) => byId().get(dashboardOf(ref) ?? "")?.title;
const canOpen = (ref: Ref) => dashboardOf(ref) === null || byId().has(dashboardOf(ref)!);

/** The sidebar's sections, without dashboards that are not on this device. */
export const navSections = computed<InterfaceSection[]>(() =>
  interfaceConfig()
    .sections.map((s) => ({ title: s.title, items: s.items.filter(canOpen) }))
    .filter((s) => s.items.length),
);

/** Dashboards the interface names that are not on this device. */
export const missingDashboards = computed(() => dashboardsIn(interfaceConfig()).filter((id) => !byId().has(id)));

/** The sidebar's item for the dashboard open on the Dashboards page, if it has one. */
const openItem = computed<Ref | null>(() => {
  const m = dashboardMode();
  if (m.kind !== "view" && m.kind !== "edit") return null;
  for (const s of navSections()) for (const ref of s.items) if (dashboardOf(ref) !== null && byId().get(dashboardOf(ref)!)!.key === m.key) return ref;
  return null;
});

/** The item of what is open: a page, or a dashboard the sidebar lists. */
export const activeRef = computed<Ref>(() => (page() === "dashboards" ? (openItem() ?? "dashboards") : page()));

export function openRef(ref: Ref) {
  const id = dashboardOf(ref);
  if (id !== null) {
    const d = byId().get(id);
    if (!d) return;
    if (activeRef() !== ref) dashboardMode.set({ kind: "view", key: d.key });
    page.set("dashboards");
    return;
  }
  // Dashboards means the list when the open one has an item of its own.
  if (ref === "dashboards" && openItem()) dashboardMode.set({ kind: "list" });
  page.set(ref as Page);
}
