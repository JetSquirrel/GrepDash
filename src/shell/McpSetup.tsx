import { Clipboard, openUrl, signal, Text, View } from "nsh";
import { Switch } from "nsh/base";
import { claudeCommand, invocation, jsonConfig, MCP_DOCS, PASSWORD_PLACEHOLDER } from "../lib/mcpsetup";
import { toast } from "../state/app";
import { connection } from "../state/connection";
import { appVersion, canInstallMcp, installMcpServer, mcpAllowWrite, mcpInstalled, mcpPath, mcpPhase } from "../state/mcpsetup";
import { draftsDir } from "../state/sharedDrafts";
import { Badge, Button, Card, ErrorBox, SectionTitle, Spinner } from "../ui/kit";
import { Progress } from "./LocalSetup";

/** A setup to copy, with its title and a copy button. */
function Snippet(props: { title: string; text: string; testID: string }) {
  return (
    <View style={{ gap: 4 }}>
      <View class="flex-row items-center" style={{ gap: 6 }}>
        <Text class="text-xs font-medium text-muted-foreground" style={{ flex: 1 }}>
          {props.title}
        </Text>
        <Button icon="copy" size="sm" variant="ghost" accessibilityLabel={`Copy: ${props.title}`} onPress={() => void Clipboard.writeText(props.text).then(() => toast("Copied", "success", props.title))} testID={`${props.testID}-copy`} />
      </View>
      <Text class="rounded-md bg-muted font-mono text-xs text-foreground" style={{ padding: 8, userSelect: "text" }} testID={props.testID}>
        {props.text}
      </Text>
    </View>
  );
}

/** Settings: get GrepDash's MCP server and the setup an AI assistant needs to run it. */
export function McpCard() {
  const inv = () => invocation(mcpInstalled()?.binary ?? mcpPath(), connection(), { allowWrite: mcpAllowWrite(), draftsDir: draftsDir() });
  /** The commands to copy show once asked for. */
  const opened = signal(false);
  const outdated = () => !!mcpInstalled() && !!appVersion() && mcpInstalled()!.version !== appVersion();

  const badge = () => {
    const p = mcpPhase();
    if (p.kind === "installing") return <Badge label="Installing" tone="warning" testID="mcp-state" />;
    if (p.kind === "error") return <Badge label="Problem" tone="danger" testID="mcp-state" />;
    return mcpInstalled() ? <Badge label={`Installed · ${mcpInstalled()!.version}`} tone={outdated() ? "warning" : "success"} testID="mcp-state" /> : <Badge label="Not installed" testID="mcp-state" />;
  };

  const install = () => {
    const p = mcpPhase();
    if (p.kind === "installing") {
      const s = p.step;
      return s.step === "download" && s.total ? (
        <Progress done={s.done} total={s.total} />
      ) : (
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Spinner size={14} />
          <Text class="text-sm text-foreground">{s.step === "verify" ? "Checking the download's SHA-256…" : s.step === "extract" ? "Unpacking…" : "Finding the release…"}</Text>
        </View>
      );
    }
    return (
      <View style={{ gap: 10 }}>
        {p.kind === "error" ? <ErrorBox message={p.message} /> : null}
        {mcpInstalled() ? (
          <Text class="text-sm text-foreground" style={{ userSelect: "text" }} testID="mcp-installed">
            {outdated()
              ? `MCP server ${mcpInstalled()!.version} is installed, older than this GrepDash (${appVersion()}). Update it, then restart your assistants.`
              : `MCP server ${mcpInstalled()!.version} is installed at ${mcpInstalled()!.binary}.`}
          </Text>
        ) : (
          <Text class="text-sm text-foreground">
            {`GrepDash downloads its MCP server ${appVersion()} for this computer from GitHub, checks it against the release's SHA256SUMS and keeps it in ${mcpPath()}. Nothing else on this computer changes.`}
          </Text>
        )}
        {!mcpInstalled() || outdated() ? (
          <View class="flex-row">
            <Button label={mcpInstalled() ? `Update to ${appVersion()}` : "Install MCP server"} icon="download" variant="primary" size="sm" onPress={() => void installMcpServer()} testID="mcp-install" />
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <Card style={{ gap: 12 }} testID="mcp-card">
      <SectionTitle title="AI assistants (MCP)" right={canInstallMcp() ? badge() : undefined} />
      <Text class="text-sm text-muted-foreground">
        Claude Code, Claude Desktop, Cursor and other MCP clients can query GreptimeDB, build dashboards and prepare Data Tools tasks through GrepDash's MCP server. It uses the active connection above.
      </Text>
      {canInstallMcp() ? (
        install()
      ) : (
        <Text class="text-sm text-muted-foreground" testID="mcp-from-source">
          This build can't install the MCP server. Run it from GrepDash's source with Bun: bun mcp/server.ts --url … (see the MCP server docs).
        </Text>
      )}
      {canInstallMcp() && opened() ? (
        <View style={{ gap: 10 }}>
          <View class="flex-row items-center" style={{ gap: 8 }}>
            <Switch
              testID="mcp-allow-write"
              accessibilityLabel="Allow writes"
              checked={mcpAllowWrite()}
              onChange={(e) => mcpAllowWrite.set(e.checked)}
              trackClass="h-5 w-9 rounded-full bg-input checked:bg-primary"
              thumbClass="m-0.5 h-4 w-4 rounded-full bg-background shadow-sm checked:translate-x-4"
            />
            <Text class="text-sm text-foreground" style={{ flex: 1 }}>
              {mcpAllowWrite() ? "Writes allowed: assistants can run writing SQL and change dashboards, flows and tables" : "Read-only: assistants can only read (recommended)"}
            </Text>
          </View>
          <Snippet title="Claude Code: run in a terminal" text={claudeCommand(inv())} testID="mcp-claude" />
          <Snippet title="Claude Desktop, Cursor, VS Code: add to the MCP settings file" text={jsonConfig(inv())} testID="mcp-json" />
          {inv().env.GREPTIMEDB_PASSWORD ? (
            <Text class="text-xs text-muted-foreground" testID="mcp-password-note">
              {`GrepDash leaves the password out: replace ${PASSWORD_PLACEHOLDER} with it after pasting.`}
            </Text>
          ) : null}
          <Text class="text-xs text-muted-foreground" testID="mcp-drafts-note">
            Tasks an assistant prepares show in Start a task, for you to check and run. Assistants set up before GrepDash had this need the setup above again.
          </Text>
          {mcpInstalled() ? null : <Text class="text-xs text-muted-foreground">These work once the MCP server is installed.</Text>}
        </View>
      ) : null}
      <View class="flex-row flex-wrap" style={{ gap: 8 }}>
        {canInstallMcp() ? <Button label={opened() ? "Hide the setup" : "Show the setup to copy"} icon={opened() ? "chevronDown" : "chevronRight"} variant="outline" size="sm" onPress={() => opened.set(!opened())} testID="mcp-open" /> : null}
        <Button label="MCP server docs" icon="external" variant="ghost" size="sm" onPress={() => void openUrl(MCP_DOCS)} testID="mcp-docs" />
      </View>
    </Card>
  );
}
