import { Text, View } from "nsh";
import { dismissToast, toasts } from "../state/app";
import { Icon } from "../ui/icons";
import { phoneLayout } from "../ui/layout";

/** The notices in the bottom right corner. */
export function Toasts() {
  return (
    <View style={{ position: "absolute", right: phoneLayout() ? 8 : 16, left: phoneLayout() ? 8 : undefined, bottom: phoneLayout() ? 60 : 16, gap: 8, width: phoneLayout() ? undefined : 360, pointerEvents: "box-none" }} testID="toasts">
      <Each of={toasts()} key={(t) => t.id}>
        {(t) => (
          <View
            role="alert"
            testID={`toast-${t().kind}`}
            accessibilityLabel={t().title}
            class="flex-row rounded-lg border border-border bg-popover px-3 py-2.5 shadow-lg"
            style={{ gap: 10, alignItems: "flex-start" }}
          >
            <Icon name={t().kind === "error" ? "alert" : t().kind === "success" ? "check" : "info"} size={16} color={t().kind === "error" ? "destructive" : t().kind === "success" ? "success" : "primary"} />
            <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
              <Text class="text-sm font-medium text-popover-foreground">{t().title}</Text>
              {t().detail ? (
                <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 3 }}>
                  {t().detail!}
                </Text>
              ) : null}
            </View>
            <View role="button" accessibilityLabel="Dismiss" onPress={() => dismissToast(t().id)} class="rounded hover:bg-accent" style={{ padding: 2 }}>
              <Icon name="x" size={14} />
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}
