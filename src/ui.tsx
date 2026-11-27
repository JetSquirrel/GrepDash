import { Text, View, type JSX } from "nsh";
import { Input } from "nsh/base";

export function Btn(props: { label: string; onPress: () => void; primary?: boolean; active?: boolean; disabled?: boolean; testID?: string }) {
  const tone = () =>
    props.disabled
      ? "bg-secondary opacity-50"
      : props.primary
        ? "bg-primary active:bg-primary/90"
        : props.active
          ? "bg-accent"
          : "bg-secondary hover:bg-accent active:bg-accent";
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: !!props.active, disabled: !!props.disabled }}
      onPress={() => !props.disabled && props.onPress()}
      class={`rounded-md px-3 py-1.5 ${tone()}`}
    >
      <Text class={`text-sm ${props.primary ? "text-primary-foreground font-medium" : "text-secondary-foreground"}`}>{props.label}</Text>
    </View>
  );
}

/** A small toggle among a few choices. */
export function Segment(props: { label: string; active: boolean; onPress: () => void; testID?: string }) {
  return (
    <View
      role="tab"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      class={`rounded-md px-2 py-0.5 ${props.active ? "bg-secondary" : "hover:bg-accent"}`}
    >
      <Text class={`text-xs ${props.active ? "text-foreground font-medium" : "text-muted-foreground"}`}>{props.label}</Text>
    </View>
  );
}

export function Panel(props: { children: JSX.Element; style?: Record<string, unknown>; testID?: string }) {
  return (
    <View
      testID={props.testID}
      class="rounded-xl border border-border bg-card px-4 py-3"
      style={{ flex: 1, minWidth: 0, minHeight: 0, ...(props.style ?? {}) }}
    >
      {props.children}
    </View>
  );
}

export function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  masked?: boolean;
  width?: number;
  testID?: string;
  onSubmit?: () => void;
}) {
  return (
    <View style={{ gap: 4, width: props.width, flex: props.width ? undefined : 1, minWidth: 120 }}>
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Input
        testID={props.testID}
        accessibilityLabel={props.label}
        value={props.value}
        placeholder={props.placeholder}
        masked={props.masked}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(e) => props.onChange(e.value)}
        onSubmit={() => props.onSubmit?.()}
        class="rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
      />
    </View>
  );
}

/** An error's message. Callers show it only while there is one: `{error() ? <ErrorBox …/> : null}`. */
export function ErrorBox(props: { message: string }) {
  return (
    <View class="rounded-md border border-destructive px-3 py-2" testID="error">
      <Text class="font-mono text-xs text-destructive">{props.message}</Text>
    </View>
  );
}

/** The time ranges the metrics and logs pages offer. */
export const RANGES: { id: string; label: string; seconds: number }[] = [
  { id: "5m", label: "5m", seconds: 300 },
  { id: "15m", label: "15m", seconds: 900 },
  { id: "1h", label: "1h", seconds: 3600 },
  { id: "6h", label: "6h", seconds: 21_600 },
  { id: "24h", label: "24h", seconds: 86_400 },
  { id: "7d", label: "7d", seconds: 604_800 },
];

export function RangePicker(props: { value: string; onChange: (id: string) => void }) {
  return (
    <View role="tablist" class="flex-row rounded-lg bg-secondary p-0.5" style={{ gap: 2 }}>
      <Each of={RANGES}>
        {(r) => (
          <View
            role="tab"
            testID={`range-${r().id}`}
            accessibilityLabel={`Last ${r().label}`}
            accessibilityState={{ selected: props.value === r().id }}
            onPress={() => props.onChange(r().id)}
            class={`rounded-md px-2 py-0.5 ${props.value === r().id ? "bg-background" : "hover:bg-accent"}`}
          >
            <Text class={`text-xs ${props.value === r().id ? "text-foreground font-medium" : "text-muted-foreground"}`}>{r().label}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
