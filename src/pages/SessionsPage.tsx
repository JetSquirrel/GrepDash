import { colorScheme, computed, effect, List, signal, Text, untracked, View, WebView } from "nsh";
import type { Span } from "nsh-o11y";
import { describe, errorMessage, sql, sqlRows, tables, timestampScale, toMillis, type Records } from "../lib/greptime";
import { latest } from "../lib/latest";
import { formatAgo, formatDateTime, formatDuration } from "../lib/results";
import { eventDetail, eventKind, foldRepeats, highlighted, holdsRecordings, playable, RECORDING_TABLE, recordingSql, replayHtml, rrwebEvents, sessionEventsSql, sessionSource, sessionsSql, type EventKind, type SessionSource, type SessionSummary } from "../lib/sessions";
import { spansFromRecords, TRACES_TABLE } from "../lib/traces";
import { openInQuery, openTrace } from "../state/app";
import { connection, dbVersion } from "../state/connection";
import { Icon, type IconName } from "../ui/icons";
import { Badge, Button, Card, EmptyState, ErrorBox, Loading, Segmented, TextField, type Tone } from "../ui/kit";
import { compactWorkspace, WorkspaceSplit } from "../ui/layout";
import { rangeSeconds, TimeRangePicker } from "../ui/TimeRange";

const KIND: Record<EventKind, { icon: IconName; tone: Tone; label: string }> = {
  error: { icon: "alert", tone: "danger", label: "error" },
  navigation: { icon: "external", tone: "primary", label: "page" },
  click: { icon: "dot", tone: "success", label: "action" },
  request: { icon: "link", tone: "neutral", label: "request" },
  other: { icon: "traces", tone: "neutral", label: "span" },
};

interface SessionEvent {
  span: Span;
  traceId: string;
  kind: EventKind;
  /** The element, page or URL it was about. */
  detail: string;
  /** How many spans of the same moment it stands for. */
  times: number;
}

// Kept across page changes.
const range = signal("1h");
const search = signal("");
const errorsOnly = signal<"all" | "error">("all");

