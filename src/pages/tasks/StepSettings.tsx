import { Picker, Scroll, Text, View, type JSX } from "nsh";
import { errorMessage } from "../../lib/greptime";
import {
  ANOMALY_METHODS,
  fulltextIndexSql,
  importPipelineName,
  isNumericSql,
  isStringSql,
  importPipelineYaml,
  moduleDef,
  parseRecords,
  parseTime,
  sampleLogs,
  TIME_FORMATS,
  type AggFn,
  type AnomalyMethod,
  type Condition,
  type Draft,
  type Field,
  type FieldType,
  type FilterOp,
  type Issue,
  type MappedField,
  type ModuleKind,
  type Settings,
  type Step,
  type TimeFormat,
} from "../../lib/workflow";
import { toast } from "../../state/app";
import { Icon, type IconName } from "../../ui/icons";
import { Badge, Button, Dropdown, Segmented, TextArea, TextField } from "../../ui/kit";
import { compactWorkspace } from "../../ui/layout";

/** What a settings editor reads and writes: the step's current settings, the fields reaching it, its issues. */
export interface StepEditor<K extends ModuleKind> {
  settings: () => Settings[K];
  change: (patch: Partial<Settings[K]>) => void;
  upstream: () => Field[];
  tables: () => string[];
  draft: () => Draft;
}

/** Settings for the step a user selected. Shared by the task templates and the step editor. */
export function StepSettings(props: { step: { id: string; module: ModuleKind }; draft: () => Draft; upstream: () => Field[]; tables: () => string[]; issues: () => Issue[]; change: (stepId: string, patch: object) => void; footer?: JSX.Element }) {
  const step = () => props.draft().steps.find((s) => s.id === props.step.id) as Step | undefined;
  const editor = <K extends ModuleKind>(): StepEditor<K> => ({
    settings: () => (step()?.settings ?? moduleDef(props.step.module).defaults()) as Settings[K],
    change: (patch) => props.change(props.step.id, patch),
    upstream: props.upstream,
    tables: props.tables,
    draft: props.draft,
  });
  const def = moduleDef(props.step.module);
  const body = () => {
    switch (props.step.module) {
      case "source":
        return <SourceSettings e={editor<"source">()} />;
      case "mapping":
        return <MappingSettings e={editor<"mapping">()} />;
      case "timestamp":
        return <TimestampSettings e={editor<"timestamp">()} />;
      case "target":
        return <TargetSettings e={editor<"target">()} />;
      case "source_table":
      case "table":
        return <TableSettings e={editor<"table">()} />;
      case "time_column":
        return <ColumnSettings e={editor<"time_column">()} label="Time column" prefer={(f) => f.semantic === "TIMESTAMP"} testID="time-column" />;
      case "window":
        return <WindowSettings e={editor<"window">()} />;
      case "group_by":
        return <GroupSettings e={editor<"group_by">()} />;
      case "aggregate":
        return <AggregateSettings e={editor<"aggregate">()} />;
      case "result_table":
        return <ResultTableSettings e={editor<"result_table">()} />;
      case "columns":
        return <ColumnsSettings e={editor<"columns">()} />;
      case "filter":
        return <FilterSettings e={editor<"filter">()} />;
      case "limit":
        return <LimitSettings e={editor<"limit">()} />;
      case "range":
        return <RangeSettings e={editor<"range">()} />;
      case "score":
        return <ScoreSettings e={editor<"score">()} />;
      case "search":
        return <SearchSettings e={editor<"search">()} />;
      case "retention_scope":
        return <RetentionScopeSettings e={editor<"retention_scope">()} />;
      case "ttl":
        return <TtlSettings e={editor<"ttl">()} />;
    }
  };
  const stepIssues = () => props.issues().filter((i) => i.step === props.step.id && i.record === undefined);
  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: compactWorkspace() ? 10 : 16, gap: 12 }} testID="step-settings">
      <View class="flex-row items-center" style={{ gap: 10 }}>
        <View class="rounded-md bg-accent" style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
          <Icon name={def.icon as IconName} size={17} color="primary" />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text class="text-sm font-semibold text-foreground" testID="step-title">
            {def.title}
          </Text>
          <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>
            {def.description}
          </Text>
        </View>
      </View>
      {body()}
      {stepIssues().length ? (
        <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" style={{ gap: 4 }} testID="step-issues">
          <Each of={stepIssues()}>
            {(i) => (
              <View class="flex-row items-center" style={{ gap: 8 }}>
                <Icon name="alert" size={14} color="destructive" />
                <Text class="text-xs text-destructive" style={{ flex: 1 }}>
                  {i().message}
                </Text>
              </View>
            )}
          </Each>
        </View>
      ) : null}
      {props.footer ?? null}
    </Scroll>
  );
}

