import { signal, Text, View, type JSX } from "nsh";
import { Menu, MenuItem, MenuSeparator } from "nsh/base";
import { Icon } from "./icons";

export interface PopMenuItem {
  id: string;
  label: string;
  checked?: boolean | null;
  destructive?: boolean;
  disabled?: boolean;
  /** A line above this item. */
  separated?: boolean;
}

/**
 * A menu of the app's own rows, opened by its trigger (the children). Unlike `MenuButton`, which hands the
 * items to the system's menu, it works on every platform, the web and headless tests included.
 */
export function PopMenu(props: { items: PopMenuItem[]; onSelect: (e: { id: string }) => void; children: JSX.Element; testID?: string; accessibilityLabel?: string; align?: "start" | "end"; placement?: "top" | "bottom" }) {
  const open = signal(false);
  return (
    <Menu
      open={open()}
      onOpenChange={(e) => open.set(e.open)}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "start"}
      offset={4}
      popupClass="rounded-lg border border-border bg-popover p-1 shadow-lg"
      popupStyle={{ minWidth: 180, maxHeight: 420 }}
      trigger={
        <View role="button" testID={props.testID} accessibilityLabel={props.accessibilityLabel} accessibilityState={{ expanded: open() }}>
          {props.children}
        </View>
      }
    >
      <Each of={props.items} key={(i) => i.id}>
        {(it) => (
          <View>
            {it().separated ? <MenuSeparator class="my-1 h-px bg-border" /> : null}
            <MenuItem
              testID={`menu-${it().id}`}
              accessibilityLabel={it().label}
              disabled={it().disabled}
              onSelect={() => props.onSelect({ id: it().id })}
              class="flex-row items-center rounded-md px-2 py-1.5 hover:bg-accent focus:bg-accent disabled:opacity-50"
              style={{ gap: 8 }}
            >
              <View style={{ width: 14 }}>{it().checked ? <Icon name="check" size={14} color="primary" /> : null}</View>
              <Text class={`text-sm ${it().destructive ? "text-destructive" : "text-popover-foreground"}`} style={{ numberOfLines: 1, flexShrink: 1 }}>
                {it().label}
              </Text>
            </MenuItem>
          </View>
        )}
      </Each>
    </Menu>
  );
}
