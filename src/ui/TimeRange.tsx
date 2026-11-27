import { Text, View } from "nsh";
import { MenuButton } from "nsh/base";
import { Icon } from "./icons";

export interface RangeOption {
  id: string;
  label: string;
  seconds: number;
}

export const RANGES: RangeOption[] = [
  { id: "5m", label: "Last 5 minutes", seconds: 300 },
  { id: "15m", label: "Last 15 minutes", seconds: 900 },
  { id: "30m", label: "Last 30 minutes", seconds: 1800 },
  { id: "1h", label: "Last 1 hour", seconds: 3600 },
  { id: "3h", label: "Last 3 hours", seconds: 10_800 },
  { id: "6h", label: "Last 6 hours", seconds: 21_600 },
  { id: "12h", label: "Last 12 hours", seconds: 43_200 },
  { id: "24h", label: "Last 24 hours", seconds: 86_400 },
  { id: "2d", label: "Last 2 days", seconds: 172_800 },
  { id: "7d", label: "Last 7 days", seconds: 604_800 },
  { id: "30d", label: "Last 30 days", seconds: 2_592_000 },
];

export const rangeSeconds = (id: string) => (RANGES.find((r) => r.id === id) ?? RANGES[3]).seconds;
export const rangeLabel = (id: string) => (RANGES.find((r) => r.id === id) ?? RANGES[3]).label;

export const REFRESH: { id: string; label: string; ms: number }[] = [
  { id: "off", label: "Off", ms: 0 },
  { id: "5s", label: "5s", ms: 5000 },
  { id: "10s", label: "10s", ms: 10_000 },
  { id: "30s", label: "30s", ms: 30_000 },
  { id: "1m", label: "1m", ms: 60_000 },
];

/** The time range menu: a clock, the range's name, a chevron. */
export function TimeRangePicker(props: { value: string; onChange: (id: string) => void; testID?: string }) {
  return (
    <MenuButton
      testID={props.testID ?? "time-range"}
      accessibilityLabel={`Time range: ${rangeLabel(props.value)}`}
      items={RANGES.map((r) => ({ id: r.id, label: r.label, checked: r.id === props.value }))}
      onSelect={(e) => props.onChange(e.id)}
    >
      <View class="flex-row items-center rounded-md border border-border bg-background px-2.5 hover:bg-accent" style={{ gap: 6, height: 32 }}>
        <Icon name="clock" size={15} />
        <Text class="text-sm text-foreground">{rangeLabel(props.value)}</Text>
        <Icon name="chevronDown" size={13} />
      </View>
    </MenuButton>
  );
}

/** The auto refresh menu. */
export function RefreshPicker(props: { value: string; onChange: (id: string) => void; testID?: string }) {
  const on = () => props.value !== "off";
  return (
    <MenuButton
      testID={props.testID ?? "refresh-interval"}
      accessibilityLabel={`Auto refresh: ${props.value}`}
      items={REFRESH.map((r) => ({ id: r.id, label: r.id === "off" ? "Auto refresh off" : `Every ${r.label}`, checked: r.id === props.value }))}
      onSelect={(e) => props.onChange(e.id)}
    >
      <View class={`flex-row items-center rounded-md border px-2 hover:bg-accent ${on() ? "border-primary bg-accent" : "border-border bg-background"}`} style={{ gap: 5, height: 32 }}>
        <Icon name="refresh" size={14} color={on() ? "primary" : "muted-foreground"} />
        <Text class={`text-xs ${on() ? "text-accent-foreground font-medium" : "text-muted-foreground"}`}>{on() ? props.value : "Auto"}</Text>
        <Icon name="chevronDown" size={12} />
      </View>
    </MenuButton>
  );
}