// ---------------------------------------------------------------- Import JSON logs

function SourceSettings(props: { e: StepEditor<"source"> }) {
  const s = () => props.e.settings();
  const count = () => parseRecords(s().text, s().format).records.length;
  const loadFile = async () => {
    try {
      const [f] = await Picker.pickFiles({ multiple: false, maxSize: 16 * 1024 * 1024 });
      if (!f) return;
      if (f.status !== "read" || !f.file) return toast("File too large", "error", `${f.name}: ${Math.round(f.size / 1024 / 1024)} MB, the limit is 16 MB`);
      const text = await f.file.text();
      props.e.change({ text, format: text.trim().startsWith("[") ? "json" : "ndjson" });
      toast(`Loaded ${f.name}`, "success");
    } catch (e) {
      toast("Could not open the file", "error", errorMessage(e));
    }
  };
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <Segmented
          value={s().format}
          options={[
            { value: "ndjson", label: "NDJSON" },
            { value: "json", label: "JSON array" },
          ]}
          onChange={(format) => props.e.change({ format })}
          testID="source-format"
        />
        <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>{`${count()} ${count() === 1 ? "record" : "records"}`}</Text>
        <Button label="Example" icon="code" variant="ghost" size="sm" onPress={() => props.e.change({ text: sampleLogs(), format: "ndjson" })} testID="source-example" />
        <Button label="Open file…" icon="file" variant="ghost" size="sm" onPress={() => void loadFile()} testID="source-file" />
      </View>
      <TextArea value={s().text} onChange={(text) => props.e.change({ text })} placeholder='{"timestamp": "2026-01-01T00:00:00Z", "level": "info", "message": "hello"}' minHeight={160} testID="source-text" />
    </View>
  );
}

const FIELD_TYPES: { value: FieldType; title: string }[] = [
  { value: "string", title: "string" },
  { value: "int64", title: "int64" },
  { value: "float64", title: "float64" },
  { value: "boolean", title: "boolean" },
  { value: "json", title: "json" },
];

