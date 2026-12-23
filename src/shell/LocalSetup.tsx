import { Clipboard, effect, openUrl, signal, Text, untracked, View } from "nsh";
import { Switch } from "nsh/base";
import { INSTALL_DOCS, isLocalUrl, manualSteps, RELEASES_PAGE } from "../lib/localdb";
import { page, toast } from "../state/app";
import { activeProfile, connection, status } from "../state/connection";
import {
  canManage,
  connectLocal,
  found,
  installLatest,
  installRoot,
  latest,
  latestError,
  localDb,
  localLog,
  lookAround,
  localPhase,
  platformName,
  setAutoStart,
  startLocal,
  stopLocal,
  sysPlatform,
  useFound,
} from "../state/localdb";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, ErrorBox, SectionTitle, Spinner } from "../ui/kit";

const dismissed = signal(false);
const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;

/** When nothing answers at localhost, says so on every page and offers to set up a GreptimeDB here. */
export function NoDatabaseBanner() {
  const show = () => !dismissed() && page() !== "settings" && status().state === "error" && isLocalUrl(connection().url) && localPhase().kind !== "running";
  // A component's body runs once: the condition lives inside the JSX, so it follows the status.
  return (
    <View>
      {show() ? (
    <View class="flex-row items-center border-b border-border bg-accent px-4" style={{ gap: 10, minHeight: 40, paddingVertical: 6 }} testID="no-db-banner">
      <Icon name="database" size={15} color="accent-foreground" />
      <Text class="text-sm text-accent-foreground" style={{ flex: 1 }}>
        {localPhase().kind === "installing" || localPhase().kind === "starting"
          ? "Setting up GreptimeDB on this computer…"
          : `Nothing answers at ${connection().url}. ${canManage() ? "GrepDash can install GreptimeDB on this computer and start it." : "Start GreptimeDB, or connect to another one in Settings."}`}
      </Text>
      <Button label={canManage() ? "Set up GreptimeDB" : "Settings"} size="sm" variant="primary" onPress={() => page.set("settings")} testID="no-db-setup" />
      <Button icon="x" size="sm" variant="ghost" accessibilityLabel="Dismiss" onPress={() => dismissed.set(true)} testID="no-db-dismiss" />
    </View>
      ) : null}
    </View>
  );
}

export function Progress(props: { done: number; total: number }) {
  const pct = () => (props.total ? Math.min(100, (props.done / props.total) * 100) : 0);
  return (
    <View style={{ gap: 4 }}>
      <View class="rounded-full bg-muted" style={{ height: 6, overflow: "hidden" }}>
        <View class="rounded-full bg-primary" style={{ height: 6, width: `${pct()}%` }} />
      </View>
      <Text class="text-xs text-muted-foreground">{`Downloading ${mb(props.done)} of ${mb(props.total)}`}</Text>
    </View>
  );
}

function Log() {
  const lines = () => localLog().slice(-6);
  return (
    <View>
      {lines().length ? (
    <View class="rounded-md bg-muted" style={{ padding: 8, gap: 2 }} testID="local-log">
      <Each of={lines()} key="index">
        {(l) => (
          <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1, userSelect: "text" }}>
            {l()}
          </Text>
        )}
      </Each>
    </View>
      ) : null}
    </View>
  );
}

/** Other ways to run GreptimeDB, as commands to copy. */
function OtherWays() {
  return (
    <View style={{ gap: 10 }} testID="local-manual">
      <Each of={manualSteps(sysPlatform())} key={(s) => s.title}>
        {(s) => (
          <View style={{ gap: 4 }}>
            <View class="flex-row items-center" style={{ gap: 6 }}>
              <Text class="text-xs font-medium text-muted-foreground" style={{ flex: 1 }}>
                {s().title}
              </Text>
              <Button
                icon="copy"
                size="sm"
                variant="ghost"
                accessibilityLabel={`Copy: ${s().title}`}
                onPress={() => void Clipboard.writeText(s().text).then(() => toast("Copied", "success", s().title))}
              />
            </View>
            <Text class="rounded-md bg-muted font-mono text-xs text-foreground" style={{ padding: 8, userSelect: "text" }}>
              {s().text}
            </Text>
          </View>
        )}
      </Each>
      <View class="flex-row" style={{ gap: 8 }}>
        <Button label="Download page" icon="external" variant="ghost" size="sm" onPress={() => void openUrl(RELEASES_PAGE)} />
        <Button label="Installation guide" icon="external" variant="ghost" size="sm" onPress={() => void openUrl(INSTALL_DOCS)} />
      </View>
    </View>
  );
}

