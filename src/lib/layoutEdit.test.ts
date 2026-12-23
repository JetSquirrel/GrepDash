import { expect, test } from "nsh/test";
import { EXAMPLE_DASHBOARD, parseDashboard } from "./dashboard";
import { draggedSize, dropAt, movedRows, movePanel, place, rectsOf, removePanel, resizePanel, stepDrop, type PanelRect } from "./layoutEdit";

const SRC = `dashboard "d" {
  title = "D"

  # Requests, all routes
  panel "rps" {
    title  = "Requests"
    type   = "stat"
    width  = 6
    height = 4
    promql = "sum(rate(x[1m]))"
  }

  panel "notes" {
    title   = "Notes"
    type    = "text"
    content = <<EOT
  Indented text
stays as written
EOT
  }

  row "Hosts" {
    panel "cpu" {
      title = "CPU"
      sql   = "SELECT 1"
    }
  }

  row "Empty" {
  }
}
`;

const order = (src: string) => parseDashboard(src).dashboard!.rows.map((r) => `${r.title || "-"}: ${r.panels.map((p) => p.id).join(",")}`);

test("moves a panel before another, with its comment, into a row's indentation", () => {
  const next = movePanel(SRC, "rps", { before: "cpu" })!;
  expect(order(next)).toEqual(["-: notes", "Hosts: rps,cpu", "Empty: "]);
  expect(next).toContain(`  row "Hosts" {
    # Requests, all routes
    panel "rps" {
      title  = "Requests"
      type   = "stat"
      width  = 6
      height = 4
      promql = "sum(rate(x[1m]))"
    }

    panel "cpu" {`);
  // The file is otherwise as it was: the gap closes with one blank line.
  expect(next.startsWith(`dashboard "d" {
  title = "D"

  panel "notes" {`)).toBe(true);
});

test("moves a heredoc block without touching its text, and into an empty row", () => {
  const next = movePanel(SRC, "notes", { endOf: "Empty" })!;
  expect(order(next)).toEqual(["-: rps", "Hosts: cpu", "Empty: notes"]);
  expect(next).toContain(`  row "Empty" {
    panel "notes" {
      title   = "Notes"
      type    = "text"
      content = <<EOT
  Indented text
stays as written
EOT
    }
  }
}`);
  expect(parseDashboard(next).dashboard!.rows[2].panels[0].content).toBe("  Indented text\nstays as written");
});

test("moves a panel out of a row to the end of the panels outside rows, and back", () => {
  const out = movePanel(SRC, "cpu", { endOf: "" })!;
  expect(order(out)).toEqual(["-: rps,notes,cpu", "Hosts: ", "Empty: "]);
  expect(out).toContain(`EOT
  }

  panel "cpu" {
    title = "CPU"
    sql   = "SELECT 1"
  }

  row "Hosts" {
  }`);
  expect(order(movePanel(out, "cpu", { endOf: "Hosts" })!)).toEqual(["-: rps,notes", "Hosts: cpu", "Empty: "]);
});

test("a move that changes nothing, or to nowhere, gives null", () => {
  expect(movePanel(SRC, "rps", { before: "rps" })).toBe(null);
  expect(movePanel(SRC, "rps", { before: "notes" })).toBe(null);
  expect(movePanel(SRC, "rps", { before: "missing" })).toBe(null);
  expect(movePanel(SRC, "rps", { endOf: "No such row" })).toBe(null);
  expect(movePanel(SRC.replace('sql   = "SELECT 1"', 'sql = "SELECT 1'), "rps", { endOf: "Hosts" })).toBe(null);
});

test("resizes in place, keeping the alignment, and adds a size a panel lacks", () => {
  const next = resizePanel(SRC, "rps", 12, 6)!;
  expect(next).toContain(`    width  = 12\n    height = 6\n`);
  expect(next.replace("width  = 12", "width  = 6").replace("height = 6", "height = 4")).toBe(SRC);
  const cpu = resizePanel(SRC, "cpu", 8, 5)!;
  expect(cpu).toContain(`    panel "cpu" {\n      title = "CPU"\n      width = 8\n      height = 5\n      sql   = "SELECT 1"\n`);
  const p = parseDashboard(cpu).dashboard!.rows[1].panels[0];
  expect([p.width, p.height]).toEqual([8, 5]);
  // Clamped to the grid; the same size changes nothing.
  const wide = parseDashboard(resizePanel(SRC, "rps", 40, 0)!).dashboard!.rows[0].panels[0];
  expect([wide.width, wide.height]).toEqual([24, 2]);
  expect(resizePanel(SRC, "rps", 6, 4)).toBe(null);
});

test("removes a panel with its comment", () => {
  const next = removePanel(SRC, "rps")!;
  expect(order(next)).toEqual(["-: notes", "Hosts: cpu", "Empty: "]);
  expect(next.includes("Requests, all routes")).toBe(false);
  expect(next.startsWith(`dashboard "d" {\n  title = "D"\n\n  panel "notes" {`)).toBe(true);
});

