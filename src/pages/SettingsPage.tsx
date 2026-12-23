import { appInfo, effect, openUrl, Scroll, signal, Text, untracked, View } from "nsh";
import { Switch } from "nsh/base";
import { errorMessage, health } from "../lib/greptime";
import { prefs, setPrefs, toast, type Theme } from "../state/app";
import { activeId, addProfile, DEFAULT_CONNECTION, profiles, removeProfile, saveProfile, useProfile, type Profile } from "../state/connection";
import { confirmDanger } from "../ui/confirm";
import { LocalGreptimeCard } from "../shell/LocalSetup";
import { InterfaceCard } from "../shell/InterfaceSettings";
import { McpCard } from "../shell/McpSetup";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, ErrorBox, Segmented, SectionTitle, TextField } from "../ui/kit";
import { compactWorkspace } from "../ui/layout";

export function SettingsPage() {
  const editing = signal<string>(activeId());
  const draft = signal<Profile>({ ...profiles().find((p) => p.id === activeId())! });
  const testing = signal(false);
  const testResult = signal<{ ok: boolean; text: string } | null>(null);

  effect(() => {
    const id = editing();
    untracked(() => {
      const p = profiles().find((x) => x.id === id);
      if (p) draft.set({ ...p, conn: { ...p.conn } });
      testResult.set(null);
    });
  });

  const set = (k: keyof Profile["conn"]) => (v: string) => draft.update((d) => ({ ...d, conn: { ...d.conn, [k]: v } }));

  const test = async () => {
    testing.set(true);
    testResult.set(null);
    try {
      const v = await health(draft().conn);
      testResult.set({ ok: true, text: `Connected · GreptimeDB ${v}` });
    } catch (e) {
      testResult.set({ ok: false, text: errorMessage(e) });
    } finally {
      testing.set(false);
    }
  };
  const save = () => {
    const d = draft();
    saveProfile({ ...d, name: d.name.trim() || "Untitled", conn: { ...d.conn, url: d.conn.url.trim() || DEFAULT_CONNECTION.url, database: d.conn.database.trim() || "public" } });
    toast("Connection saved", "success", d.name);
    if (d.id === activeId()) useProfile(d.id);
  };
  const remove = async () => {
    const d = draft();
    if (!(await confirmDanger(`Remove ${d.name}?`, "Only the saved connection is removed; nothing changes in the database.", "Remove"))) return;
    removeProfile(d.id);
    editing.set(activeId());
  };

  return (
    <Scroll style={{ flex: 1 }} contentStyle={{ padding: compactWorkspace() ? 10 : 20, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: 920, gap: 16 }}>
        <LocalGreptimeCard />
        <Card style={{ gap: 14 }}>
          <SectionTitle title="Connections" right={<Button label="Add" icon="plus" size="sm" variant="outline" onPress={() => editing.set(addProfile().id)} testID="conn-add" />} />
          <View style={{ flexDirection: compactWorkspace() ? "column" : "row", gap: 16 }}>
            <View style={{ width: compactWorkspace() ? undefined : 230, gap: 4 }}>
              <Each of={profiles()} key={(p) => p.id}>
                {(p) => (
                  <View
                    role="button"
                    testID={`conn-${p().id}`}
                    accessibilityLabel={p().name}
                    accessibilityState={{ selected: editing() === p().id }}
                    onPress={() => editing.set(p().id)}
                    class={`rounded-md border px-3 py-2 ${editing() === p().id ? "border-primary bg-accent" : "border-border hover:bg-accent"}`}
                    style={{ gap: 2 }}
                  >
                    <View class="flex-row items-center" style={{ gap: 6 }}>
                      <Icon name="server" size={14} color={editing() === p().id ? "primary" : "muted-foreground"} />
                      <Text class="text-sm font-medium text-foreground" style={{ flex: 1, numberOfLines: 1 }}>
                        {p().name}
                      </Text>
                      {activeId() === p().id ? <Badge label="active" tone="success" /> : null}
                    </View>
                    <Text class="font-mono text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {p().conn.url}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            <View style={{ flex: 1, gap: 12 }}>
              <View class="flex-row" style={{ gap: 12 }}>
                <TextField label="Name" value={draft().name} onChange={(v) => draft.update((d) => ({ ...d, name: v }))} testID="conn-name" />
                <TextField label="Default database" value={draft().conn.database} onChange={set("database")} placeholder="public" testID="conn-db" />
              </View>
              <TextField label="HTTP endpoint" value={draft().conn.url} onChange={set("url")} placeholder="http://localhost:4000" mono block testID="conn-url" onSubmit={() => void test()} />
              <View class="flex-row" style={{ gap: 12 }}>
                <TextField label="Username" value={draft().conn.username} onChange={set("username")} placeholder="optional" testID="conn-user" />
                <TextField label="Password" value={draft().conn.password} onChange={set("password")} placeholder="optional" masked testID="conn-pass" />
              </View>
              <View style={{ flexDirection: compactWorkspace() ? "column" : "row", alignItems: compactWorkspace() ? "stretch" : "flex-end", gap: 10 }}>
                <TextField label="Timezone" value={draft().conn.timezone} onChange={set("timezone")} placeholder="+08:00 or Asia/Shanghai" block={compactWorkspace()} width={compactWorkspace() ? undefined : 220} testID="conn-tz" />
                <View class="flex-row items-center" style={{ gap: 8, height: 32 }}>
                  <Switch
                    testID="remember"
                    accessibilityLabel="Remember password"
                    checked={draft().remember}
                    onChange={(e) => draft.update((d) => ({ ...d, remember: e.checked }))}
                    trackClass="h-5 w-9 rounded-full bg-input checked:bg-primary"
                    thumbClass="m-0.5 h-4 w-4 rounded-full bg-background shadow-sm checked:translate-x-4"
                  />
                  <Text class="text-sm text-foreground">Remember password on this device</Text>
                </View>
              </View>
              {testResult() ? (
                testResult()!.ok ? (
                  <View class="flex-row items-center rounded-md border border-success/40 bg-success/10 px-3 py-2" style={{ gap: 8 }} testID="conn-result">
                    <Icon name="check" size={16} color="success" />
                    <Text class="text-sm text-foreground">{testResult()!.text}</Text>
                  </View>
                ) : (
                  <ErrorBox message={testResult()!.text} />
                )
              ) : null}
              <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
                {profiles().length > 1 ? <Button label="Remove" icon="trash" variant="ghost" onPress={() => void remove()} testID="conn-remove" /> : null}
                <View style={{ flex: 1 }} />
                <Button label="Test connection" icon="link" variant="outline" busy={testing()} onPress={() => void test()} testID="conn-test" />
                {activeId() !== draft().id ? (
                  <Button
                    label="Save & use"
                    variant="outline"
                    onPress={() => {
                      save();
                      useProfile(draft().id);
                    }}
                    testID="conn-use"
                  />
                ) : null}
                <Button label="Save" icon="save" variant="primary" onPress={save} testID="conn-save" />
              </View>
            </View>
          </View>
        </Card>
        <McpCard />
        <InterfaceCard />
        <View style={{ flexDirection: compactWorkspace() ? "column" : "row", gap: 16 }}>
          <Card style={{ flex: 1, gap: 12 }}>
            <SectionTitle title="Appearance" />
            <Segmented<Theme>
              value={prefs().theme}
              options={[
                { value: "system", label: "System", icon: "monitor" },
                { value: "light", label: "Light", icon: "sun" },
                { value: "dark", label: "Dark", icon: "moon" },
              ]}
              onChange={(v) => setPrefs({ theme: v })}
              testID="theme"
            />
          </Card>
          <Card style={{ flex: 1, gap: 12 }}>
            <SectionTitle title="Queries" />
            <View class="flex-row items-center" style={{ gap: 10 }}>
              <Text class="text-sm text-foreground" style={{ flex: 1 }}>
                Rows in table previews
              </Text>
              <TextField
                value={String(prefs().previewLimit)}
                onChange={(v) => setPrefs({ previewLimit: Math.min(Math.max(parseInt(v, 10) || 1, 1), 100_000) })}
                width={100}
                numeric
                testID="preview-limit"
              />
            </View>
          </Card>
        </View>
        <Card style={{ gap: 8 }}>
          <SectionTitle title="About" />
          <Text class="text-sm text-foreground">{`GrepDash ${appInfo().version} — an unofficial dashboard for GreptimeDB, built with NSH and nsh-o11y.`}</Text>
          <View class="flex-row" style={{ gap: 8 }}>
            <Button label="Source" icon="external" variant="ghost" size="sm" onPress={() => void openUrl("https://github.com/JetSquirrel/GrepDash")} />
            <Button label="GreptimeDB docs" icon="external" variant="ghost" size="sm" onPress={() => void openUrl("https://docs.greptime.com")} />
          </View>
        </Card>
      </View>
    </Scroll>
  );
}
