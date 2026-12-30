import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

interface Point { row: number; col: number }

// The fullscreen renderer selects the main viewport, not a custom overlay.
// Keep a stable copy of the rendered rows during a drag, even while streaming.
export class Selection {
  readonly lines: readonly string[];
  anchor: Point;
  cursor: Point;

  constructor(lines: readonly string[], point: Point) {
    this.lines = lines;
    this.anchor = this.cursor = point;
  }

  move(row: number, col: number) {
    this.cursor = { row: Math.max(0, Math.min(this.lines.length - 1, row)), col: Math.max(0, col) };
  }

  private range(row: number) {
    const a = this.anchor, b = this.cursor;
    const [first, last] = a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
    if (row < first.row || row > last.row) return;
    const line = stripTerminalSequences(this.lines[row] ?? "");
    // Round a click on the second cell of a wide grapheme outwards.
    const start = row === first.row ? visibleWidth(sliceByColumn(line, 0, first.col, true)) : 0;
    const end = row === last.row ? visibleWidth(sliceByColumn(line, 0, last.col + 1)) : visibleWidth(line);
    return { line, start, end };
  }

  text() {
    const parts: string[] = [];
    for (let i = Math.min(this.anchor.row, this.cursor.row); i <= Math.max(this.anchor.row, this.cursor.row); i++) {
      const { line, start, end } = this.range(i)!;
      parts.push(sliceByColumn(line, start, end - start).trimEnd());
    }
    return parts.join("\n");
  }

  highlight(row: number) {
    const range = this.range(row);
    if (!range) return this.lines[row] ?? "";
    const { line, start, end } = range;
    return sliceByColumn(line, 0, start) + "\x1b[7m" + sliceByColumn(line, start, end - start) + "\x1b[27m" + sliceByColumn(line, end, visibleWidth(line));
  }
}