function MappingSettings(props: { e: StepEditor<"mapping"> }) {
  const fields = () => props.e.settings().fields;
  const set = (from: string, patch: Partial<MappedField>) => props.e.change({ fields: fields().map((f) => (f.from === from ? { ...f, ...patch } : f)) });
  const isTime = (from: string) => props.e.upstream().find((f) => f.name === from)?.type === "time";
  return (
    <View style={{ gap: 6 }} testID="mapping">
      <View class="flex-row items-center" style={{ gap: 8, paddingHorizontal: 4 }}>
        <Text class="text-xs font-medium text-muted-foreground" style={{ width: 28 }}>Keep</Text>
        <Text class="text-xs font-medium text-muted-foreground" style={{ width: compactWorkspace() ? 90 : 140 }}>Field</Text>
        <Text class="text-xs font-medium text-muted-foreground" style={{ flex: 1 }}>Column</Text>
        <Text class="text-xs font-medium text-muted-foreground" style={{ width: 110 }}>Type</Text>
        <Text class="text-xs font-medium text-muted-foreground" style={{ width: 104 }}>Index</Text>
      </View>
      <Each of={fields()} key={(f) => f.from}>
        {(f) => (
          <View class={`flex-row items-center rounded-md ${f().keep ? "" : "opacity-50"}`} style={{ gap: 8, paddingHorizontal: 4 }} testID={`map-${f().from}`}>
            <View style={{ width: 28 }}>
              <Button icon={f().keep ? "check" : "x"} size="sm" variant={f().keep ? "secondary" : "ghost"} hint={f().keep ? "Kept: press to drop" : "Dropped: press to keep"} onPress={() => set(f().from, { keep: !f().keep })} testID={`map-keep-${f().from}`} />
            </View>
            <Text class="font-mono text-xs text-foreground" style={{ width: compactWorkspace() ? 90 : 140, numberOfLines: 1 }}>
              {f().from}
            </Text>
            <TextField value={f().to} onChange={(to) => set(f().from, { to })} mono testID={`map-to-${f().from}`} />
            <View style={{ width: 110 }}>
              {isTime(f().from) ? <Badge label="time index" tone="primary" /> : <Dropdown value={f().type} items={FIELD_TYPES} onChange={(v) => v && set(f().from, { type: v as FieldType })} testID={`map-type-${f().from}`} />}
            </View>
            <View style={{ width: 104 }}>
              {isTime(f().from) ? null : (
                <Segmented
                  size="sm"
                  value={f().role}
                  options={[
                    { value: "tag", label: "Tag" },
                    { value: "field", label: "Field" },
                  ]}
                  onChange={(role) => set(f().from, { role })}
                  testID={`map-role-${f().from}`}
                />
              )}
            </View>
          </View>
        )}
      </Each>
      <Text class="text-xs text-muted-foreground">Tags identify a series and are indexed; fields hold values.</Text>
    </View>
  );
}

function TimestampSettings(props: { e: StepEditor<"timestamp"> }) {
  const s = () => props.e.settings();
  const sample = () => {
    const src = props.e.draft().steps.find((x) => x.module === "source") as Step<"source"> | undefined;
    const r = src ? parseRecords(src.settings.text, src.settings.format).records[0] : undefined;
    return r?.[s().field];
  };
  const parsed = () => {
    const v = sample();
    if (v === undefined) return "";
    const t = parseTime(v, s().format);
    return "ms" in t ? `${JSON.stringify(v)} → ${new Date(t.ms).toISOString()}` : `${JSON.stringify(v)} ${t.error.replace(/^".*?" /, "")}`;
  };
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <Dropdown label="Field" value={s().field || null} items={props.e.upstream().map((f) => ({ value: f.name, title: f.name }))} onChange={(v) => v && props.e.change({ field: v })} width={220} testID="timestamp-field" />
        <Dropdown label="Format" value={s().format} items={TIME_FORMATS.map((f) => ({ value: f.value, title: f.label }))} onChange={(v) => v && props.e.change({ format: v as TimeFormat })} width={220} testID="timestamp-format" />
      </View>
      {parsed() ? <Text class="font-mono text-xs text-muted-foreground" testID="timestamp-sample">{`First record: ${parsed()}`}</Text> : null}
    </View>
  );
}

