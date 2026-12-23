import { colorScheme, Text, View } from "nsh";
import { TitleBar } from "nsh/base";
import { titleBar } from "nsh/desktop";
import { PopMenu } from "../ui/PopMenu";

import { page, setPrefs } from "../state/app";
import { activeProfile, checkConnection, connection, databaseList, profiles, setDatabase, status, useProfile } from "../state/connection";
import { Icon, Logo } from "../ui/icons";
import { Button, StatusDot, WithHint } from "../ui/kit";
import { activeRef } from "../state/interface";
import { refLabel, sidebarWidth } from "./Sidebar";
import { phoneLayout } from "../ui/layout";

function Chip(props: { icon: "database" | "server"; label: string; detail?: string; testID: string }) {
  return (
    <View class="flex-row items-center rounded-md border border-border bg-background px-2.5 hover:bg-accent" style={{ gap: 7, height: 32, maxWidth: phoneLayout() ? 104 : 360 }} testID={props.testID}>
      <Icon name={props.icon} size={15} />
      {phoneLayout() && props.icon === "server" ? null : <Text class="text-sm text-foreground" style={{ numberOfLines: 1, flexShrink: 1 }}>
        {props.label}
      </Text>}
      {props.detail ? (
        <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, flexShrink: 1 }}>
          {props.detail}
        </Text>
      ) : null}
      <Icon name="chevronDown" size={13} />
    </View>
  );
}

export function TopBar() {
  const tone = () => (status().state === "ok" ? "success" : status().state === "error" ? "danger" : "warning");
  const statusText = () => {
    const s = status();
    return s.state === "ok" ? `GreptimeDB ${s.version}` : s.state === "error" ? "Disconnected" : "Connecting…";
  };
  const statusDetail = () => {
    const s = status();
    return s.state === "error" ? s.message : s.state === "ok" ? `GreptimeDB ${s.version} at ${connection().url}` : `Connecting to ${connection().url}`;
  };
  // The window's own buttons are in this bar's ends: at the right on Windows and Linux, at the left on macOS past a collapsed sidebar.
  const edge = () => (phoneLayout() ? 10 : 16);
  return (
    <TitleBar class="flex-row items-center border-b border-border bg-background" style={{ height: 52, paddingLeft: Math.max(edge(), titleBar().left - sidebarWidth() + 10), paddingRight: titleBar().right + edge(), gap: phoneLayout() ? 5 : 10 }} testID="topbar">
      {phoneLayout() ? <Logo size={22} /> : null}
      <Text class="text-base font-semibold text-foreground" style={{ flex: 1, minWidth: 0, numberOfLines: 1 }} testID="page-title">
        {refLabel(activeRef())}
      </Text>
      <WithHint hint={statusDetail()}>
        <View
          role="button"
          testID="status"
          accessibilityLabel={`${statusText()}: ${statusDetail()}`}
          onPress={() => (status().state === "error" ? page.set("settings") : void checkConnection())}
          class="flex-row items-center rounded-md px-2 hover:bg-accent"
          style={{ gap: 7, height: 32 }}
        >
          <StatusDot tone={tone()} />
          {status().state === "ok" || phoneLayout() ? null : (
            <Text class="text-xs text-muted-foreground" testID="status-text">
              {statusText()}
            </Text>
          )}
        </View>
      </WithHint>
      <PopMenu
        testID="db-switcher"
        accessibilityLabel={`Database: ${connection().database}`}
        items={[
          ...(databaseList().length ? databaseList() : [connection().database]).map((db) => ({ id: `db:${db}`, label: db, checked: db === connection().database })),
        ]}
        onSelect={(e) => setDatabase(e.id.slice(3))}
      >
        <Chip icon="database" label={connection().database} testID="db-chip" />
      </PopMenu>
      <PopMenu
        testID="conn-switcher"
        align="end"
        accessibilityLabel={`Connection: ${activeProfile().name}`}
        items={[
          ...profiles().map((p) => ({ id: `p:${p.id}`, label: `${p.name}  ·  ${p.conn.url}`, checked: p.id === activeProfile().id })),
          { id: "manage", label: "Manage connections…" },
        ]}
        onSelect={(e) => (e.id === "manage" ? page.set("settings") : useProfile(e.id.slice(2)))}
      >
        <Chip icon="server" label={activeProfile().name} testID="conn-chip" />
      </PopMenu>
      <Button
        icon={colorScheme() === "dark" ? "sun" : "moon"}
        variant="ghost"
        hint={colorScheme() === "dark" ? "Light theme" : "Dark theme"}
        testID="scheme"
        onPress={() => setPrefs({ theme: colorScheme() === "dark" ? "light" : "dark" })}
      />
    </TitleBar>
  );
}
