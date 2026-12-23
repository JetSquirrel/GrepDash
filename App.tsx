import { keymap, mount, signal, View } from "nsh";
import { AlertsPage } from "./src/pages/AlertsPage";
import { DashboardsPage } from "./src/pages/dashboards/DashboardsPage";
import { DataPage } from "./src/pages/DataPage";
import { LogsPage } from "./src/pages/LogsPage";
import { MetricsPage } from "./src/pages/MetricsPage";
import { SessionsPage } from "./src/pages/SessionsPage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { TasksPage } from "./src/pages/tasks/TasksPage";
import { TracesPage } from "./src/pages/TracesPage";
import { RESET_KEYS } from "./src/shell/InterfaceSettings";
import { NoDatabaseBanner } from "./src/shell/LocalSetup";
import { MobileNav, Sidebar } from "./src/shell/Sidebar";
import { Toasts } from "./src/shell/Toasts";
import { TopBar } from "./src/shell/TopBar";
import { loadPrefs, page } from "./src/state/app";
import { checkConnection, loadConnections, watchConnection } from "./src/state/connection";
import { loadDashboards } from "./src/state/dashboards";
import { loadDrafts } from "./src/state/drafts";
import { loadInterface, openHome, resetInterface, watchInterface } from "./src/state/interface";
import { autoStartLocal, loadLocalDb } from "./src/state/localdb";
import { loadMcp } from "./src/state/mcpsetup";
import { loadQueries } from "./src/state/queries";
import { loadSavedSearches } from "./src/state/savedSearches";
import { Loading } from "./src/ui/kit";
import { phoneLayout } from "./src/ui/layout";

function renderPage() {
  switch (page()) {
    case "dashboards":
      return <DashboardsPage />;
    case "metrics":
      return <MetricsPage />;
    case "logs":
      return <LogsPage />;
    case "traces":
      return <TracesPage />;
    case "sessions":
      return <SessionsPage />;
    case "alerts":
      return <AlertsPage />;
    case "tasks":
      return <TasksPage />;
    case "data":
      return <DataPage />;
    case "settings":
      return <SettingsPage />;
  }
}

function App() {
  const ready = signal(false);
  keymap.bind(RESET_KEYS, () => void resetInterface(), { when: "always", overFocused: true });
  Promise.all([loadPrefs(), loadConnections(), loadQueries(), loadSavedSearches(), loadDashboards(), loadDrafts(), loadLocalDb(), loadMcp(), loadInterface()]).then(async () => {
    openHome();
    watchInterface();
    ready.set(true);
    // A GreptimeDB GrepDash installed here starts first when asked to, so the check finds it.
    await autoStartLocal();
    void checkConnection();
    watchConnection();
  });

  return (
    <View
      class="bg-background pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
      style={{ flex: 1, flexDirection: "row" }}
    >
      {!ready() ? (
        <Loading label="Starting…" />
      ) : (
        <View style={{ flex: 1, flexDirection: "row" }}>
          {phoneLayout() ? null : <Sidebar />}
          <View style={{ flex: 1, minWidth: 0 }}>
            <TopBar />
            <NoDatabaseBanner />
            <View style={{ flex: 1, minHeight: 0 }} testID={`page-${page()}`}>
              {renderPage()}
            </View>
            {phoneLayout() ? <MobileNav /> : null}
          </View>
          <Toasts />
        </View>
      )}
    </View>
  );
}

mount(App);
