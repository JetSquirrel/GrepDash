import { Canvas, cleanup, Scroll, signal, Text, token, View, type JSX } from "nsh";
import { Input, Select, Tooltip } from "nsh/base";
import { Icon, type IconName } from "./icons";

// ---------------------------------------------------------------- buttons

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";

const BUTTON: Record<ButtonVariant, { box: string; text: string; icon: string }> = {
  primary: { box: "bg-primary hover:bg-primary/90 active:bg-primary/80", text: "text-primary-foreground font-medium", icon: "primary-foreground" },
  secondary: { box: "bg-secondary hover:bg-accent active:bg-accent", text: "text-secondary-foreground", icon: "secondary-foreground" },
  outline: { box: "border border-border bg-background hover:bg-accent active:bg-accent", text: "text-foreground", icon: "foreground" },
  ghost: { box: "hover:bg-accent active:bg-accent", text: "text-foreground", icon: "muted-foreground" },
  danger: { box: "bg-destructive hover:bg-destructive/90 active:bg-destructive/80", text: "text-primary-foreground font-medium", icon: "primary-foreground" },
};

export function Button(props: {
  label?: string;
  icon?: IconName;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  disabled?: boolean;
  busy?: boolean;
  active?: boolean;
  hint?: string;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const v = () => BUTTON[props.variant ?? "secondary"];
  const sm = () => props.size === "sm";
  const iconOnly = () => !props.label;
  const body = (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.label ?? props.hint}
      accessibilityState={{ disabled: !!props.disabled || !!props.busy, selected: !!props.active }}
      onPress={() => !props.disabled && !props.busy && props.onPress()}
      class={`flex-row items-center justify-center rounded-md ${props.active ? "bg-accent" : v().box} ${props.disabled ? "opacity-50" : ""}`}
      style={{
        gap: 6,
        height: sm() ? 26 : 32,
        paddingHorizontal: iconOnly() ? 0 : sm() ? 8 : 12,
        width: iconOnly() ? (sm() ? 26 : 32) : undefined,
      }}
    >
      {props.busy ? <Spinner size={sm() ? 12 : 14} color={v().icon} /> : props.icon ? <Icon name={props.icon} size={sm() ? 14 : 16} color={props.active ? "accent-foreground" : v().icon} /> : null}
      {props.label ? <Text class={`${sm() ? "text-xs" : "text-sm"} ${props.active ? "text-accent-foreground font-medium" : v().text}`}>{props.label}</Text> : null}
    </View>
  );
  return props.hint ? <WithHint hint={props.hint}>{body}</WithHint> : body;
}

/** A tooltip over its child. */
export function WithHint(props: { hint: string; children: JSX.Element }) {
  return (
    <View
      tooltip={
        <Tooltip class="rounded-md bg-foreground px-2 py-1" delay={400}>
          <Text class="text-xs text-background">{props.hint}</Text>
        </Tooltip>
      }
    >
      {props.children}
    </View>
  );
}

// ---------------------------------------------------------------- small things

export type Tone = "neutral" | "primary" | "success" | "warning" | "danger";
const TONE: Record<Tone, { box: string; text: string; dot: string }> = {
  neutral: { box: "bg-secondary", text: "text-secondary-foreground", dot: "muted-foreground" },
  primary: { box: "bg-accent", text: "text-accent-foreground", dot: "primary" },
  success: { box: "bg-success/15", text: "text-success", dot: "success" },
  warning: { box: "bg-warning/15", text: "text-warning", dot: "warning" },
  danger: { box: "bg-destructive/15", text: "text-destructive", dot: "destructive" },
};

export function Badge(props: { label: string; tone?: Tone; mono?: boolean; testID?: string }) {
  const t = () => TONE[props.tone ?? "neutral"];
  return (
    <View testID={props.testID} class={`rounded px-1.5 ${t().box}`} style={{ paddingVertical: 1 }}>
      <Text class={`text-xs ${props.mono ? "font-mono" : "font-medium"} ${t().text}`} style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </View>
  );
}