/** Settings: install, start and stop a GreptimeDB on this computer. */
export function LocalGreptimeCard() {
  const showOthers = signal(!canManage());
  effect(() => {
    if (canManage()) untracked(() => void lookAround());
  });

  const badge = () => {
    const p = localPhase();
    if (p.kind === "running") return <Badge label={p.external ? "Running (started elsewhere)" : "Running"} tone="success" testID="local-state" />;
    if (p.kind === "installing" || p.kind === "starting") return <Badge label={p.kind === "installing" ? "Installing" : "Starting"} tone="warning" testID="local-state" />;
    if (p.kind === "error") return <Badge label="Problem" tone="danger" testID="local-state" />;
    return localDb() ? <Badge label={`Installed · ${localDb()!.version}`} testID="local-state" /> : <Badge label="Not installed" testID="local-state" />;
  };

  const body = () => {
    const p = localPhase();
    if (!canManage())
      return (
        <Text class="text-sm text-muted-foreground">
          This build of GrepDash can't install programs. Run GreptimeDB one of these ways, then connect to it above.
        </Text>
      );
    if (p.kind === "installing") {
      const s = p.step;
      return s.step === "download" ? (
        <Progress done={s.done} total={s.total} />
      ) : (
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Spinner size={14} />
          <Text class="text-sm text-foreground">{s.step === "verify" ? "Checking the download's SHA-256…" : "Unpacking…"}</Text>
        </View>
      );
    }
    if (p.kind === "starting")
      return (
        <View style={{ gap: 8 }}>
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Spinner size={14} />
            <Text class="text-sm text-foreground">Starting GreptimeDB and waiting for it to answer at localhost:4000…</Text>
          </View>
          <Log />
        </View>
      );
    if (p.kind === "running")
      return (
        <View style={{ gap: 10 }}>
          <Text class="text-sm text-foreground">
            {p.external ? "A GreptimeDB already answers at localhost:4000; GrepDash uses it." : `GreptimeDB ${localDb()?.version ?? ""} runs at localhost:4000, its data in ${localDb()?.dataHome ?? ""}.`}
          </Text>
          <View class="flex-row" style={{ gap: 8 }}>
            {isLocalUrl(activeProfile().conn.url) ? null : <Button label="Connect GrepDash to it" icon="link" variant="primary" size="sm" onPress={connectLocal} testID="local-connect" />}
            {p.external ? null : <Button label="Stop" icon="stop" variant="outline" size="sm" onPress={stopLocal} testID="local-stop" />}
          </View>
          {p.external ? null : <Log />}
        </View>
      );
    return (
      <View style={{ gap: 10 }}>
        {p.kind === "error" ? <ErrorBox message={p.message} /> : null}
        {p.kind === "error" ? <Log /> : null}
        {localDb() ? (
          <View style={{ gap: 10 }}>
            <Text class="text-sm text-foreground">{`GreptimeDB ${localDb()!.version} is installed (${localDb()!.binary}).`}</Text>
            <View class="flex-row items-center" style={{ gap: 12 }}>
              <Button label="Start GreptimeDB" icon="play" variant="primary" size="sm" onPress={() => void startLocal()} testID="local-start" />
              <View class="flex-row items-center" style={{ gap: 8 }}>
                <Switch
                  testID="local-autostart"
                  accessibilityLabel="Start when GrepDash opens"
                  checked={localDb()!.autoStart}
                  onChange={(e) => setAutoStart(e.checked)}
                  trackClass="h-5 w-9 rounded-full bg-input checked:bg-primary"
                  thumbClass="m-0.5 h-4 w-4 rounded-full bg-background shadow-sm checked:translate-x-4"
                />
                <Text class="text-sm text-foreground">Start when GrepDash opens</Text>
              </View>
            </View>
          </View>
        ) : found() ? (
          <View style={{ gap: 10 }}>
            <Text class="text-sm text-foreground">{`GreptimeDB ${found()!.version} is already installed on this computer (greptime on PATH).`}</Text>
            <Button label="Start it" icon="play" variant="primary" size="sm" onPress={useFound} testID="local-use-found" />
          </View>
        ) : latest() ? (
          <View style={{ gap: 10 }}>
            <Text class="text-sm text-foreground">
              {`GrepDash downloads the official GreptimeDB ${latest()!.version} build for ${platformName()} (${mb(latest()!.size)}) from GitHub, checks it against its published SHA-256, keeps it in ${installRoot()} and starts it at localhost:4000. Nothing else on this computer changes.`}
            </Text>
            <View class="flex-row">
              <Button label={`Install GreptimeDB ${latest()!.version}`} icon="download" variant="primary" size="sm" onPress={() => void installLatest()} testID="local-install" />
            </View>
          </View>
        ) : latestError() ? (
          <View style={{ gap: 8 }}>
            <Text class="text-sm text-destructive">{`Couldn't find the latest GreptimeDB release: ${latestError()}`}</Text>
            <View class="flex-row">
              <Button label="Try again" icon="refresh" size="sm" variant="outline" onPress={() => void lookAround()} testID="local-retry" />
            </View>
          </View>
        ) : (
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Spinner size={14} />
            <Text class="text-sm text-muted-foreground">Looking for the latest GreptimeDB release…</Text>
          </View>
        )}
      </View>
    );
  };

  return (
    <Card style={{ gap: 12 }} testID="local-card">
      <SectionTitle title="GreptimeDB on this computer" right={badge()} />
      {body()}
      {canManage() ? (
        <View class="flex-row items-center" style={{ gap: 6 }} role="button" onPress={() => showOthers.set(!showOthers())} testID="local-others-toggle">
          <Icon name={showOthers() ? "chevronDown" : "chevronRight"} size={12} />
          <Text class="text-xs text-muted-foreground">Other ways to run GreptimeDB</Text>
        </View>
      ) : null}
      {showOthers() ? <OtherWays /> : null}
    </Card>
  );
}
