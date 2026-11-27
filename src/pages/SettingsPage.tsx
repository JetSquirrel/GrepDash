import { signal, Text, View } from "nsh";
import { Switch } from "nsh/base";
import { connection, DEFAULT_CONNECTION, rememberPassword, saveConnection } from "../config";
import { health, type Connection } from "../greptime";
import { Btn, ErrorBox, Field } from "../ui";
import { checkConnection } from "../status";

export function SettingsPage() {
  const draft = signal<Connection>({ ...connection() });
  const remember = signal(rememberPassword());
  const testing = signal(false);
  const result = signal<string | null>(null);
  const error = signal<string | null>(null);
  const set = (k: keyof Connection) => (v: string) => draft.update((d) => ({ ...d, [k]: v }));

  const test = async () => {
    testing.set(true);
    result.set(null);
    error.set(null);
    try {
      const v = await health(draft());
      result.set(`Connected · ${v || "GreptimeDB"}`);
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      testing.set(false);
    }
  };
  const save = async () => {
    await saveConnection({ ...draft(), url: draft().url.trim() || DEFAULT_CONNECTION.url }, remember());
    result.set("Saved");
    void checkConnection();
  };

  return (
    <View style={{ flex: 1, alignItems: "center" }}>
      <View class="rounded-xl border border-border bg-card px-5 py-4" style={{ width: "100%", maxWidth: 620, gap: 12 }}>
        <Text class="text-lg font-semibold text-foreground">Connection</Text>
        <Text class="text-xs text-muted-foreground">
          GreptimeDB's HTTP endpoint: port 4000 for a standalone server, or the HTTPS endpoint of a GreptimeCloud instance.
        </Text>
        <Field label="URL" value={draft().url} onChange={set("url")} placeholder="http://localhost:4000" testID="conn-url" onSubmit={() => void test()} />
        <View class="flex-row flex-wrap" style={{ gap: 12 }}>
          <Field label="Database" value={draft().database} onChange={set("database")} placeholder="public" testID="conn-db" />
          <Field label="Timezone" value={draft().timezone} onChange={set("timezone")} placeholder="+08:00 or Asia/Shanghai" testID="conn-tz" />
        </View>
        <View class="flex-row flex-wrap" style={{ gap: 12 }}>
          <Field label="Username" value={draft().username} onChange={set("username")} placeholder="optional" testID="conn-user" />
          <Field label="Password" value={draft().password} onChange={set("password")} masked placeholder="optional" testID="conn-pass" />
        </View>
        <View class="flex-row items-center" style={{ gap: 8 }}>
          <Switch testID="remember" accessibilityLabel="Remember password" checked={remember()} onChange={(e) => remember.set(e.checked)} />
          <Text class="text-sm text-foreground">Remember password on this device</Text>
        </View>
        {error() ? <ErrorBox message={error()!} /> : null}
        {result() ? (
          <Text class="text-sm text-foreground" testID="conn-result">
            {result()!}
          </Text>
        ) : null}
        <View class="flex-row" style={{ gap: 8, justifyContent: "flex-end" }}>
          <Btn label={testing() ? "Testing…" : "Test connection"} onPress={() => void test()} disabled={testing()} testID="conn-test" />
          <Btn label="Save" primary onPress={() => void save()} testID="conn-save" />
        </View>
      </View>
    </View>
  );
}
