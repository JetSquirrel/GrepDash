import { Text, View, windowSize } from "nsh";
import { page, prefs, setPrefs, tablesView, type Page } from "../state/app";
import { Icon, Logo, type IconName } from "../ui/icons";
import { WithHint } from "../ui/kit";
import { PopMenu } from "../ui/PopMenu";

interface NavItem {
  id: Page;
  label: string;
  icon: IconName;
}

const SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: "Observe",
    items: [
      { id: "dashboards", label: "Dashboards", icon: "chart" },
      { id: "metrics", label: "Metrics", icon: "metrics" },
      { id: "logs", label: "Logs", icon: "logs" },
      { id: "traces", label: "Traces", icon: "traces" },
    ],
  },
  {
    title: "Data tools",
    items: [
      { id: "tasks", label: "Start a task", icon: "play" },
      { id: "tables", label: "Tables", icon: "database" },
      { id: "ingest", label: "Ingest", icon: "ingest" },
      { id: "pipelines", label: "Pipelines", icon: "pipeline" },
      { id: "flows", label: "Flows", icon: "flow" },
    ],
  },
];

export const PAGE_TITLES: Record<Page, string> = {
  dashboards: "Dashboards",
  metrics: "Metrics",
  logs: "Logs",
  traces: "Traces",
  tasks: "Start a task",
  tables: "Tables",
  ingest: "Ingest",
  pipelines: "Pipelines",
  flows: "Flows",
  settings: "Settings",
};

function navigate(id: Page) {
  if (id === "tables" && page() !== id) tablesView.set("browse");
  page.set(id);
}

function Item(props: { item: NavItem; collapsed: boolean }) {
  const active = () => page() === props.item.id;
  const row = (
    <View
      role="tab"
      testID={`nav-${props.item.id}`}
      accessibilityLabel={props.item.label}
      accessibilityState={{ selected: active() }}
      onPress={() => navigate(props.item.id)}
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

export function Sidebar() {
  const forcedCollapsed = () => windowSize().width < 1024;
  const collapsed = () => forcedCollapsed() || prefs().sidebarCollapsed;
  return (
    <View class="border-r border-sidebar-border bg-sidebar" style={{ width: collapsed() ? 56 : 216, paddingVertical: 12, paddingHorizontal: 8, gap: 4 }} testID="sidebar">
      <View class="flex-row items-center" style={{ gap: 10, height: 36, paddingHorizontal: collapsed() ? 6 : 6, marginBottom: 8 }}>
        <Logo size={26} />
        {collapsed() ? null : (
          <Text class="text-sm font-semibold text-foreground" style={{ flex: 1 }}>
            GrepDash
          </Text>
        )}
      </View>
      <Each of={SECTIONS}>
        {(s) => (
          <View style={{ gap: 2, marginBottom: 10 }}>
            {collapsed() ? (
              <View class="border-t border-sidebar-border" style={{ marginVertical: 6, marginHorizontal: 8 }} />
            ) : (
              <Text class="text-xs font-medium text-muted-foreground" style={{ paddingHorizontal: 10, paddingVertical: 4, fontSize: 11 }}>
                {s().title}
              </Text>
            )}
            <Each of={s().items}>{(it) => <Item item={it()} collapsed={collapsed()} />}</Each>
          </View>
        )}
      </Each>
      <View style={{ flex: 1 }} />
      <Item item={{ id: "settings", label: "Settings", icon: "settings" }} collapsed={collapsed()} />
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
  const tools = [...SECTIONS[1].items, { id: "settings" as const, label: "Settings" }];
  const toolsActive = () => tools.some((item) => item.id === page());
  const mobileItem = (label: string, icon: IconName, active: boolean) => (
    <View class={`items-center justify-center rounded-md ${active ? "bg-accent" : ""}`} style={{ height: 44, gap: 2 }}>
      <Icon name={icon} size={18} color={active ? "primary" : "muted-foreground"} />
      <Text class={`text-xs ${active ? "font-medium text-accent-foreground" : "text-muted-foreground"}`} style={{ fontSize: 10, numberOfLines: 1 }}>{label}</Text>
    </View>
  );
  return (
    <View class="flex-row border-t border-border bg-sidebar" style={{ padding: 4, gap: 2 }} testID="mobile-nav">
      <Each of={SECTIONS[0].items}>
        {(item) => (
          <View role="tab" testID={`nav-${item().id}`} accessibilityLabel={item().label} accessibilityState={{ selected: page() === item().id }} style={{ flex: 1, minWidth: 0, pointerEvents: "box-only" }} onPress={() => navigate(item().id)}>
            {mobileItem(item().label, item().icon, page() === item().id)}
          </View>
        )}
      </Each>
      <View style={{ flex: 1, minWidth: 0 }}>
        <PopMenu testID="mobile-tools" accessibilityLabel="Data tools" placement="top" align="end" items={tools.map((item) => ({ id: item.id, label: item.label, checked: page() === item.id }))} onSelect={({ id }) => navigate(id as Page)}>
          {mobileItem("Tools", "more", toolsActive())}
        </PopMenu>
      </View>
    </View>
  );
}