function TargetSettings(props: { e: StepEditor<"target"> }) {
  const s = () => props.e.settings();
  const yaml = () => importPipelineYaml(props.e.draft());
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <TextField label="Table" value={s().table} onChange={(table) => props.e.change({ table })} mono width={240} testID="target-table" />
        <TextField label="Save the pipeline as" value={s().pipeline} onChange={(pipeline) => props.e.change({ pipeline })} placeholder={importPipelineName({ ...s(), pipeline: "" })} mono width={240} testID="target-pipeline" />
      </View>
      <Text class="text-xs text-muted-foreground">
        {`Previewing sends the records to GreptimeDB's pipeline dry run and writes nothing. Writing saves pipeline ${importPipelineName(s())} and writes the records to ${props.e.draft().connection.database}.${s().table || "?"}.`}
      </Text>
      <View style={{ gap: 4 }}>
        <Text class="text-xs font-medium text-muted-foreground">Generated pipeline</Text>
        <View class="rounded-md border border-border bg-muted/40" style={{ padding: 10 }}>
          <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="target-yaml">
            {yaml()}
          </Text>
        </View>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------- tables and columns

function TableSettings(props: { e: StepEditor<"table"> }) {
  return (
    <Dropdown
      label="Table"
      value={props.e.settings().table || null}
      items={props.e.tables().map((t) => ({ value: t, title: t }))}
      onChange={(v) => v && props.e.change({ table: v })}
      placeholder="Choose a table"
      width={320}
      searchable
      testID="table-select"
    />
  );
}

function ColumnSettings(props: { e: StepEditor<"time_column">; label: string; prefer: (f: Field) => boolean; testID: string }) {
  const items = () => [...props.e.upstream().filter(props.prefer), ...props.e.upstream().filter((f) => !props.prefer(f))].map((f) => ({ value: f.name, title: `${f.name}  ·  ${f.type}` }));
  return <Dropdown label={props.label} value={props.e.settings().column || null} items={items()} onChange={(v) => v && props.e.change({ column: v })} width={320} testID={props.testID} />;
}

const INTERVALS = ["10 seconds", "1 minute", "5 minutes", "15 minutes", "1 hour", "1 day"];
const LOOKBACKS = ["15 minutes", "1 hour", "6 hours", "1 day", "7 days"];

function WindowSettings(props: { e: StepEditor<"window"> }) {
  const s = () => props.e.settings();
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <Dropdown label="Window" value={s().interval} items={INTERVALS.map((v) => ({ value: v, title: v }))} onChange={(v) => v && props.e.change({ interval: v })} width={180} testID="window-interval" />
        <Dropdown label="Preview the last" value={s().lookback} items={LOOKBACKS.map((v) => ({ value: v, title: v }))} onChange={(v) => v && props.e.change({ lookback: v })} width={180} testID="window-lookback" />
      </View>
      <Text class="text-xs text-muted-foreground">The preview reads only the last period; a continuous aggregation covers all incoming data.</Text>
    </View>
  );
}

/** Toggle chips: several of a list, chosen. */
function Chips(props: { all: string[]; chosen: string[]; onChange: (v: string[]) => void; testID: string }) {
  return (
    <View class="flex-row flex-wrap" style={{ gap: 6 }} testID={props.testID}>
      <Each of={props.all}>
        {(c) => (
          <View
            role="checkbox"
            testID={`${props.testID}-${c()}`}
            accessibilityLabel={c()}
            accessibilityState={{ checked: props.chosen.includes(c()) }}
            onPress={() => props.onChange(props.chosen.includes(c()) ? props.chosen.filter((x) => x !== c()) : props.all.filter((x) => x === c() || props.chosen.includes(x)))}
            class={`flex-row items-center rounded-md border px-2 ${props.chosen.includes(c()) ? "border-primary bg-accent" : "border-border hover:bg-accent"}`}
            style={{ gap: 5, height: 26 }}
          >
            {props.chosen.includes(c()) ? <Icon name="check" size={12} color="primary" /> : null}
            <Text class={`font-mono text-xs ${props.chosen.includes(c()) ? "text-accent-foreground" : "text-foreground"}`}>{c()}</Text>
          </View>
        )}
      </Each>
      {props.all.length ? null : <Text class="text-xs text-muted-foreground">Choose a table first.</Text>}
    </View>
  );
}

function GroupSettings(props: { e: StepEditor<"group_by"> }) {
  const candidates = () => props.e.upstream().filter((f) => f.semantic !== "TIMESTAMP").map((f) => f.name);
  return (
    <View style={{ gap: 8 }}>
      <Chips all={candidates()} chosen={props.e.settings().columns} onChange={(columns) => props.e.change({ columns, picked: true })} testID="group-by" />
      <Text class="text-xs text-muted-foreground">Each combination of these columns becomes its own series. The table's tags are chosen until you change them.</Text>
    </View>
  );
}

const AGG_FNS: AggFn[] = ["avg", "min", "max", "sum", "count"];

