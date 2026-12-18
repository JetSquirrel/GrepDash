import { effect, List, Scroll, signal, Text, untracked, View } from "nsh";
import { errorMessage, listFlows, quoteIdent, sql, type FlowInfo } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatAgo, formatDateTime } from "../lib/results";
import { openInQuery, takeIntent, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { confirmDanger } from "../ui/confirm";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, EmptyState, ErrorBox, KeyValue, Loading, SectionTitle } from "../ui/kit";
import { compactWorkspace } from "../ui/layout";

export const FLOW_TEMPLATE = `-- A flow keeps a sink table up to date from its source as data arrives.
-- Docs: https://docs.greptime.com/user-guide/flow-computation/overview
CREATE FLOW IF NOT EXISTS cpu_5m
SINK TO cpu_5m_sink
EXPIRE AFTER '1 day'::INTERVAL
COMMENT 'average CPU per host, 5 minute buckets'
AS
SELECT
  host,
  avg(cpu) AS avg_cpu,
  max(cpu) AS max_cpu,
  date_bin('5 minutes'::INTERVAL, greptime_timestamp) AS time_window
FROM host_stats
GROUP BY host, time_window;`;

export function FlowsPage() {
  const flows = signal<FlowInfo[]>([]);
  const loading = signal(true);
  const error = signal<string | null>(null);
  const selected = signal<string | null>(takeIntent("flow") ?? null);
  const busy = signal(false);

  const begin = latest();
  const load = async () => {
    const current = begin();
    loading.set(true);
    error.set(null);
    try {
      const found = await listFlows(connection());
      if (!current()) return;
      flows.set(found);
      if (!flows().some((f) => f.name === selected())) selected.set(flows()[0]?.name ?? null);
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) loading.set(false);
    }
  };
  effect(() => {
    dbVersion();
    connection();
    untracked(() => void load());
  });

  const flow = () => flows().find((f) => f.name === selected()) ?? null;

  const drop = async () => {
    const f = flow();
    if (!f) return;
    if (!(await confirmDanger(`Drop flow ${f.name}?`, `The flow stops updating ${f.sink}. The sink table and its rows stay.`, "Drop flow"))) return;
    busy.set(true);
    try {
      await sql(connection(), `DROP FLOW ${quoteIdent(f.name)}`);
      toast("Flow dropped", "success", f.name);
      await load();
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };
  const flush = async () => {
    const f = flow();
    if (!f) return;
    try {
      await sql(connection(), `ADMIN FLUSH_FLOW('${f.name.replace(/'/g, "''")}')`);
      toast("Flow flushed", "success", `${f.sink} is up to date`);
      await load();
    } catch (e) {
      error.set(errorMessage(e));
    }
  };

  return (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 10 }}>
      <View class="flex-row items-center" style={{ gap: 8 }}>
        <View style={{ flex: 1 }} />
        <Button icon="refresh" variant="ghost" hint="Reload" onPress={() => void load()} testID="flows-reload" />
        <Button label="New flow" icon="plus" variant="primary" onPress={() => openInQuery(FLOW_TEMPLATE, false)} testID="flow-new" />
      </View>
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {loading() && !flows().length ? (
        <Loading />
      ) : !flows().length ? (
        <EmptyState
          icon="flow"
          title="No flows in this database"
          hint="CREATE FLOW keeps a downsampled or aggregated table up to date as data arrives."
          action={<Button label="Write a flow" icon="code" variant="primary" onPress={() => openInQuery(FLOW_TEMPLATE, false)} />}
          testID="flows-empty"
        />
      ) : (
        <View style={{ flex: 1, flexDirection: compactWorkspace() ? "column" : "row", gap: 10, minHeight: 0 }}>
          <Card style={{ width: compactWorkspace() ? undefined : 300, height: compactWorkspace() ? 128 : undefined }} padded={false}>
            <List each={flows()} keyExtractor={(f) => f.name} style={{ flex: 1 }} testID="flow-list">
              {(f) => (
                <View
                  role="button"
                  accessibilityLabel={f().name}
                  accessibilityState={{ selected: selected() === f().name }}
                  onPress={() => selected.set(f().name)}
                  class={`border-b border-border px-3 py-2.5 ${selected() === f().name ? "bg-accent" : "hover:bg-accent"}`}
                  style={{ gap: 3 }}
                >
                  <View class="flex-row items-center" style={{ gap: 7 }}>
                    <Icon name="flow" size={14} color="primary" />
                    <Text class="font-mono text-sm font-medium text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                      {f().name}
                    </Text>
                  </View>
                  <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {`${f().sources} → ${f().sink}`}
                  </Text>
                  <Text class="text-xs text-muted-foreground" style={{ fontSize: 10 }}>
                    {f().lastRun ? `ran ${formatAgo(f().lastRun!)}` : "not run yet"}
                  </Text>
                </View>
              )}
            </List>
          </Card>
          {flow() ? (
            <Card style={{ flex: 1 }} padded={false} testID="flow-detail">
              <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10, padding: 12 }}>
              <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
                <Text class="font-mono text-base font-semibold text-foreground" style={{ flex: 1, minWidth: compactWorkspace() ? "100%" : 100, numberOfLines: 1 }} testID="flow-title">
                  {flow()!.name}
                </Text>
                <Button label="Flush" icon="refresh" variant="ghost" onPress={() => void flush()} hint="ADMIN FLUSH_FLOW: compute what is pending now" />
                <Button label="Drop" icon="trash" variant="ghost" busy={busy()} onPress={() => void drop()} testID="flow-drop" />
                <Button label="Query sink" icon="table" variant="primary" onPress={() => openInQuery(`SELECT * FROM ${quoteIdent(flow()!.sink.split(".").pop()!)} LIMIT 100;`)} testID="flow-query-sink" />
              </View>
              {flow()!.comment ? <Text class="text-sm text-muted-foreground">{flow()!.comment}</Text> : null}
              <View>
                <KeyValue label="Sources" value={flow()!.sources} mono />
                <KeyValue label="Sink table" value={flow()!.sink} mono />
                {flow()!.expireAfter != null ? <KeyValue label="Expire after" value={`${flow()!.expireAfter} s`} mono /> : null}
                {flow()!.created ? <KeyValue label="Created" value={formatDateTime(flow()!.created!)} /> : null}
                {flow()!.lastRun ? <KeyValue label="Last run" value={formatDateTime(flow()!.lastRun!)} /> : null}
              </View>
              <SectionTitle title="Definition" right={<Badge label="SQL" mono />} />
              <View class="rounded-md border border-border bg-muted/40" style={{ padding: 12 }}>
                <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="flow-sql">
                  {flow()!.definition}
                </Text>
              </View>
              </Scroll>
            </Card>
          ) : null}
        </View>
      )}
    </View>
  );
}