export function StatusDot(props: { tone: Tone; size?: number }) {
  return <View style={{ width: props.size ?? 8, height: props.size ?? 8, borderRadius: 99, backgroundColor: token(TONE[props.tone].dot as "primary") }} />;
}

export function Kbd(props: { keys: string }) {
  return (
    <View class="rounded border border-border bg-muted px-1" style={{ paddingVertical: 0 }}>
      <Text class="font-mono text-xs text-muted-foreground">{props.keys}</Text>
    </View>
  );
}

/** A turning arc while something loads. */
export function Spinner(props: { size?: number; color?: string }) {
  const angle = signal(0);
  const timer = setInterval(() => angle.update((a) => (a + 0.5) % (Math.PI * 2)), 50);
  cleanup(() => clearInterval(timer));
  return (
    <Canvas
      accessible={false}
      style={{ width: props.size ?? 16, height: props.size ?? 16, flexShrink: 0 }}
      draw={(cx, s) => {
        const r = s.width / 2 - 1.5;
        const c = props.color ?? "primary";
        cx.strokeStyle = c.startsWith("#") ? c : token(c as "primary");
        cx.lineWidth = 2;
        cx.lineCap = "round";
        cx.beginPath();
        cx.arc(s.width / 2, s.height / 2, r, angle(), angle() + Math.PI * 1.3);
        cx.stroke();
      }}
    />
  );
}

export function Card(props: { children: JSX.Element; style?: Record<string, unknown>; padded?: boolean; testID?: string; class?: string }) {
  return (
    <View
      testID={props.testID}
      class={`rounded-lg border border-border bg-card ${props.padded === false ? "" : "p-4"} ${props.class ?? ""}`}
      style={{ minWidth: 0, minHeight: 0, ...(props.style ?? {}) }}
    >
      {props.children}
    </View>
  );
}

/** A page's title row: its name, a line about it, and its actions on the right. */
export function PageHeader(props: { title: string; subtitle?: string; actions?: JSX.Element }) {
  return (
    <View class="flex-row items-center" style={{ gap: 12, minHeight: 36 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
        {props.subtitle ? (
          <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      {props.actions ?? null}
    </View>
  );
}

export function SectionTitle(props: { title: string; right?: JSX.Element; testID?: string }) {
  return (
    <View class="flex-row items-center" style={{ gap: 8, minHeight: 24 }} testID={props.testID}>
      <Text class="text-xs font-semibold uppercase tracking-wide text-muted-foreground" style={{ flex: 1 }}>
        {props.title}
      </Text>
      {props.right ?? null}
    </View>
  );
}

export function EmptyState(props: { icon: IconName; title: string; hint?: string; action?: JSX.Element; testID?: string }) {
  return (
    <View testID={props.testID} style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 24 }}>
      <View class="rounded-full bg-muted" style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
        <Icon name={props.icon} size={22} />
      </View>
      <Text class="text-sm font-medium text-foreground">{props.title}</Text>
      {props.hint ? (
        <Text class="text-xs text-muted-foreground" style={{ textAlign: "center", maxWidth: 380 }}>
          {props.hint}
        </Text>
      ) : null}
      {props.action ?? null}
    </View>
  );
}

export function Loading(props: { label?: string }) {
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }} testID="loading">
      <Spinner size={20} />
      <Text class="text-xs text-muted-foreground">{props.label ?? "Loading…"}</Text>
    </View>
  );
}

/** An error's message. Callers show it only while there is one: `{error() ? <ErrorBox …/> : null}`. */
export function ErrorBox(props: { message: string; onDismiss?: () => void }) {
  return (
    <View class="flex-row rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" style={{ gap: 8, alignItems: "flex-start" }} testID="error">
      <Icon name="alert" size={16} color="destructive" />
      <Text class="font-mono text-xs text-destructive" style={{ flex: 1, userSelect: "text" }}>
        {props.message}
      </Text>
      {props.onDismiss ? <Button icon="x" size="sm" variant="ghost" hint="Dismiss" onPress={props.onDismiss} /> : null}
    </View>
  );
}

