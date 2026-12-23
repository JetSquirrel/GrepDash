import { cleanup, computed, effect, List, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import { errorMessage, sql, type Records } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatAgo, formatDateTime } from "../lib/results";
import { createTriggerSql, dropTriggerSql, emptyTrigger, listAlerts, listTriggers, noTriggers, shortDuration, TRIGGER_DOCS, triggerProblems, type AlertInfo, type AlertStatus, type TriggerDraft, type TriggerInfo } from "../lib/triggers";
import { openInQuery, takeIntent, toast } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { confirmDanger } from "../ui/confirm";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, Dropdown, EmptyState, ErrorBox, KeyValue, Loading, SectionTitle, StatusDot, TextArea, TextField, type Tone } from "../ui/kit";
import { compactWorkspace } from "../ui/layout";

const STATUS_TONE: Record<AlertStatus, Tone> = { FIRING: "danger", PENDING: "warning", INACTIVE: "neutral" };

const EVERY = [30, 60, 300, 900, 3600];
const HOLD = [0, 60, 180, 300, 900, 3600];
const durations = (list: number[], zero: string) => list.map((s) => ({ value: String(s), title: s === 0 ? zero : shortDuration(s) }));
const SEVERITIES = ["info", "warning", "critical"].map((s) => ({ value: s, title: s }));

/** How often the alerts are read again while the page is open. */
const REFRESH_MS = 30_000;

function Pairs(props: { of: Record<string, string>; tone?: Tone }) {
  return (
    <View class="flex-row flex-wrap" style={{ gap: 4 }}>
      <Each of={Object.entries(props.of)}>{(kv) => <Badge label={`${kv()[0]}=${kv()[1]}`} tone={props.tone} mono />}</Each>
    </View>
  );
}

