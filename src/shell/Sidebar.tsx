import { Text, View, windowSize } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar } from "nsh/desktop";
import type { Ref } from "../lib/interface";
import { prefs, setPrefs, type Page } from "../state/app";
import { activeRef, dashboardTitle, navSections, openRef } from "../state/interface";
import { Icon, Logo, type IconName } from "../ui/icons";
import { WithHint } from "../ui/kit";
import { phoneLayout } from "../ui/layout";
import { PopMenu } from "../ui/PopMenu";

interface NavItem {
  ref: Ref;
  testID: string;
  label: string;
  icon: IconName;
}

export const PAGE_TITLES: Record<Page, string> = {
  dashboards: "Dashboards",
  metrics: "Metrics",
  logs: "Logs",
  traces: "Traces",
  sessions: "Sessions",
  alerts: "Alerts",
  tasks: "Start a task",
  data: "Data",
  settings: "Settings",
};

const PAGE_ICONS: Record<Page, IconName> = { dashboards: "chart", metrics: "metrics", logs: "logs", traces: "traces", sessions: "monitor", alerts: "alert", tasks: "play", data: "database", settings: "settings" };

/** What the sidebar and the title call a page or a dashboard. */
export const refLabel = (ref: Ref) => dashboardTitle(ref) ?? PAGE_TITLES[ref as Page] ?? ref;

const navItem = (ref: Ref): NavItem => ({ ref, testID: `nav-${ref.replace(":", "-")}`, label: refLabel(ref), icon: PAGE_ICONS[ref as Page] ?? "panel" });

function Item(props: { item: NavItem; collapsed: boolean }) {
  const active = () => activeRef() === props.item.ref;
  const row = (
    <View
      role="tab"
      testID={props.item.testID}
      accessibilityLabel={props.item.label}
      accessibilityState={{ selected: active() }}
      onPress={() => openRef(props.item.ref)}
      class={`flex-row items-center rounded-md ${active() ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60"}`}
      style={{ gap: 10, height: 34, paddingHorizontal: props.collapsed ? 0 : 10, justifyContent: props.collapsed ? "center" : "flex-start", pointerEvents: "box-only" }}
    >
      <Icon name={props.item.icon} size={17} color={active() ? "sidebar-primary" : "sidebar-foreground"} />
      {props.collapsed ? null : (
        <Text class={`text-sm ${active() ? "font-medium text-sidebar-accent-foreground" : "text-sidebar-foreground"}`} style={{ flex: 1, numberOfLines: 1 }}>
          {props.item.label}
        </Text>
      )}
    </View>
  );
  return props.collapsed ? <WithHint hint={props.item.label}>{row}</WithHint> : row;
}

const forcedCollapsed = () => windowSize().width < 1024;
const collapsed = () => forcedCollapsed() || prefs().sidebarCollapsed;
export const sidebarWidth = () => (phoneLayout() ? 0 : collapsed() ? Math.max(56, titleBar().left) : 216);

export function Sidebar() {
  return (
    <View class="border-r border-sidebar-border bg-sidebar" style={{ width: sidebarWidth(), paddingBottom: 12, paddingHorizontal: 8, gap: 4 }} testID="sidebar">
      {/* The window's title bar goes on here from the page's: on macOS its buttons stand before the name, and leave no room for the logo in a collapsed sidebar. */}
      <TitleBar class="flex-row items-center" style={{ gap: 9, height: 52, marginHorizontal: -8, paddingLeft: titleBar().left ? titleBar().left + 6 : 14, paddingRight: 6 }}>
        {collapsed() && titleBar().left ? null : <Logo size={titleBar().left ? 22 : 26} />}
        {collapsed() ? null : (
          <Text class="text-sm font-semibold text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
            GrepDash
          </Text>
        )}
      </TitleBar>
      <Each of={navSections()}>
        {(s) => (
          <View style={{ gap: 2, marginBottom: 10 }}>
            {collapsed() ? (
              <View class="border-t border-sidebar-border" style={{ marginVertical: 6, marginHorizontal: 8 }} />
            ) : (
              <Text class="text-xs font-medium text-muted-foreground" style={{ paddingHorizontal: 10, paddingVertical: 4, fontSize: 11 }}>
                {s().title}
              </Text>
            )}
            <Each of={s().items}>{(ref) => <Item item={navItem(ref())} collapsed={collapsed()} />}</Each>
          </View>
        )}
      </Each>
      <View style={{ flex: 1 }} />
      <Item item={navItem("settings")} collapsed={collapsed()} />
      {forcedCollapsed() ? null : <View
        role="button"
        testID="sidebar-toggle"
        accessibilityLabel={collapsed() ? "Expand sidebar" : "Collapse sidebar"}
        onPress={() => setPrefs({ sidebarCollapsed: !collapsed() })}
        class="flex-row items-center rounded-md hover:bg-sidebar-accent/60"
        style={{ gap: 10, height: 34, paddingHorizontal: collapsed() ? 0 : 10, justifyContent: collapsed() ? "center" : "flex-start" }}
      >
        <Icon name="panel" size={16} color="muted-foreground" />
      </View>}
    </View>
  );
}

export function MobileNav() {
  // The first section's items are the tabs, as many as fit; the rest and Settings are in the menu.
  const tabs = () => (navSections()[0]?.items ?? []).slice(0, 4).map(navItem);
  const tools = () => [...navSections().flatMap((s) => s.items).slice(tabs().length), "settings"].map(navItem);
  const toolsActive = () => tools().some((item) => item.ref === activeRef());
  const mobileItem = (label: string, icon: IconName, active: boolean) => (
    <View class={`items-center justify-center rounded-md ${active ? "bg-accent" : ""}`} style={{ height: 44, gap: 2 }}>
      <Icon name={icon} size={18} color={active ? "primary" : "muted-foreground"} />
      <Text class={`text-xs ${active ? "font-medium text-accent-foreground" : "text-muted-foreground"}`} style={{ fontSize: 10, numberOfLines: 1 }}>{label}</Text>
    </View>
  );
  return (
    <View class="flex-row border-t border-border bg-sidebar" style={{ padding: 4, gap: 2 }} testID="mobile-nav">
      <Each of={tabs()}>
        {(item) => (
          <View role="tab" testID={item().testID} accessibilityLabel={item().label} accessibilityState={{ selected: activeRef() === item().ref }} style={{ flex: 1, minWidth: 0, pointerEvents: "box-only" }} onPress={() => openRef(item().ref)}>
            {mobileItem(item().label, item().icon, activeRef() === item().ref)}
          </View>
        )}
      </Each>
      <View style={{ flex: 1, minWidth: 0 }}>
        <PopMenu testID="mobile-tools" accessibilityLabel="Data tools" placement="top" align="end" items={tools().map((item) => ({ id: item.ref, label: item.label, checked: activeRef() === item.ref }))} onSelect={({ id }) => openRef(id)}>
          {mobileItem("Tools", "more", toolsActive())}
        </PopMenu>
      </View>
    </View>
  );
}