export function SessionsPage() {
  /** null until the spans are looked at; false when none carries a session. */
  const available = signal<boolean | null>(null);
  const source = signal<SessionSource | null>(null);
  const canReplay = signal(false);
  const sessions = signal<SessionSummary[]>([]);
  const loading = signal(false);
  const error = signal<string | null>(null);
  const openId = signal<string | null>(null);
  const events = signal<SessionEvent[]>([]);
  const eventsLoading = signal(false);
  const show = signal<"highlighted" | "all">("highlighted");
  const tab = signal<"events" | "replay">("events");
  /** The page that plays the open session's recording; "" when it has none. */
  const replay = signal<string | null>(null);
  const replayNote = signal("");
  const showDetail = signal(false);
  let lastSql = "";

  const beginDb = latest();
  const beginList = latest();
  const beginOpen = latest();

  const load = async () => {
    const src = source();
    if (!src) return;
    const current = beginList();
    loading.set(true);
    error.set(null);
    try {
      lastSql = sessionsSql(src, { sinceSeconds: rangeSeconds(range()), search: search(), errorsOnly: errorsOnly() === "error", limit: 200 });
      const r = await sql(connection(), lastSql);
      if (!current()) return;
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      const at = (name: string) => out?.columns.findIndex((c) => c.name === name) ?? -1;
      const [si, st, en, ev, er, tr, us] = ["session", "started", "ended", "events", "errors", "traces", "session_user"].map(at);
      const scale = (i: number) => timestampScale(out?.columns[i]?.data_type ?? "") ?? 1e-6;
      sessions.set(
        (out?.rows ?? []).map((row) => ({
          id: String(row[si]),
          start: toMillis(row[st], scale(st)),
          end: toMillis(row[en], scale(en)),
          events: Number(row[ev]) || 0,
          errors: Number(row[er]) || 0,
          traces: Number(row[tr]) || 0,
          user: us >= 0 && row[us] != null && row[us] !== "" ? String(row[us]) : undefined,
        })),
      );
      if (!openId() && sessions()[0] && !compactWorkspace()) void open((sessions().find((s) => s.errors) ?? sessions()[0]).id);
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) loading.set(false);
    }
  };

  const loadReplay = async (id: string, current: () => boolean) => {
    replay.set(null);
    replayNote.set("");
    if (!canReplay()) return replay.set("");
    try {
      const rows = await sqlRows(connection(), recordingSql(id));
      if (!current()) return;
      const { events: rr, lost } = rrwebEvents(rows);
      if (!playable(rr)) {
        replayNote.set(rr.length ? "The recording has no full snapshot of the page to start from." : "");
        return replay.set("");
      }
      replayNote.set(`${rr.length.toLocaleString()} recorded events${lost ? `, ${lost} unreadable` : ""}`);
      replay.set(replayHtml(rr, colorScheme() === "dark"));
    } catch (e) {
      if (!current()) return;
      replayNote.set(errorMessage(e));
      replay.set("");
    }
  };

  const open = async (id: string) => {
    const src = source();
    if (!src) return;
    const current = beginOpen();
    openId.set(id);
    showDetail.set(true);
    eventsLoading.set(true);
    tab.set("events");
    void loadReplay(id, current);
    try {
      const r = await sql(connection(), sessionEventsSql(src, id));
      if (!current()) return;
      const out = r.outputs.find((o): o is Records => o.kind === "records");
      const ti = out?.columns.findIndex((c) => c.name === "trace_id") ?? -1;
      const spans = out ? spansFromRecords(out) : [];
      events.set(spans.map((span, i) => {
        const kind = eventKind(span);
        return { span, traceId: String(out!.rows[i][ti] ?? ""), kind, detail: eventDetail(span, kind), times: 1 };
      }));
    } catch (e) {
      if (current()) error.set(errorMessage(e));
    } finally {
      if (current()) eventsLoading.set(false);
    }
  };

  effect(() => {
    dbVersion();
    const c = connection();
    untracked(() => {
      const current = beginDb();
      available.set(null);
      openId.set(null);
      tables(c, c.database)
        .then(async (ts) => {
          if (!current()) return;
          const src = ts.some((t) => t.name === TRACES_TABLE) ? sessionSource(await describe(c, c.database, TRACES_TABLE)) : null;
          const recordings = ts.some((t) => t.name === RECORDING_TABLE) ? holdsRecordings(await describe(c, c.database, RECORDING_TABLE).catch(() => [])) : false;
          if (!current()) return;
          source.set(src);
          canReplay.set(recordings);
          available.set(!!src);
          if (src) void load();
        })
        .catch((e) => current() && error.set(errorMessage(e)));
    });
  });

  const session = () => sessions().find((s) => s.id === openId()) ?? null;
  const shown = computed(() => (show() === "all" ? events() : foldRepeats(events().filter((e) => highlighted(e.kind)))));
  const startOf = () => events()[0]?.span.start ?? session()?.start ?? 0;

  const listPane = () => (
    <Card style={{ flex: 1 }} padded={false}>
      <View class="flex-row items-center border-b border-border" style={{ height: 38, paddingHorizontal: 12, gap: 8 }}>
        <Text class="text-sm font-medium text-foreground" style={{ flex: 1 }} testID="session-count">
          {`${sessions().length} ${sessions().length === 1 ? "session" : "sessions"}`}
        </Text>
        {sessions().some((s) => s.errors) ? <Badge label={`${sessions().filter((s) => s.errors).length} with errors`} tone="danger" /> : null}
      </View>
      {loading() && !sessions().length ? (
        <Loading label="Finding sessions…" />
      ) : !sessions().length ? (
        <EmptyState icon="search" title="No sessions in this range" hint="Widen the time range or clear the search." />
      ) : (
        <List each={sessions()} keyExtractor={(s) => s.id} style={{ flex: 1 }} testID="session-list">
          {(s) => (
            <View
              role="button"
              accessibilityLabel={`Session ${s().user ?? s().id}`}
              accessibilityState={{ selected: openId() === s().id }}
              onPress={() => void open(s().id)}
              class={`border-b border-border px-3 py-2 ${openId() === s().id ? "bg-accent" : "hover:bg-accent"}`}
              style={{ gap: 3 }}
            >
              <View class="flex-row items-center" style={{ gap: 6 }}>
                <Text class="text-sm font-medium text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                  {s().user ?? "Anonymous"}
                </Text>
                {s().errors ? <Badge label={`${s().errors} ${s().errors === 1 ? "error" : "errors"}`} tone="danger" /> : null}
                <Text class="text-xs text-muted-foreground">{formatAgo(s().start)}</Text>
              </View>
              <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                {`${formatDuration(Math.max(0, s().end - s().start))}  ·  ${s().events} events  ·  ${s().traces} traces  ·  ${s().id.slice(0, 12)}`}
              </Text>
            </View>
          )}
        </List>
      )}
    </Card>
  );

  const eventRow = (e: () => SessionEvent) => (
    <View
      role="button"
      testID="session-event"
      accessibilityLabel={`${KIND[e().kind].label}: ${e().span.name}`}
      onPress={() => e().traceId && openTrace(e().traceId)}
      class="flex-row items-center border-b border-border px-3 hover:bg-accent"
      style={{ gap: 10, height: 34, pointerEvents: "box-only" }}
    >
      <Text class="font-mono text-xs text-muted-foreground" style={{ width: 64, textAlign: "right" }}>
        {`+${formatDuration(Math.max(0, e().span.start - startOf()))}`}
      </Text>
      <Icon name={KIND[e().kind].icon} size={14} color={e().kind === "error" ? "destructive" : e().kind === "navigation" ? "primary" : "muted-foreground"} />
      <View style={{ width: 62 }}>
        <Badge label={KIND[e().kind].label} tone={KIND[e().kind].tone} />
      </View>
      <Text class={`font-mono text-xs ${e().kind === "error" ? "text-destructive" : "text-foreground"}`} style={{ numberOfLines: 1, flexShrink: 0 }}>
        {e().times > 1 ? `${e().span.name} ×${e().times}` : e().span.name}
      </Text>
      <Text class="font-mono text-xs text-muted-foreground" style={{ flex: 1, numberOfLines: 1 }} testID="session-event-detail">
        {e().detail}
      </Text>
      <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, maxWidth: 140 }}>
        {e().span.service}
      </Text>
      <Text class="font-mono text-xs text-muted-foreground" style={{ width: 64, textAlign: "right" }}>
        {formatDuration(e().span.duration)}
      </Text>
    </View>
  );

  const replayPane = () =>
    replay() === null ? (
      <Loading label="Looking for a recording…" />
    ) : replay() === "" ? (
      <EmptyState
        icon="play"
        title="No recording of this session"
        hint={
          replayNote() ||
          `A session can be replayed when its page recorded itself with rrweb and sent the events as OTLP logs (the HyperDX browser SDK does) into ${RECORDING_TABLE}. The events on the other tab are from its traces and need no recording.`
        }
        testID="session-no-replay"
      />
    ) : (
      <View style={{ flex: 1 }} testID="session-replay">
        <Text class="text-xs text-muted-foreground" style={{ paddingHorizontal: 12, paddingVertical: 6 }}>
          {`${replayNote()}  ·  the player is loaded from cdn.jsdelivr.net`}
        </Text>
        <WebView html={replay()!} allowNavigation={["cdn.jsdelivr.net"]} incognito style={{ flex: 1 }} onError={(e) => replayNote.set(e.message)} />
      </View>
    );

  const detailPane = () => (
    <Card style={{ flex: 1 }} padded={false}>
      {!session() ? (
        <EmptyState icon="logs" title="No session open" hint="Pick a session on the left." />
      ) : (
        <View style={{ flex: 1 }} testID="session-detail">
          <View style={{ padding: 12, gap: 8 }}>
            <View class="flex-row items-center" style={{ gap: 8 }}>
              <Text class="text-sm font-semibold text-foreground" style={{ flex: 1, numberOfLines: 1 }} testID="session-title">
                {session()!.user ?? "Anonymous"}
              </Text>
              <Segmented
                value={tab()}
                options={[
                  { value: "events", label: "Events" },
                  { value: "replay", label: "Replay", icon: "play" },
                ]}
                onChange={(v) => tab.set(v)}
                size="sm"
                testID="session-tab"
              />
            </View>
            <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
              <Badge label={formatDuration(Math.max(0, session()!.end - session()!.start))} tone="primary" />
              <Badge label={`${session()!.events} events`} />
              <Badge label={`${session()!.traces} traces`} />
              {session()!.errors ? <Badge label={`${session()!.errors} errors`} tone="danger" /> : null}
              <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1, flexShrink: 1 }}>{`${session()!.id} · ${formatDateTime(session()!.start)}`}</Text>
            </View>
          </View>
          {tab() === "replay" ? (
            replayPane()
          ) : (
            <View style={{ flex: 1 }}>
              <View class="flex-row items-center border-y border-border bg-muted/40" style={{ paddingHorizontal: 12, height: 36, gap: 8 }}>
                <Text class="text-xs text-muted-foreground" style={{ flex: 1 }} testID="session-shown">
                  {`${shown().length} of ${events().length} events`}
                </Text>
                <Segmented
                  value={show()}
                  options={[
                    { value: "highlighted", label: "Highlighted" },
                    { value: "all", label: "All events" },
                  ]}
                  onChange={(v) => show.set(v)}
                  size="sm"
                  testID="session-show"
                />
              </View>
              {eventsLoading() ? (
                <Loading label="Loading the session…" />
              ) : !shown().length ? (
                <EmptyState icon="info" title="Nothing highlighted" hint="No page loads, actions or errors among this session's spans. All events lists every span." />
              ) : (
                <List each={shown()} keyExtractor={(e) => e.span.spanId} style={{ flex: 1 }} testID="session-events">
                  {eventRow}
                </List>
              )}
            </View>
          )}
        </View>
      )}
    </Card>
  );

  const content = () => (
    <View style={{ flex: 1, padding: compactWorkspace() ? 10 : 16, gap: 8 }}>
      {compactWorkspace() && showDetail() ? (
        <View style={{ alignSelf: "flex-start" }}>
          <Button label="Sessions" icon="chevronLeft" variant="ghost" onPress={() => showDetail.set(false)} testID="session-back" />
        </View>
      ) : (
        <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
          <TextField value={search()} onChange={(v) => search.set(v)} onSubmit={() => void load()} placeholder="User or session id…" icon="search" testID="session-search" />
          <Segmented value={errorsOnly()} options={[{ value: "all", label: "All" }, { value: "error", label: "With errors" }]} onChange={(v) => (errorsOnly.set(v), void load())} testID="session-status" />
          <TimeRangePicker value={range()} onChange={(id) => (range.set(id), void load())} />
          <Button label="Search" icon="search" variant="primary" busy={loading()} onPress={() => void load()} testID="session-find" />
          <Button icon="query" variant="ghost" hint="Open search in Tables SQL" onPress={() => lastSql && openInQuery(lastSql)} testID="sessions-open-query" />
        </View>
      )}
      {error() ? <ErrorBox message={error()!} onDismiss={() => error.set(null)} /> : null}
      <WorkspaceSplit size={400} minSide={300} minMain={420} compactSide={!showDetail()} compactMain={showDetail()} side={listPane()} main={detailPane()} />
    </View>
  );

  return (
    <View style={{ flex: 1 }}>
      {available() === null ? (
        error() ? (
          <View style={{ padding: 16 }}>
            <ErrorBox message={error()!} />
          </View>
        ) : (
          <Loading />
        )
      ) : available() === false ? (
        <EmptyState
          icon="logs"
          title="No client sessions in this database"
          hint={`A session is the spans of ${TRACES_TABLE} that share a session id. Send the browser's traces with the attribute session.id (OpenTelemetry's web SDK) or rum.sessionId (the HyperDX browser SDK) to ${connection().url}/v1/otlp/v1/traces.`}
          testID="sessions-empty"
        />
      ) : (
        content()
      )}
    </View>
  );
}
