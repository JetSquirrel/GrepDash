import { Text, View } from "nsh";
import { page, prefs, setPrefs, type Page } from "../state/app";
import { Icon, Logo, type IconName } from "../ui/icons";
import { WithHint } from "../ui/kit";

interface NavItem {
  id: Page;
  label: string;
  icon: IconName;
}

const SECTIONS: { title: string; items: NavItem[] }[] = [
  {
    title: "Explore",
    items: [
      { id: "query", label: "SQL Query", icon: "query" },
      { id: "metrics", label: "Metrics", icon: "metrics" },
      { id: "logs", label: "Logs", icon: "logs" },
      { id: "traces", label: "Traces", icon: "traces" },
    ],
  },
  {
    title: "Data",
    items: [
      { id: "tables", label: "Tables", icon: "database" },
      { id: "ingest", label: "Ingest", icon: "ingest" },
      { id: "pipelines", label: "Pipelines", icon: "pipeline" },
      { id: "flows", label: "Flows", icon: "flow" },
    ],
  },
];

export const PAGE_TITLES: Record<Page, string> = {
  query: "SQL Query",
  metrics: "Metrics",
  logs: "Logs",
  traces: "Traces",
  tables: "Tables",
  ingest: "Ingest",
  pipelines: "Pipelines",
  flows: "Flows",
  settings: "Settings",
};

function Item(props: { item: NavItem; collapsed: boolean }) {
  const active = () => page() === props.item.id;
  const row = (
    <View
      role="tab"
      testID={`nav-${props.item.id}`}
      accessibilityLabel={props.item.label}
      accessibilityState={{ selected: active() }}
      onPress={() => page.set(props.item.id)}
      class={`flex-row items-center rounded-md ${active() ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60"}`}
      style={{ gap: 10, height: 34, paddingHorizontal: props.collapsed ? 0 : 10, justifyContent: props.collapsed ? "center" : "flex-start" }}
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
  const collapsed = () => prefs().sidebarCollapsed;
  return (
    <View class="border-r border-sidebar-border bg-sidebar" style={{ width: collapsed() ? 56 : 216, paddingVertical: 12, paddingHorizontal: 8, gap: 4 }} testID="sidebar">
      <View class="flex-row items-center" style={{ gap: 10, height: 36, paddingHorizontal: collapsed() ? 6 : 6, marginBottom: 8 }}>
        <Logo size={26} />
        {collapsed() ? null : (
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text class="text-sm font-semibold text-foreground">GrepDash</Text>
            <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
              for GreptimeDB · unofficial
            </Text>
          </View>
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
      <View
        role="button"
        testID="sidebar-toggle"
        accessibilityLabel={collapsed() ? "Expand sidebar" : "Collapse sidebar"}
        onPress={() => setPrefs({ sidebarCollapsed: !collapsed() })}
        class="flex-row items-center rounded-md hover:bg-sidebar-accent/60"
        style={{ gap: 10, height: 34, paddingHorizontal: collapsed() ? 0 : 10, justifyContent: collapsed() ? "center" : "flex-start" }}
      >
        <Icon name={collapsed() ? "chevronRight" : "chevronLeft"} size={17} color="sidebar-foreground" />
        {collapsed() ? null : <Text class="text-sm text-sidebar-foreground">Collapse</Text>}
      </View>
    </View>
  );
}