// ---------------------------------------------------------------- inputs

const INPUT = "rounded-md border border-input bg-background px-2.5 text-sm text-foreground focus:border-ring";

export function TextField(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  label?: string;
  masked?: boolean;
  mono?: boolean;
  icon?: IconName;
  width?: number;
  onSubmit?: () => void;
  testID?: string;
  numeric?: boolean;
  /** In a column: take the full width, not the free height. */
  block?: boolean;
  /** No border or background, inside a box that has them. */
  bare?: boolean;
}) {
  const grow = () => (props.width || props.block ? undefined : 1);
  const input = (
    <View style={{ flex: grow(), width: props.width, alignSelf: props.block ? "stretch" : undefined, minWidth: 0, justifyContent: "center" }}>
      <Input
        testID={props.testID}
        accessibilityLabel={props.label ?? props.placeholder}
        value={props.value}
        placeholder={props.placeholder}
        masked={props.masked}
        keyboardType={props.numeric ? "number-pad" : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(e) => props.onChange(props.numeric ? e.value.replace(/[^\d.]/g, "") : e.value)}
        onSubmit={() => props.onSubmit?.()}
        class={`${props.bare ? "bg-transparent px-1 text-sm text-foreground" : INPUT} ${props.mono ? "font-mono" : ""}`}
        style={{ height: props.bare ? 30 : 32, paddingLeft: props.icon ? 30 : props.bare ? 2 : 10 }}
      />
      {props.icon ? (
        <View style={{ position: "absolute", left: 9, top: 8, pointerEvents: "none" }}>
          <Icon name={props.icon} size={16} />
        </View>
      ) : null}
    </View>
  );
  if (!props.label) return input;
  return (
    <View style={{ gap: 5, flex: grow(), width: props.width, alignSelf: props.block ? "stretch" : undefined, minWidth: 0 }}>
      <Text class="text-xs font-medium text-muted-foreground">{props.label}</Text>
      {input}
    </View>
  );
}

export function TextArea(props: { value: string; onChange: (v: string) => void; placeholder?: string; label?: string; testID?: string; minHeight?: number; flex?: boolean }) {
  return (
    <View style={{ gap: 5, flex: props.flex ? 1 : undefined, minHeight: 0 }}>
      {props.label ? <Text class="text-xs font-medium text-muted-foreground">{props.label}</Text> : null}
      <Input
        testID={props.testID}
        accessibilityLabel={props.label ?? props.placeholder}
        multiline
        value={props.value}
        placeholder={props.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(e) => props.onChange(e.value)}
        class={`${INPUT} py-2 font-mono text-xs`}
        style={{ minHeight: props.minHeight ?? 120, flex: props.flex ? 1 : undefined, textAlignVertical: "top" }}
      />
    </View>
  );
}

export function Dropdown(props: {
  value: string | null;
  items: { value: string; title: string; group?: string }[];
  onChange: (v: string | null) => void;
  placeholder?: string;
  label?: string;
  width?: number;
  searchable?: boolean;
  cleanable?: boolean;
  testID?: string;
}) {
  const select = (
    <View style={{ width: props.width, minWidth: 0, flex: props.width ? undefined : 1 }}>
      <Select
        testID={props.testID}
        accessibilityLabel={props.label ?? props.placeholder}
        placeholder={props.placeholder}
        searchable={props.searchable ?? props.items.length > 8}
        cleanable={props.cleanable}
        items={props.items}
        value={props.value}
        onChange={(e) => props.onChange(e.value)}
        popupClass="rounded-lg border border-border bg-popover p-1 shadow-lg"
        itemClass="rounded px-2 py-1.5 text-sm text-popover-foreground hover:bg-accent selected:bg-accent"
        groupClass="px-2 pt-2 pb-1"
        searchClass="mb-1 rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
        trigger={
          <View class="flex-row items-center rounded-md border border-input bg-background px-2.5 hover:bg-accent" style={{ height: 32, gap: 6 }}>
            <Text class={`text-sm ${props.value ? "text-foreground" : "text-muted-foreground"}`} style={{ flex: 1, numberOfLines: 1 }}>
              {props.items.find((i) => i.value === props.value)?.title ?? props.placeholder ?? "Select…"}
            </Text>
            <Icon name="chevronDown" size={13} />
          </View>
        }
      />
    </View>
  );
  if (!props.label) return select;
  return (
    <View style={{ gap: 5, width: props.width, flex: props.width ? undefined : 1, minWidth: 0 }}>
      <Text class="text-xs font-medium text-muted-foreground">{props.label}</Text>
      {select}
    </View>
  );
}

