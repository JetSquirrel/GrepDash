import { AlertDialog } from "nsh/base";

/** Asks before something that cannot be undone; resolves true when the user confirms. */
export async function confirmDanger(title: string, description: string, action = "Delete"): Promise<boolean> {
  const r = await AlertDialog.show({
    title,
    description,
    actions: [
      { id: "cancel", label: "Cancel", role: "cancel" },
      { id: "ok", label: action, role: "destructive" },
    ],
  });
  return r.action === "ok";
}