function AggregateSettings(props: { e: StepEditor<"aggregate"> }) {
  const s = () => props.e.settings();
  return (
    <View style={{ gap: 10 }}>
      <Segmented value={s().fn} options={AGG_FNS.map((f) => ({ value: f, label: f }))} onChange={(fn) => props.e.change({ fn })} testID="aggregate-fn" />
      <Dropdown
        label="Column"
        value={s().column || null}
        items={props.e
          .upstream()
          .filter((f) => f.semantic !== "TIMESTAMP")
          .map((f) => ({ value: f.name, title: `${f.name}  ·  ${f.type}` }))}
        onChange={(v) => v && props.e.change({ column: v })}
        width={320}
        testID="aggregate-column"
      />
    </View>
  );
}

function ResultTableSettings(props: { e: StepEditor<"result_table"> }) {
  const s = () => props.e.settings();
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <TextField label="Result table" value={s().table} onChange={(table) => props.e.change({ table })} mono width={240} testID="result-table" />
        <TextField label="Flow name" value={s().flow} onChange={(flow) => props.e.change({ flow })} mono width={240} testID="result-flow" />
      </View>
      <Text class="text-xs text-muted-foreground">Nothing is created until you choose Create continuous aggregation. The Flow then keeps processing incoming data.</Text>
    </View>
  );
}

function ColumnsSettings(props: { e: StepEditor<"columns"> }) {
  return (
    <View style={{ gap: 8 }}>
      <Chips all={props.e.upstream().map((f) => f.name)} chosen={props.e.settings().columns} onChange={(columns) => props.e.change({ columns })} testID="browse-columns" />
      <Text class="text-xs text-muted-foreground">With none chosen, every column is shown.</Text>
    </View>
  );
}

const OPS: FilterOp[] = ["=", "!=", ">", ">=", "<", "<=", "contains", "is null", "is not null"];
let conditionN = 0;