test("every panel of the example dashboard can move to every place and the HCL still reads", () => {
  const d = parseDashboard(EXAMPLE_DASHBOARD).dashboard!;
  const ids = d.rows.flatMap((r) => r.panels.map((p) => p.id));
  for (const id of ids) {
    for (const target of [...ids.map((before) => ({ before })), ...d.rows.map((r) => ({ endOf: r.title }))]) {
      const next = movePanel(EXAMPLE_DASHBOARD, id, target);
      if (next === null) continue;
      const r = parseDashboard(next);
      expect(r.errors).toEqual([]);
      expect(r.dashboard!.rows.flatMap((x) => x.panels.map((p) => p.id)).sort()).toEqual([...ids].sort());
    }
  }
});

test("where a dropped panel lands", () => {
  // Two rows: a | b | c, then the "Hosts" row header, then d.
  const panels: PanelRect[] = [
    { id: "a", row: "", x: 0, y: 0, width: 100, height: 100 },
    { id: "b", row: "", x: 100, y: 0, width: 100, height: 100 },
    { id: "c", row: "", x: 200, y: 0, width: 100, height: 100 },
    { id: "d", row: "Hosts", x: 0, y: 140, width: 300, height: 100 },
  ];
  const rows = [{ title: "Hosts", x: 0, y: 105, width: 300, height: 30 }];
  expect(dropAt(panels, rows, "a", 120, 50)).toEqual({ before: "b" });
  expect(dropAt(panels, rows, "a", 180, 50)).toEqual({ before: "c" });
  expect(dropAt(panels, rows, "a", 280, 50)).toEqual({ endOf: "" });
  expect(dropAt(panels, rows, "c", 10, 50)).toEqual({ before: "a" });
  expect(dropAt(panels, rows, "a", 50, 120)).toEqual({ endOf: "Hosts" });
  // Nothing fits beside a panel as wide as the dashboard: above it or below it.
  expect(dropAt(panels, rows, "a", 250, 160)).toEqual({ before: "d" });
  expect(dropAt(panels, rows, "a", 20, 220)).toEqual({ endOf: "Hosts" });
  // Let go where it was.
  expect(dropAt(panels, rows, "b", 190, 90)).toBe(null);
  // Past everything: the nearest panel decides.
  expect(dropAt(panels, rows, "d", 290, 400)).toEqual({ endOf: "" });
  expect(dropAt([panels[0]], [], "a", 10, 10)).toBe(null);
});

test("a panel steps earlier and later in reading order, across rows", () => {
  const d = parseDashboard(SRC).dashboard!;
  expect(stepDrop(d, "rps", -1)).toBe(null);
  expect(stepDrop(d, "notes", -1)).toEqual({ before: "rps" });
  expect(stepDrop(d, "rps", 1)).toEqual({ endOf: "" });
  expect(order(movePanel(SRC, "rps", stepDrop(d, "rps", 1)!)!)).toEqual(["-: notes,rps", "Hosts: cpu", "Empty: "]);
  expect(stepDrop(d, "notes", 1)).toEqual({ endOf: "Hosts" });
  expect(stepDrop(d, "cpu", 1)).toBe(null);
});

test("panels stand side by side, wrap, and leave a collapsed row's place", () => {
  const d = parseDashboard(EXAMPLE_DASHBOARD).dashboard!;
  const at = place(d.rows);
  for (const row of d.rows) {
    let used = 0;
    let y = -1;
    for (const p of row.panels) {
      const is = at.panels.get(p.id)!;
      if (used + p.width > 24) used = 0;
      expect([is.col, is.span, is.height]).toEqual([used, p.width, p.height * 30 + 10]);
      expect(is.y >= y).toBe(true);
      used += p.width;
      y = is.y;
    }
  }
  const first = d.rows.find((r) => r.title)!;
  const closed = place(d.rows, (t) => t === first.title);
  expect(first.panels.some((p) => closed.panels.has(p.id))).toBe(false);
  expect(closed.height < at.height).toBe(true);
});

test("what a drag shows is what it writes", () => {
  const d = parseDashboard(EXAMPLE_DASHBOARD).dashboard!;
  const { panels, rows } = rectsOf(place(d.rows), 1200);
  let moves = 0;
  for (const { id } of panels)
    for (const over of [...panels, ...rows])
      for (const side of [0.2, 0.8]) {
        const to = dropAt(panels, rows, id, over.x + over.width * side, over.y + over.height * side);
        if (!to) continue;
        const shown = movedRows(d.rows, id, to).map((r) => [r.title, r.panels.map((p) => p.id)]);
        const written = movePanel(EXAMPLE_DASHBOARD, id, to) ?? EXAMPLE_DASHBOARD;
        expect(shown).toEqual(parseDashboard(written).dashboard!.rows.map((r) => [r.title, r.panels.map((p) => p.id)]));
        moves++;
      }
  expect(moves > 50).toBe(true);
});

test("a dragged edge snaps to whole columns and rows, within the dashboard", () => {
  const at = { row: "", col: 12, span: 6, y: 0, height: 4 * 30 + 10 };
  expect(draggedSize(at, 1200, 60, 40)).toEqual({ width: 7, height: 5 });
  expect(draggedSize(at, 1200, 900, 0)).toEqual({ width: 12, height: 4 });
  expect(draggedSize(at, 1200, -900, -900)).toEqual({ width: 2, height: 2 });
});
