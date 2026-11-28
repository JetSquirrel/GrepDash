let shortcutListener;

export function createHost(player) {
  if (typeof window !== "undefined") {
    shortcutListener?.abort();
    shortcutListener = new AbortController();

    // The web editor handles Mod+Enter before the app keymap can see it.
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.ctrlKey === event.metaKey || event.altKey || event.isComposing || event.keyCode === 229) return;
      if (!event.composedPath().some((node) => node instanceof Element && node.getAttribute("data-testid") === "sql-editor")) return;

      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) player.hostEvent("sql.shortcut", event.shiftKey ? "explain" : "run");
    }, { capture: true, signal: shortcutListener.signal });
  }

  return {
    call(name) {
      throw new Error(`Unknown host function: ${name}`);
    },
  };
}
