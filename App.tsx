import { colorScheme, mount, setColorScheme, signal, Text, View } from "nsh";
import { connection, loadConnection } from "./src/config";
import { loadQuery, page, type Page } from "./src/nav";
import { LogsPage } from "./src/pages/LogsPage";
import { MetricsPage } from "./src/pages/MetricsPage";
import { QueryPage } from "./src/pages/QueryPage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { TablesPage } from "./src/pages/TablesPage";
import { checkConnection, status } from "./src/status";
import { Btn } from "./src/ui";

const TABS: { id: Page; label: string }[] = [
  { id: "query", label: "Query" },
  { id: "metrics", label: "Metrics" },
  { id: "logs", label: "Logs" },
  { id: "tables", label: "Tables" },
  { id: "settings", label: "Settings" },
];

function StatusBadge() {
  const color = () => {
    const s = status().state;
    return s === "ok" ? "#1baf7a" : s === "error" ? "#e34948" : "#c98a1b";
  };
  const text = () => {
    const s = status();
    return s.state === "ok"
      ? `${connection().url} · ${connection().database}${s.version ? ` · ${s.version}` : ""}`
      : s.state === "error"
        ? `Not connected: ${s.message}`
        : `Connecting to ${connection().url}…`;
  };
  return (
    <View
      role="button"
      testID="status"
      accessibilityLabel={text()}
      onPress={() => (status().state === "error" ? page.set("settings") : void checkConnection())}
      class="flex-row items-center rounded-md px-2 py-1 hover:bg-accent"
      style={{ gap: 6, flexShrink: 1, minWidth: 0 }}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color() }} />
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }} testID="status-text">
        {text()}
      </Text>
    </View>
  );
}

function App() {
  const ready = signal(false);
  Promise.all([loadConnection(), loadQuery()]).then(() => {
    ready.set(true);
    void checkConnection();
  });

  return (
    <View
      class="bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
      style={{ flex: 1 }}
    >
      <View style={{ flex: 1, padding: 16, gap: 12 }}>
        <View class="flex-row flex-wrap items-center" style={{ gap: 12 }}>
          <View style={{ gap: 0 }}>
            <Text class="text-lg font-semibold text-foreground">GrepDash</Text>
            <Text class="text-xs text-muted-foreground">GreptimeDB dashboard (unofficial)</Text>
          </View>
          <View role="tablist" class="flex-row rounded-lg bg-secondary p-1" style={{ gap: 2 }}>
            <Each of={TABS}>
              {(t) => (
                <View
                  role="tab"
                  testID={`tab-${t().id}`}
                  accessibilityLabel={t().label}
                  accessibilityState={{ selected: page() === t().id }}
                  onPress={() => page.set(t().id)}
                  class={`rounded-md px-3 py-1 ${page() === t().id ? "bg-background" : "hover:bg-accent"}`}
                >
                  <Text class={`text-sm ${page() === t().id ? "text-foreground font-medium" : "text-muted-foreground"}`}>{t().label}</Text>
                </View>
              )}
            </Each>
          </View>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", justifyContent: "flex-end" }}>
            <StatusBadge />
          </View>
          <Btn
            label={colorScheme() === "dark" ? "Light" : "Dark"}
            onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
            testID="scheme"
          />
        </View>
        {!ready() ? null : page() === "query" ? (
          <QueryPage />
        ) : page() === "metrics" ? (
          <MetricsPage />
        ) : page() === "logs" ? (
          <LogsPage />
        ) : page() === "tables" ? (
          <TablesPage />
        ) : (
          <SettingsPage />
        )}
      </View>
    </View>
  );
}

mount(App);