export function AlertsPage() {
  /** null until the first answer; false when the database has no triggers at all. */
  const supported = signal<boolean | null>(null);
  const triggers = signal<TriggerInfo[]>([]);
  const alerts = signal<AlertInfo[]>([]);
  const loading = signal(true);
  const error = signal<string | null>(null);
  const selected = signal<string | null>(null);
  const draft = signal<TriggerDraft | null>(null);
  /** Whether the form is open: the page changes with this, not with each key typed into the draft. */
  const editing = computed(() => draft() !== null);
  const busy = signal(false);
  /** What the draft's query finds now: the rows that would be alerts. */
  const tried = signal<string | null>(null);

  const begin = latest();
  const load = async (quiet = false) => {
    const current = begin();
    if (!quiet) loading.set(true);
    if (!quiet) error.set(null);
    try {
      const c = connection();
      const [ts, as] = await Promise.all([listTriggers(c), listAlerts(c)]);
      if (!current()) return;
      supported.set(true);
      triggers.set(ts);
      alerts.set(as);
      if (!ts.some((t) => t.name === selected())) selected.set(as.find((a) => a.status === "FIRING")?.trigger ?? ts[0]?.name ?? null);
    } catch (e) {
      if (!current()) return;
      if (noTriggers(e)) supported.set(false);
      else if (!quiet) error.set(errorMessage(e));
    } finally {
      if (current()) loading.set(false);
    }
  };
  effect(() => {
    dbVersion();
    connection();
    untracked(() => {
      const fromIntent = takeIntent("alert");
      if (fromIntent) draft.set({ ...emptyTrigger(), ...fromIntent });
      void load();
    });
  });
  const timer = setInterval(() => supported() && !draft() && void load(true), REFRESH_MS);
  cleanup(() => clearInterval(timer));

  const trigger = () => triggers().find((t) => t.name === selected()) ?? null;
  const alertsOf = (name: string) => alerts().filter((a) => a.trigger === name);
  const countOf = (status: AlertStatus, name?: string) => alerts().filter((a) => a.status === status && (!name || a.trigger === name)).length;
  /** The worst state among a trigger's alerts. */
  const stateOf = (name: string): AlertStatus => (countOf("FIRING", name) ? "FIRING" : countOf("PENDING", name) ? "PENDING" : "INACTIVE");

  const edit = (p: Partial<TriggerDraft>) => {
    draft.set({ ...draft()!, ...p });
    if (p.query != null) tried.set(null);
  };
  const problems = () => (draft() ? triggerProblems(draft()!) : []);

  const tryQuery = async () => {
    const d = draft();
    if (!d) return;
    busy.set(true);
    error.set(null);
    try {
      const r = await sql(connection(), d.query.trim().replace(/;+\s*$/, ""));
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      const n = out?.rows.length ?? 0;
      tried.set(n === 0 ? "No rows now: nothing would alert." : `${n.toLocaleString()} ${n === 1 ? "row" : "rows"} now: ${n === 1 ? "it" : "each"} would be an alert.`);
    } catch (e) {
      tried.set(null);
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  const create = async () => {
    const d = draft();
    if (!d || problems().length) return;
    busy.set(true);
    error.set(null);
    try {
      await sql(connection(), createTriggerSql(d));
      toast("Alert created", "success", d.name.trim());
      selected.set(d.name.trim());
      draft.set(null);
      await load();
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  const drop = async () => {
    const t = trigger();
    if (!t) return;
    if (!(await confirmDanger(`Delete alert ${t.name}?`, "The database stops running its query and sending its notifications. Alerts it is holding are dropped with it.", "Delete alert"))) return;
    busy.set(true);
    try {
      await sql(connection(), dropTriggerSql(t.name));
      toast("Alert deleted", "success", t.name);
      await load();
    } catch (e) {
      error.set(errorMessage(e));
    } finally {
      busy.set(false);
    }
  };

  const startNew = () => {
    tried.set(null);
    error.set(null);
    draft.set(emptyTrigger());
  };

  const form = () => {
    const d = () => draft()!;
    return (
      <Card style={{ flex: 1 }} padded={false} testID="alert-form">
        <Scroll style={{ flex: 1 }} contentStyle={{ gap: 12, padding: 14 }}>
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Text class="text-base font-semibold text-foreground" style={{ flex: 1 }}>
              New alert
            </Text>
            <Button label="Cancel" variant="ghost" onPress={() => draft.set(null)} testID="alert-cancel" />
            <Button label="Create alert" icon="check" variant="primary" disabled={problems().length > 0} busy={busy()} onPress={() => void create()} testID="alert-create" />
          </View>
          <TextField label="Name" value={d().name} onChange={(v) => edit({ name: v })} placeholder="load1_monitor" mono block testID="alert-name" />
          <TextArea label="Query: every row it returns is an alert" value={d().query} onChange={(v) => edit({ query: v })} minHeight={170} testID="alert-query" />
          <Text class="text-xs text-muted-foreground">
            A column named label_host becomes the alert's label host, and tells one alert from another. The other columns are added to its annotations.
          </Text>
          <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
            <Button label="Try the query" icon="play" variant="outline" size="sm" busy={busy()} onPress={() => void tryQuery()} testID="alert-try" />
            <Button label="Open in SQL" icon="query" variant="ghost" size="sm" onPress={() => openInQuery(d().query, false)} />
            {tried() ? (
              <Text class="text-xs text-foreground" testID="alert-tried">
                {tried()}
              </Text>
            ) : null}
          </View>
          <View class="flex-row flex-wrap" style={{ gap: 10 }}>
            <Dropdown label="Run every" value={String(d().everySeconds)} items={durations(EVERY, "")} onChange={(v) => edit({ everySeconds: Number(v) })} width={130} testID="alert-every" />
            <Dropdown label="Fire after" value={String(d().forSeconds)} items={durations(HOLD, "at once")} onChange={(v) => edit({ forSeconds: Number(v) })} width={130} testID="alert-for" />
            <Dropdown label="Keep firing for" value={String(d().keepFiringSeconds)} items={durations(HOLD, "no longer")} onChange={(v) => edit({ keepFiringSeconds: Number(v) })} width={130} testID="alert-keep" />
            <Dropdown label="Severity" value={d().severity} items={SEVERITIES} onChange={(v) => edit({ severity: v ?? "" })} width={130} testID="alert-severity" />
          </View>
          <TextField label="Summary (an annotation sent with each alert)" value={d().summary} onChange={(v) => edit({ summary: v })} placeholder="Load is high on this host" block testID="alert-summary" />
          <SectionTitle title="Notify" />
          <View class="flex-row flex-wrap" style={{ gap: 10 }}>
            <TextField label="Webhook name" value={d().webhookName} onChange={(v) => edit({ webhookName: v })} width={180} mono testID="alert-webhook-name" />
            <TextField label="Webhook URL (Alertmanager's payload)" value={d().webhookUrl} onChange={(v) => edit({ webhookUrl: v })} placeholder="http://localhost:9093" mono testID="alert-webhook-url" />
          </View>
          {!d().webhookUrl.trim() ? <Text class="text-xs text-muted-foreground">Without a webhook the alert shows here and is sent nowhere.</Text> : null}
          {problems().length ? (
            <Text class="text-xs text-warning" testID="alert-problems">
              {problems().join(" · ")}
            </Text>
          ) : null}
          <SectionTitle title="Statement" right={<Badge label="SQL" mono />} />
          <View class="rounded-md border border-border bg-muted/40" style={{ padding: 12 }}>
            <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="alert-sql">
              {createTriggerSql(d())}
            </Text>
          </View>
        </Scroll>
      </Card>
    );
  };

  const alertRow = (a: () => AlertInfo) => (
    <View class="border-b border-border" style={{ gap: 5, paddingVertical: 8 }} testID="alert-instance">
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <Badge label={a().status} tone={STATUS_TONE[a().status]} />
        <Text class="text-xs text-muted-foreground">
          {[
            a().activeAt ? `active ${formatAgo(a().activeAt!)}` : "",
            a().firedAt ? `fired ${formatAgo(a().firedAt!)}` : "",
            a().resolvedAt ? `resolved ${formatAgo(a().resolvedAt!)}` : "",
            a().lastSentAt ? `sent ${formatAgo(a().lastSentAt!)}` : "",
          ]
            .filter(Boolean)
            .join("  ·  ")}
        </Text>
      </View>
      <Pairs of={a().labels} tone="primary" />
      <Pairs of={a().annotations} />
    </View>
  );

  const detail = () => {
    const t = () => trigger()!;
    return (
      <Card style={{ flex: 1 }} padded={false} testID="alert-detail">
        <Scroll style={{ flex: 1 }} contentStyle={{ gap: 10, padding: 14 }}>
          <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
            <StatusDot tone={STATUS_TONE[stateOf(t().name)]} size={10} />
            <Text class="font-mono text-base font-semibold text-foreground" style={{ flex: 1, minWidth: 100, numberOfLines: 1 }} testID="alert-title">
              {t().name}
            </Text>
            <Button label="Delete" icon="trash" variant="ghost" busy={busy()} onPress={() => void drop()} testID="alert-drop" />
            <Button label="Run the query" icon="query" variant="primary" hint="Open the query in SQL: the rows it returns now would be alerts" onPress={() => openInQuery(t().query)} testID="alert-run" />
          </View>
          <View>
            <KeyValue label="Runs every" value={shortDuration(t().interval)} mono />
            <KeyValue label="Fires after" value={t().for ? shortDuration(t().for) : "at once"} mono />
            <KeyValue label="Keeps firing for" value={t().keepFiringFor ? shortDuration(t().keepFiringFor) : "no longer"} mono />
            <KeyValue label="Notifies" value={t().channels.length ? t().channels.map((c) => `${c.name}${c.url ? ` → ${c.url}` : ""}`).join(", ") : "nobody"} mono />
          </View>
          {Object.keys(t().labels).length ? <Pairs of={t().labels} tone="primary" /> : null}
          {Object.keys(t().annotations).length ? <Pairs of={t().annotations} /> : null}
          <SectionTitle title={`Alerts (${alertsOf(t().name).length})`} />
          {!alertsOf(t().name).length ? (
            <Text class="text-xs text-muted-foreground" testID="alert-none">
              No alerts: the query has returned no rows.
            </Text>
          ) : (
            <View>
              <Each of={alertsOf(t().name)} key={(a) => JSON.stringify(a.labels)}>
                {alertRow}
              </Each>
            </View>
          )}
          <SectionTitle title="Query" right={<Badge label="SQL" mono />} />
          <View class="rounded-md border border-border bg-muted/40" style={{ padding: 12 }}>
            <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="alert-query-text">
              {t().query}
            </Text>
          </View>
        </Scroll>
      </Card>
    );
  };

  const list = () => (
    <Card style={{ width: compactWorkspace() ? undefined : 300, height: compactWorkspace() ? 128 : undefined }} padded={false}>
      <List each={triggers()} keyExtractor={(t) => t.name} style={{ flex: 1 }} testID="alert-list">
        {(t) => (
          <View
            role="button"
            accessibilityLabel={t().name}
            accessibilityState={{ selected: !draft() && selected() === t().name }}
            onPress={() => {
              draft.set(null);
              selected.set(t().name);
            }}
            class={`border-b border-border px-3 py-2.5 ${!draft() && selected() === t().name ? "bg-accent" : "hover:bg-accent"}`}
            style={{ gap: 4 }}
          >
            <View class="flex-row items-center" style={{ gap: 7 }}>
              <StatusDot tone={STATUS_TONE[stateOf(t().name)]} />
              <Text class="font-mono text-sm font-medium text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                {t().name}
              </Text>
              {countOf("FIRING", t().name) ? <Badge label={`${countOf("FIRING", t().name)} firing`} tone="danger" /> : countOf("PENDING", t().name) ? <Badge label={`${countOf("PENDING", t().name)} pending`} tone="warning" /> : null}
            </View>
            <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
              {`every ${shortDuration(t().interval)}${t().labels.severity ? `  ·  ${t().labels.severity}` : ""}${t().channels.length ? `  ·  → ${t().channels.map((c) => c.name).join(", ")}` : ""}`}
            </Text>
          </View>
        )}
      </List>
    </Card>
  );

  return (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 10 }}>
      <View class="flex-row items-center" style={{ gap: 8, minHeight: 32 }}>
        {supported() ? (
          <View class="flex-row items-center" style={{ gap: 6 }} testID="alert-summary-line">
            <Icon name="alert" size={15} color={countOf("FIRING") ? "destructive" : "muted-foreground"} />
            <Text class="text-sm text-foreground">{`${countOf("FIRING")} firing  ·  ${countOf("PENDING")} pending  ·  ${triggers().length} ${triggers().length === 1 ? "alert rule" : "alert rules"}`}</Text>
          </View>
        ) : null}
        <View style={{ flex: 1 }} />
        <Button icon="refresh" variant="ghost" hint="Reload" onPress={() => void load()} testID="alerts-reload" />
        {supported() ? <Button label="New alert" icon="plus" variant="primary" onPress={startNew} testID="alert-new" /> : null}
      </View>
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      {supported() === false ? (
        <EmptyState
          icon="alert"
          title="This GreptimeDB has no triggers"
          hint="Alerts are GreptimeDB triggers: a query the database runs at an interval, sending its rows to a webhook as alerts. They are part of GreptimeDB Enterprise; this server answers that it does not have them."
          action={<Button label="About triggers" icon="external" variant="outline" onPress={() => void openUrl(TRIGGER_DOCS)} testID="alert-docs" />}
          testID="alerts-unsupported"
        />
      ) : loading() && supported() === null ? (
        <Loading />
      ) : editing() ? (
        <View style={{ flex: 1, flexDirection: compactWorkspace() ? "column" : "row", gap: 10, minHeight: 0 }}>
          {triggers().length && !compactWorkspace() ? list() : null}
          {form()}
        </View>
      ) : !triggers().length ? (
        <EmptyState
          icon="alert"
          title="No alerts yet"
          hint="An alert is a query the database runs at an interval. Each row it returns is an alert, pending and then firing, sent to a webhook."
          action={<Button label="New alert" icon="plus" variant="primary" onPress={startNew} />}
          testID="alerts-empty"
        />
      ) : (
        <View style={{ flex: 1, flexDirection: compactWorkspace() ? "column" : "row", gap: 10, minHeight: 0 }}>
          {list()}
          {trigger() ? detail() : null}
        </View>
      )}
    </View>
  );
}
