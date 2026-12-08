import { effect, signal, View, type JSX } from "nsh";
import { dataView, type DataView } from "../state/app";
import { TabBar } from "../ui/kit";
import { FlowsPage } from "./FlowsPage";
import { IngestPage } from "./IngestPage";
import { PipelinesPage } from "./PipelinesPage";
import { QueryWorkspace } from "./query/QueryWorkspace";
import { TableBrowser } from "./TablesPage";

/** Everything about the data itself, one tab each: the tables, SQL, writing, pipelines and flows. */
export function DataPage() {
  // The SQL editor stays mounted once opened, so its tabs and results survive switching away.
  const sqlOpened = signal(dataView() === "sql");
  effect(() => { if (dataView() === "sql") sqlOpened.set(true); });
  const pane = (view: DataView, body: () => JSX.Element) =>
    dataView() === view ? <View style={{ flex: 1, minHeight: 0 }}>{body()}</View> : null;
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      <View style={{ paddingHorizontal: 12 }}>
        <TabBar value={dataView()} onChange={dataView.set} testID="data-view" tabs={[
          { value: "browse", label: "Tables", icon: "table" },
          { value: "sql", label: "SQL", icon: "query" },
          { value: "write", label: "Write", icon: "ingest" },
          { value: "pipelines", label: "Pipelines", icon: "pipeline" },
          { value: "flows", label: "Flows", icon: "flow" },
        ]} />
      </View>
      {pane("browse", () => <TableBrowser />)}
      {sqlOpened() ? <View style={{ flex: 1, minHeight: 0, display: dataView() === "sql" ? "flex" : "none" }}><QueryWorkspace /></View> : null}
      {pane("write", () => <IngestPage />)}
      {pane("pipelines", () => <PipelinesPage />)}
      {pane("flows", () => <FlowsPage />)}
    </View>
  );
}