/** A few choices side by side, one chosen. */
export function Segmented<T extends string>(props: { value: T; options: { value: T; label: string; icon?: IconName }[]; onChange: (v: T) => void; testID?: string; size?: "sm" | "md" }) {
  return (
    <View role="tablist" testID={props.testID} class="flex-row rounded-md bg-secondary" style={{ padding: 2, gap: 2, alignSelf: "flex-start" }}>
      <Each of={props.options}>
        {(o) => (
          <View
            role="tab"
            testID={props.testID ? `${props.testID}-${o().value}` : undefined}
            accessibilityLabel={o().label}
            accessibilityState={{ selected: props.value === o().value }}
            onPress={() => props.onChange(o().value)}
            class={`flex-row items-center rounded px-2.5 ${props.value === o().value ? "bg-background shadow-sm" : "hover:bg-accent"}`}
            style={{ gap: 5, height: props.size === "sm" ? 22 : 26, pointerEvents: "box-only" }}
          >
            {o().icon ? <Icon name={o().icon!} size={14} color={props.value === o().value ? "foreground" : "muted-foreground"} /> : null}
            <Text class={`text-xs ${props.value === o().value ? "font-medium text-foreground" : "text-muted-foreground"}`}>{o().label}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** Underlined tabs over a panel. */
export function TabBar<T extends string>(props: { value: T; tabs: { value: T; label: string; icon?: IconName; badge?: string }[]; onChange: (v: T) => void; right?: JSX.Element; testID?: string }) {
  return (
    <View class="flex-row items-center border-b border-border" style={{ gap: 4, minHeight: 36 }}>
      <Scroll horizontal style={{ flex: 1, minWidth: 0, height: 36 }} contentStyle={{ flexDirection: "row", gap: 4 }} scrollbar={false}>
      <Each of={props.tabs}>
        {(t) => (
          <View
            role="tab"
            testID={props.testID ? `${props.testID}-${t().value}` : undefined}
            accessibilityLabel={t().label}
            accessibilityState={{ selected: props.value === t().value }}
            onPress={() => props.onChange(t().value)}
            class={`flex-row items-center border-b-2 px-2 ${props.value === t().value ? "border-primary" : "border-transparent hover:border-border"}`}
            style={{ gap: 6, height: 36, pointerEvents: "box-only" }}
          >
            {t().icon ? <Icon name={t().icon!} size={14} color={props.value === t().value ? "foreground" : "muted-foreground"} /> : null}
            <Text class={`text-sm ${props.value === t().value ? "font-medium text-foreground" : "text-muted-foreground"}`}>{t().label}</Text>
            {t().badge ? <Badge label={t().badge!} /> : null}
          </View>
        )}
      </Each>
      </Scroll>
      {props.right ?? null}
    </View>
  );
}

export function KeyValue(props: { label: string; value: string; mono?: boolean; labelWidth?: number }) {
  return (
    <View class="flex-row" style={{ gap: 10, paddingVertical: 3 }}>
      <Text class="text-xs text-muted-foreground" style={{ width: props.labelWidth ?? 120, numberOfLines: 1 }}>
        {props.label}
      </Text>
      <Text class={`text-xs text-foreground ${props.mono ? "font-mono" : ""}`} style={{ flex: 1, userSelect: "text" }}>
        {props.value}
      </Text>
    </View>
  );
}
