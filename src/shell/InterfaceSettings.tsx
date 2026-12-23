import { Clipboard, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Editor } from "nsh/base";
import { INTERFACE_TEMPLATE, parseInterface, type Problem } from "../lib/interface";
import { errorMessage } from "../lib/greptime";
import { toast } from "../state/app";
import { canRestore, COLOR_TOKENS, interfaceErrors, interfacePath, interfaceText, missingDashboards, resetInterface, restoreInterface, saveInterface } from "../state/interface";
import { Icon } from "../ui/icons";
import { Badge, Button, Card, SectionTitle } from "../ui/kit";

/** Resets the interface from anywhere, even when its colors make Settings unreadable. */
export const RESET_KEYS = "mod+alt+shift+d";

/** The interface file: what the sidebar lists, the home page and the colors, applied as it is saved. */
export function InterfaceCard() {
  const saved = () => interfaceText() ?? INTERFACE_TEMPLATE;
  const draft = signal(saved());
  /** The saved text the draft began from. */
  const base = signal(saved());
  const problems = signal<Problem[]>(interfaceErrors());
  const dirty = () => draft() !== base();
  /** The editor shows once asked for: most people never change this. */
  const opened = signal(false);
  const changedOutside = () => dirty() && saved() !== base();

  // The file changed: the editor follows, unless there are edits in it.
  effect(() => {
    const now = saved();
    const errors = interfaceErrors();
    untracked(() => {
      if (dirty()) return;
      draft.set(now);
      base.set(now);
      problems.set(errors);
    });
  });

  const edit = (v: string) => {
    draft.set(v);
    problems.set(parseInterface(v, COLOR_TOKENS).errors);
  };
  const follow = () => {
    draft.set(saved());
    base.set(saved());
    problems.set(interfaceErrors());
  };
  const attempt = async (what: () => Promise<void>) => {
    try {
      await what();
    } catch (e) {
      toast("Could not write the interface", "error", errorMessage(e));
    }
  };
  const apply = () =>
    attempt(async () => {
      const errors = await saveInterface(draft());
      problems.set(errors);
      if (errors.length) return;
      follow();
      toast("Interface saved", "success");
    });

  const editor = () => (
    <View style={{ gap: 12 }}>
      <Text class="text-xs text-muted-foreground">{`Changes to this file show at once. ${keymap.label(RESET_KEYS)} brings the built-in interface back from anywhere.`}</Text>
      {interfacePath() ? (
        <View class="flex-row items-center" style={{ gap: 6 }}>
          <Text class="font-mono text-xs text-muted-foreground" style={{ flex: 1, userSelect: "text" }} testID="interface-path">
            {interfacePath()!}
          </Text>
          <Button icon="copy" size="sm" variant="ghost" hint="Copy the path: changes to the file show within a second or two" onPress={() => void Clipboard.writeText(interfacePath()!).then(() => toast("Copied the path", "success"))} />
        </View>
      ) : null}
      <View class="overflow-hidden rounded-md border border-border" style={{ height: 340 }}>
        <Editor testID="interface-hcl" accessibilityLabel="Interface HCL" language="hcl" value={draft()} onChange={(e) => edit(e.value)} fontSize={13} style={{ flex: 1 }} />
      </View>
    </View>
  );

  return (
    <Card style={{ gap: 12 }} testID="interface-card">
      <SectionTitle title="Interface" right={interfaceText() === null ? <Badge label="built-in" /> : <Badge label="custom" tone="success" />} />
      <View class="flex-row items-center" style={{ gap: 12 }}>
        <Text class="text-sm text-muted-foreground" style={{ flex: 1 }}>
          What the sidebar lists, the page GrepDash opens on, and its colors.
        </Text>
        <Button label={opened() ? "Hide the editor" : "Customize"} icon={opened() ? "chevronDown" : "edit"} variant="outline" size="sm" onPress={() => opened.set(!opened())} testID="interface-open" />
      </View>
      {opened() ? editor() : null}
      {problems().length ? (
        <View class="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2" style={{ gap: 3 }} testID="interface-problems">
          <Text class="text-xs text-destructive">{problems().map((p) => `line ${p.line}: ${p.message}`).join("\n")}</Text>
        </View>
      ) : null}
      {missingDashboards().length ? (
        <View class="flex-row items-center" style={{ gap: 6 }} testID="interface-missing">
          <Icon name="alert" size={14} color="warning" />
          <Text class="text-xs text-muted-foreground" style={{ flex: 1 }}>{`Not on this device, so left out: ${missingDashboards().join(", ")}`}</Text>
        </View>
      ) : null}
      {changedOutside() ? (
        <Text class="text-xs text-muted-foreground" testID="interface-changed">
          The file changed since you began editing. Saving replaces it; Discard edits loads it.
        </Text>
      ) : null}
      {opened() || dirty() || canRestore() ? <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
        {interfaceText() !== null ? (
          <Button
            label="Reset to built-in"
            icon="history"
            variant="ghost"
            onPress={() => void resetInterface().then(follow)}
            testID="interface-reset"
          />
        ) : canRestore() ? (
          <Button label="Bring the old one back" icon="history" variant="ghost" onPress={() => void attempt(() => restoreInterface().then(follow))} testID="interface-restore" />
        ) : null}
        <View style={{ flex: 1 }} />
        {dirty() ? <Button label="Discard edits" variant="ghost" onPress={follow} testID="interface-discard" /> : null}
        {opened() || dirty() ? <Button label="Save" icon="save" variant="primary" disabled={!dirty() || !!problems().length} onPress={() => void apply()} testID="interface-save" /> : null}
      </View> : null}
    </Card>
  );
}
