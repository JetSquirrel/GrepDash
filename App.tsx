import { mount, signal, View } from "nsh";
import { DashboardsPage } from "./src/pages/dashboards/DashboardsPage";
import { FlowsPage } from "./src/pages/FlowsPage";
import { IngestPage } from "./src/pages/IngestPage";
import { LogsPage } from "./src/pages/LogsPage";
import { MetricsPage } from "./src/pages/MetricsPage";
import { PipelinesPage } from "./src/pages/PipelinesPage";
import { SettingsPage } from "./src/pages/SettingsPage";
import { TablesPage } from "./src/pages/TablesPage";
import { TasksPage } from "./src/pages/tasks/TasksPage";
import { TracesPage } from "./src/pages/TracesPage";
import { MobileNav, Sidebar } from "./src/shell/Sidebar";
import { Toasts } from "./src/shell/Toasts";
import { TopBar } from "./src/shell/TopBar";
import { loadPrefs, page } from "./src/state/app";
import { checkConnection, loadConnections } from "./src/state/connection";
import { loadDashboards } from "./src/state/dashboards";
import { loadDrafts } from "./src/state/drafts";
import { loadQueries } from "./src/state/queries";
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
    case "tasks":
      return <TasksPage />;
    case "tables":
      return <TablesPage />;
    case "ingest":
      return <IngestPage />;
    case "pipelines":
      return <PipelinesPage />;
    case "flows":
      return <FlowsPage />;
    case "settings":
      return <SettingsPage />;
  }
}

function App() {
  const ready = signal(false);
  Promise.all([loadPrefs(), loadConnections(), loadQueries(), loadDashboards(), loadDrafts()]).then(() => {
    ready.set(true);
    void checkConnection();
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