function FilterSettings(props: { e: StepEditor<"filter"> }) {
  const conds = () => props.e.settings().conditions;
  const set = (id: string, patch: Partial<Condition>) => props.e.change({ conditions: conds().map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  return (
    <View style={{ gap: 8 }}>
      <Each of={conds()} key={(c) => c.id}>
        {(c) => (
          <View class="flex-row flex-wrap items-center" style={{ gap: 6 }}>
            <Dropdown value={c().column || null} items={props.e.upstream().map((f) => ({ value: f.name, title: f.name }))} onChange={(v) => v && set(c().id, { column: v })} placeholder="Column" width={180} testID={`filter-column-${c().id}`} />
            <Dropdown value={c().op} items={OPS.map((o) => ({ value: o, title: o }))} onChange={(v) => v && set(c().id, { op: v as FilterOp })} width={120} />
            {/* Always mounted, hidden for the null checks: a conditional that reads the condition would rebuild the field on every key and drop the keys after the first. */}
            <View style={{ display: c().op.startsWith("is") ? "none" : "flex" }}>
              <TextField value={c().value} onChange={(value) => set(c().id, { value })} placeholder="Value" mono width={180} testID={`filter-value-${c().id}`} />
            </View>
            <Button icon="trash" variant="ghost" size="sm" hint="Remove condition" onPress={() => props.e.change({ conditions: conds().filter((x) => x.id !== c().id) })} />
          </View>
        )}
      </Each>
      <View style={{ alignSelf: "flex-start" }}>
        <Button
          label="Add condition"
          icon="plus"
          variant="outline"
          size="sm"
          onPress={() => props.e.change({ conditions: [...conds(), { id: `c${Date.now().toString(36)}${++conditionN}`, column: (props.e.upstream().find((f) => f.semantic !== "TIMESTAMP") ?? props.e.upstream()[0])?.name ?? "", op: "=", value: "" }] })}
          testID="filter-add"
        />
      </View>
    </View>
  );
}

function LimitSettings(props: { e: StepEditor<"limit"> }) {
  return (
    <TextField label="Rows" value={String(props.e.settings().rows)} onChange={(v) => props.e.change({ rows: Number(v) || 0 })} numeric mono width={140} testID="limit-rows" />
  );
}

// ---------------------------------------------------------------- Find anomalies and Search logs

function RangeSettings(props: { e: StepEditor<"range"> }) {
  return (
    <View style={{ gap: 8 }}>
      <Dropdown label="Read the last" value={props.e.settings().lookback} items={LOOKBACKS.map((v) => ({ value: v, title: v }))} onChange={(v) => v && props.e.change({ lookback: v })} width={180} testID="range-lookback" />
      <Text class="text-xs text-muted-foreground">Only rows in this period are read, so the query stays fast on large tables.</Text>
    </View>
  );
}

const THRESHOLDS = [1.5, 2, 2.5, 3, 4, 5, 10];
const HISTORY = [0, 10, 30, 60, 100, 500];

function ScoreSettings(props: { e: StepEditor<"score"> }) {
  const s = () => props.e.settings();
  const numeric = (f: Field) => f.semantic !== "TIMESTAMP" && isNumericSql(f.type);
  return (
    <View style={{ gap: 10 }}>
      <Dropdown
        label="Column"
        value={s().column || null}
        items={[...props.e.upstream().filter(numeric), ...props.e.upstream().filter((f) => !numeric(f) && f.semantic !== "TIMESTAMP")].map((f) => ({ value: f.name, title: `${f.name}  ·  ${f.type}` }))}
        onChange={(v) => v && props.e.change({ column: v })}
        width={320}
        testID="score-column"
      />
      <Segmented value={s().method} options={(Object.keys(ANOMALY_METHODS) as AnomalyMethod[]).map((m) => ({ value: m, label: ANOMALY_METHODS[m].label }))} onChange={(method) => props.e.change({ method })} testID="score-method" />
      <Text class="text-xs text-muted-foreground">{ANOMALY_METHODS[s().method].note}</Text>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <Dropdown label="Keep scores above" value={String(s().threshold)} items={THRESHOLDS.map((t) => ({ value: String(t), title: t === 3 ? "3 (a common start)" : String(t) }))} onChange={(v) => v && props.e.change({ threshold: Number(v) })} width={180} testID="score-threshold" />
        {s().method === "iqr" ? (
          <Dropdown label="k" value={String(s().k)} items={[{ value: "1.5", title: "1.5 (Tukey's fences)" }, { value: "3", title: "3 (far-out values)" }]} onChange={(v) => v && props.e.change({ k: Number(v) })} width={180} testID="score-k" />
        ) : null}
        <Dropdown label="Compare with" value={String(s().rows)} items={HISTORY.map((n) => ({ value: String(n), title: n ? `The ${n} rows before` : "Every earlier row in range" }))} onChange={(v) => v !== null && v !== undefined && props.e.change({ rows: Number(v) })} width={200} testID="score-history" />
      </View>
      <Text class="text-xs text-muted-foreground">Each series (one per group) is scored on its own, in time order. The first rows of a series have too little history and get no score. The scoring functions are experimental in GreptimeDB 1.x.</Text>
    </View>
  );
}

function SearchSettings(props: { e: StepEditor<"search"> }) {
  const s = () => props.e.settings();
  const text = (f: Field) => f.semantic !== "TIMESTAMP" && isStringSql(f.type);
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        <Dropdown
          label="Log text column"
          value={s().column || null}
          items={[...props.e.upstream().filter(text), ...props.e.upstream().filter((f) => !text(f) && f.semantic !== "TIMESTAMP")].map((f) => ({ value: f.name, title: `${f.name}  ·  ${f.type}` }))}
          onChange={(v) => v && props.e.change({ column: v })}
          width={240}
          testID="search-column"
        />
        <TextField label="Words" value={s().terms} onChange={(terms) => props.e.change({ terms })} placeholder='timeout "connection reset"' mono width={260} testID="search-terms" />
      </View>
      <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        <Segmented
          value={s().match}
          options={[
            { value: "term", label: "Whole words" },
            { value: "contains", label: "Anywhere" },
          ]}
          onChange={(match) => props.e.change({ match })}
          testID="search-match"
        />
        <Segmented
          value={s().caseSensitive ? "case" : "any"}
          options={[
            { value: "any", label: "Ignore case" },
            { value: "case", label: "Match case" },
          ]}
          onChange={(v) => props.e.change({ caseSensitive: v === "case" })}
          testID="search-case"
        />
      </View>
      <Text class="text-xs text-muted-foreground">
        {s().match === "term"
          ? "Every word must appear as a whole term (matches_term); a full-text index on the column makes this fast. Quote a phrase to keep its words together."
          : "Every word must appear somewhere in the text (LIKE), even inside a longer word. This reads every row in the range."}
      </Text>
      {s().match === "term" && s().column ? (
        <View style={{ gap: 4 }}>
          <Text class="text-xs font-medium text-muted-foreground">No full-text index yet? Add one with</Text>
          <View class="rounded-md border border-border bg-muted/40" style={{ padding: 8 }}>
            <Text class="font-mono text-xs text-foreground" style={{ userSelect: "text" }} testID="search-index-sql">
              {fulltextIndexSql(props.e.draft())}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

// ---------------------------------------------------------------- Set data retention

function RetentionScopeSettings(props: { e: StepEditor<"retention_scope"> }) {
  const s = () => props.e.settings();
  return (
    <View style={{ gap: 10 }}>
      <Segmented
        value={s().scope}
        options={[
          { value: "table", label: "One table", icon: "table" },
          { value: "database", label: "Whole database", icon: "database" },
        ]}
        onChange={(scope) => props.e.change({ scope })}
        testID="retention-scope"
      />
      {s().scope === "table" ? (
        <Dropdown label="Table" value={s().table || null} items={props.e.tables().map((t) => ({ value: t, title: t }))} onChange={(v) => v && props.e.change({ table: v })} placeholder="Choose a table" width={320} searchable testID="retention-table" />
      ) : (
        <Text class="text-sm text-foreground">{`Database ${props.e.draft().connection.database}`}</Text>
      )}
      <Text class="text-xs text-muted-foreground">A table's own retention overrides its database's. A table without one follows the database; with neither, data is kept forever.</Text>
    </View>
  );
}

const TTL_PRESETS = ["1d", "7d", "30d", "90d", "365d", "forever"];

function TtlSettings(props: { e: StepEditor<"ttl"> }) {
  const s = () => props.e.settings();
  const database = () => (props.e.draft().steps.find((x) => x.module === "retention_scope") as Step<"retention_scope"> | undefined)?.settings.scope === "database";
  return (
    <View style={{ gap: 10 }}>
      <View class="flex-row flex-wrap" style={{ gap: 6 }} testID="ttl-presets">
        <Each of={[...TTL_PRESETS, ""]}>
          {(v) => (
            <View
              role="radio"
              testID={`ttl-${v() || "unset"}`}
              accessibilityLabel={v() || "No retention of its own"}
              accessibilityState={{ checked: s().ttl.trim() === v() }}
              onPress={() => props.e.change({ ttl: v() })}
              class={`rounded-md border px-2 ${s().ttl.trim() === v() ? "border-primary bg-accent" : "border-border hover:bg-accent"}`}
              style={{ height: 26, justifyContent: "center" }}
            >
              <Text class="font-mono text-xs text-foreground">{v() ? (v() === "forever" ? "forever" : v()) : database() ? "unset" : "follow database"}</Text>
            </View>
          )}
        </Each>
      </View>
      <TextField label="Or a duration" value={s().ttl} onChange={(ttl) => props.e.change({ ttl })} placeholder="12h, 2w, 1h 30m" mono width={200} testID="ttl-custom" />
      <Text class="text-xs text-muted-foreground">
        Rows older than the retention are deleted in the background, soon after you apply it, and can't be restored. forever keeps everything; unsetting stops future deletions.
      </Text>
    </View>
  );
}
