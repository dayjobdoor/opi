import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { cells, type Game, ghost, HIDDEN, type Kind, level, NEXT_COUNT, preview, VISIBLE, WIDTH } from "./engine.ts";
import { center, type Paint } from "../ui.ts";
import type { Palette } from "./palette.ts";
import { type Callout, calloutStage, countdownLabel, CURTAIN_MS, FLASH_MS, resumable, type Session } from "./play.ts";
import type { Text } from "./text.ts";

/** Board with its walls, two help lines below: every screen has exactly this many lines, so nothing jumps. */
export const ROWS = VISIBLE + 4;
const BODY = VISIBLE + 2;
const BOARD = WIDTH * 2 + 2;
// Compact: hold and score | board | next and time. Wide adds boxes and a stats column.
const COMPACT = { widths: [10, BOARD, 10], gap: 1 };
const WIDE = { widths: [20, BOARD, 12, 20], gap: 2 };
const span = ({ widths, gap }: { widths: number[]; gap: number }) => widths.reduce((a, b) => a + b) + gap * (widths.length - 1);
export const MIN_WIDTH = span(COMPACT);
export const WIDE_WIDTH = span(WIDE);

type Segment = [ThemeColor, string];
type View = { session: Session; theme: Paint; palette: Palette; text: Text };

export function layout(width: number): "compact" | "wide" {
  return width >= WIDE_WIDTH ? "wide" : "compact";
}

export function renderTetris({ width, ...view }: View & { width: number }): string[] {
  const body = view.session.phase.kind === "title" ? titleScreen(view, width) : playScreen(view, width);
  const help = view.text.help.map((line) => center(view.theme.fg("muted", line), width));
  return [...body, ...help].map((line) => truncateToWidth(line, width));
}

export function renderTooSmall({ width, rows, theme, text }: { width: number; rows: number; theme: Paint; text: Text }): string[] {
  const message = text.tooSmall(`${MIN_WIDTH}×${ROWS}`, `${width}×${rows}`);
  return wrapTextWithAnsi(theme.fg("warning", message), Math.max(1, width));
}

function playScreen(view: View, width: number): string[] {
  const board = boardLines(view);
  if (layout(width) === "compact") return columns(COMPACT, [compactLeft(view), board, compactRight(view)], width);
  return columns(WIDE, [wideLeft(view), board, wideNext(view), wideStats(view)], width);
}

function columns({ widths, gap }: { widths: number[]; gap: number }, cols: string[][], width: number): string[] {
  const margin = " ".repeat(Math.max(0, Math.floor((width - span({ widths, gap })) / 2)));
  return Array.from({ length: BODY }, (_, row) => margin + widths.map((w, i) => fit(cols[i]?.[row] ?? "", w)).join(" ".repeat(gap)));
}

// ── Title ──────────────────────────────────────────────────────────────────────────────────────────────────────

// 3×5 glyphs for the logo and the countdown.
type Glyph = [string, string, string, string, string];
const GLYPHS = {
  T: ["###", ".#.", ".#.", ".#.", ".#."],
  E: ["###", "#..", "##.", "#..", "###"],
  R: ["##.", "#.#", "##.", "#.#", "#.#"],
  I: ["###", ".#.", ".#.", ".#.", "###"],
  S: ["###", "#..", "###", "..#", "###"],
  G: ["###", "#..", "#.#", "#.#", "###"],
  O: ["###", "#.#", "#.#", "#.#", "###"],
  "1": [".#.", "##.", ".#.", ".#.", "###"],
  "2": ["###", "..#", "###", "#..", "###"],
  "3": ["###", "..#", "###", "..#", "###"],
} satisfies Record<string, Glyph>;
// The classic logo's letter colors: red, orange, yellow, green, cyan, purple.
const LOGO: [keyof typeof GLYPHS, Kind][] = [
  ["T", "Z"],
  ["E", "L"],
  ["T", "O"],
  ["R", "S"],
  ["I", "I"],
  ["S", "T"],
];

function titleScreen({ session, theme, palette, text }: View, width: number): string[] {
  const gap = " ".repeat(width >= 60 ? 2 : 1);
  const logo = GLYPHS.T.map((_, y) =>
    LOGO.map(([letter, kind]) => theme.fg(palette[kind], [...GLYPHS[letter][y]!].map((px) => (px === "#" ? "██" : "  ")).join(""))).join(gap),
  );
  const key = (k: string) => theme.bold(theme.fg("accent", k.padEnd(7)));
  const entry = (k: string, label: string) => key(k) + theme.fg("text", label);
  const menu = resumable(session.game)
    ? [
        entry("enter", text.resume),
        " ".repeat(7) + theme.fg("muted", text.saved(number(session.game.score), level(session.game))),
        entry("n", text.newGame),
      ]
    : [entry("enter", text.start)];
  menu.push(entry("←→", `${text.startLevel}  ${session.startLevel}`), entry("g", `${text.ghost}  ${session.ghost ? text.on : text.off}`), entry("q", text.quit));
  const menuWidth = Math.max(...menu.map(visibleWidth));
  const best = session.best > 0 ? [center(theme.fg("muted", `${text.best}  `) + theme.bold(theme.fg("text", number(session.best))), width)] : [];
  const lines = [
    "",
    "",
    ...logo.map((line) => center(line, width)),
    "",
    center(theme.fg("muted", text.tagline), width),
    "",
    "",
    ...menu.map((line) => center(fit(line, menuWidth), width)),
    "",
    ...best,
  ];
  return Array.from({ length: BODY }, (_, i) => lines[i] ?? "");
}

// ── Board ──────────────────────────────────────────────────────────────────────────────────────────────────────

function boardLines(view: View): string[] {
  const { theme, text } = view;
  const grid = boardGrid(view);
  const overlay = boardOverlay(view);
  const top = Math.floor((VISIBLE - overlay.length) / 2);
  const wall = theme.fg("border", "│");
  const rows = grid.map((segments, row) => wall + (overlay[row - top] ?? paint(segments, theme)) + wall);
  const title = ` ${text.title} `;
  const side = WIDTH * 2 - visibleWidth(title);
  return [
    theme.fg("border", `╭${"─".repeat(Math.floor(side / 2))}`) + theme.bold(theme.fg("accent", title)) + theme.fg("border", `${"─".repeat(Math.ceil(side / 2))}╮`),
    ...rows,
    theme.fg("border", `╰${"─".repeat(WIDTH * 2)}╯`),
  ];
}

const EMPTY: Segment = ["borderMuted", " ·"];

/** The visible field as colored cells, with the flash, the pieces, the countdown and the curtain drawn in. */
function boardGrid({ session, palette }: View): Segment[][] {
  const { game, phase, flash, clock } = session;
  if (phase.kind === "paused") return Array.from({ length: VISIBLE }, () => Array(WIDTH).fill(EMPTY));
  const { board, flashing } = flash ? beforeClear(game.board, flash.rows) : { board: game.board, flashing: new Set<number>() };
  const progress = flash ? Math.min(1, (clock - flash.born) / FLASH_MS) : 0;
  const curtain = phase.kind === "over" ? Math.ceil(Math.min(1, (clock - phase.at) / CURTAIN_MS) * VISIBLE) : 0;

  const grid = board.slice(HIDDEN).map((line, row): Segment[] =>
    [...line].map((cell, x): Segment => {
      if (flashing.has(row + HIDDEN)) return wiped({ x, progress }) ? EMPTY : ["text", "██"];
      if (row >= VISIBLE - curtain) return cell === "." ? ["borderMuted", "░░"] : ["dim", "██"];
      return cell === "." ? EMPTY : [palette[cell as Kind], "██"];
    }),
  );
  const live = (phase.kind === "playing" || phase.kind === "countdown") && !flash;
  if (live) {
    const color = palette[game.active.kind];
    if (session.ghost) for (const [x, y] of cells(ghost(game))) put(grid, x, y - HIDDEN, [color, "░░"]);
    for (const [x, y] of cells(game.active)) put(grid, x, y - HIDDEN, [color, "██"]);
  }
  if (phase.kind === "countdown") stamp(grid, countdownLabel(phase.ms));
  return grid;
}

/** The board as it was before a clear collapsed it, and the rows that were cleared. */
export function beforeClear(board: string[], rows: number[]): { board: string[]; flashing: Set<number> } {
  const restored = board.slice(rows.length);
  for (const y of rows.toSorted((a, b) => a - b)) restored.splice(y, 0, "#".repeat(WIDTH));
  return { board: restored, flashing: new Set(rows) };
}

/** The flash holds for a moment, then wipes out from the middle column. */
export function wiped({ x, progress }: { x: number; progress: number }): boolean {
  const reach = ((progress - 0.3) / 0.7) * (WIDTH / 2);
  return Math.abs(x + 0.5 - WIDTH / 2) < reach;
}

/** Rows above the visible field are not in the grid. */
function put(grid: Segment[][], x: number, y: number, segment: Segment): void {
  const row = grid[y];
  if (row) row[x] = segment;
}

function stamp(grid: Segment[][], label: ReturnType<typeof countdownLabel>): void {
  const glyphs = label === "GO" ? [GLYPHS.G, GLYPHS.O] : [GLYPHS[label]];
  const wide = glyphs.length * 4 - 1;
  const left = Math.floor((WIDTH - wide) / 2);
  const top = Math.floor((VISIBLE - 5) / 2);
  glyphs.forEach((glyph, i) =>
    glyph.forEach((line, y) => [...line].forEach((px, x) => px === "#" && put(grid, left + i * 4 + x, top + y, ["accent", "██"]))),
  );
}

/** Text panels laid over the middle of the board: pause and game over. */
function boardOverlay({ session, theme, text }: View): string[] {
  const { phase } = session;
  const inner = WIDTH * 2;
  const rule = theme.fg("border", "─".repeat(inner));
  const heading = (label: string, color: ThemeColor) => center(theme.bold(theme.fg(color, label)), inner);
  const key = (k: string, label: string) => fit(`  ${theme.bold(theme.fg("accent", k.padEnd(4)))}${theme.fg("text", label)}`, inner);
  const figure = (label: string, n: number) => `  ${spread({ left: theme.fg("muted", label), right: theme.bold(theme.fg("text", number(n))), width: inner - 4 })}  `;
  if (phase.kind === "paused") {
    return [
      rule,
      "",
      heading(text.paused, "warning"),
      "",
      key("p", text.unpause),
      key("r", text.restart),
      key("g", `${text.ghost}  ${session.ghost ? text.on : text.off}`),
      key("q", text.saveQuit),
      "",
      rule,
    ].map((line) => fit(line, inner));
  }
  if (phase.kind === "over" && session.clock - phase.at >= CURTAIN_MS) {
    return [
      rule,
      "",
      heading(text.gameOver, "error"),
      "",
      figure(text.score, session.game.score),
      figure(text.best, session.best),
      session.newBest ? heading(text.newBest, "success") : "",
      "",
      key("r", text.retry),
      key("q", text.quit),
      "",
      rule,
    ].map((line) => fit(line, inner));
  }
  return [];
}

// ── Panels ─────────────────────────────────────────────────────────────────────────────────────────────────────

function compactLeft(view: View): string[] {
  const { session, theme, palette, text } = view;
  const { game } = session;
  const label = (s: string) => theme.fg("muted", s);
  const value = (n: number) => theme.bold(theme.fg("text", number(n)));
  const lines = [
    label(text.hold),
    ...holdPiece(game, palette, theme, 10),
    "",
    label(text.score),
    value(game.score),
    "",
    label(text.level),
    value(level(game)),
    "",
    label(text.lines),
    value(game.lines),
    "",
    label(text.best),
    value(Math.max(session.best, game.score)),
    "",
  ];
  return [...lines, ...calloutLines(view, 10).slice(0, BODY - lines.length)];
}

function compactRight({ session, theme, palette, text }: View): string[] {
  const { game } = session;
  const label = (s: string) => theme.fg("muted", s);
  const value = (s: string) => theme.bold(theme.fg("text", s));
  return [
    label(text.next),
    ...game.queue.slice(0, NEXT_COUNT).flatMap((kind) => [...piece(kind, palette[kind], theme, 10), ""]),
    label(text.time),
    value(clockTime(game.stats.timeMs)),
    "",
    label(text.pps),
    value(pps(game)),
  ];
}

function wideLeft(view: View): string[] {
  const { session, theme, palette, text } = view;
  const { game } = session;
  const row = (label: string, n: number) => spread({ left: theme.fg("muted", label), right: theme.bold(theme.fg("text", number(n))), width: 16 });
  const lines = [
    ...box({ title: text.hold, lines: holdPiece(game, palette, theme, 16), width: 20, theme }),
    "",
    ...box({
      lines: [
        row(text.score, game.score),
        row(text.best, Math.max(session.best, game.score)),
        row(text.level, level(game)),
        row(text.lines, game.lines),
      ],
      width: 20,
      theme,
    }),
    "",
  ];
  return [...lines, ...calloutLines(view, 20).slice(0, BODY - lines.length)];
}

function wideNext({ session, theme, palette, text }: View): string[] {
  const pieces = session.game.queue.slice(0, NEXT_COUNT).flatMap((kind, i) => [...(i > 0 ? [""] : []), ...piece(kind, palette[kind], theme, 8)]);
  return box({ title: text.next, lines: pieces, width: 12, theme });
}

function wideStats({ session, theme, text }: View): string[] {
  const { stats } = session.game;
  const row = (label: string, value: string) => spread({ left: theme.fg("muted", label), right: theme.fg("text", value), width: 16 });
  return box({
    title: text.stats,
    lines: [
      row(text.time, clockTime(stats.timeMs)),
      row(text.pieces, number(stats.pieces)),
      row(text.pps, pps(session.game)),
      null,
      row(text.clears[1], number(stats.single)),
      row(text.clears[2], number(stats.double)),
      row(text.clears[3], number(stats.triple)),
      row(text.clears[4], number(stats.tetris)),
      row(text.tspin, number(stats.tspin)),
    ],
    width: 20,
    theme,
  });
}

/** Live callouts, newest first, each a few centered lines that dim as they age. */
function calloutLines({ session, theme, palette, text }: View, width: number): string[] {
  const out: string[] = [];
  for (const callout of session.callouts.toReversed()) {
    const stage = calloutStage(session.clock - callout.born);
    if (!stage) continue;
    const style = (color: ThemeColor, s: string) =>
      stage === "fading" ? theme.fg("dim", s) : stage === "fresh" ? theme.bold(theme.fg(color, s)) : theme.fg(color, s);
    if (out.length) out.push("");
    // Not wrapTextWithAnsi: it breaks Japanese inside a word.
    const rows = calloutText(callout, text, palette).flatMap(([color, s]) => (visibleWidth(s) > width ? s.split(" ") : [s]).map((word) => style(color, word)));
    out.push(...rows.map((row) => center(row, width)));
  }
  return out;
}

function calloutText(callout: Callout, text: Text, palette: Palette): Segment[] {
  if (callout.kind === "level") return [["accent", text.levelUp], ["text", `${text.level} ${callout.level}`]];
  const { clear } = callout;
  const lines: Segment[] = callout.perfect ? [["accent", text.perfect]] : [];
  if (clear.tspin !== "none") lines.push([palette.T, clear.tspin === "mini" ? `${text.tspin} ${text.mini}` : text.tspin]);
  // clears[0] is empty: no line cleared.
  const cleared = text.clears[clear.lines];
  if (cleared) lines.push([clear.lines === 4 ? palette.I : "text", cleared]);
  if (clear.b2b) lines.push(["warning", text.b2b]);
  if (clear.combo > 0) lines.push(["success", text.combo(clear.combo)]);
  lines.push(["muted", `+${number(clear.points)}`]);
  return lines;
}

function holdPiece(game: Game, palette: Palette, theme: Paint, width: number): string[] {
  if (!game.hold) return ["", ""];
  return piece(game.hold, game.holdUsed ? "dim" : palette[game.hold], theme, width);
}

/** A kind in spawn orientation, centered in `width`, always two lines tall so panels keep their rows. */
function piece(kind: Kind, color: ThemeColor, theme: Paint, width: number): string[] {
  const shape = preview(kind);
  const wide = Math.max(...shape.map(([x]) => x)) + 1;
  const indent = " ".repeat(Math.floor((width - wide * 2) / 2));
  return [0, 1].map((y) => {
    let row = "";
    for (let x = 0; x < wide; x++) row += shape.some(([cx, cy]) => cx === x && cy === y) ? "██" : "  ";
    return row.trim() ? indent + theme.fg(color, row.trimEnd()) : "";
  });
}

/** Lines in a rounded box; a null line is a divider. */
function box({ title, lines, width, theme }: { title?: string; lines: (string | null)[]; width: number; theme: Paint }): string[] {
  const line = (s: string) => theme.fg("borderMuted", s);
  const inner = width - 2;
  let top = line(`╭${"─".repeat(inner)}╮`);
  if (title) {
    const label = truncateToWidth(title, inner - 2, "");
    const rest = inner - visibleWidth(label) - 2;
    const lead = Math.min(1, rest);
    top = line(`╭${"─".repeat(lead)} `) + theme.bold(theme.fg("muted", label)) + line(` ${"─".repeat(rest - lead)}╮`);
  }
  return [
    top,
    ...lines.map((content) => (content === null ? line(`├${"─".repeat(inner)}┤`) : line("│ ") + fit(content, inner - 2) + line(" │"))),
    line(`╰${"─".repeat(inner)}╯`),
  ];
}

// ── Text ───────────────────────────────────────────────────────────────────────────────────────────────────────

export function clockTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

/** Pieces per second of play time. */
export function pps(game: Game): string {
  return (game.stats.timeMs > 0 ? game.stats.pieces / (game.stats.timeMs / 1000) : 0).toFixed(2);
}

function number(n: number): string {
  return n.toLocaleString("en-US");
}

function paint(segments: Segment[], theme: Paint): string {
  let out = "";
  let i = 0;
  while (i < segments.length) {
    const [color] = segments[i]!;
    let run = "";
    while (i < segments.length && segments[i]![0] === color) run += segments[i++]![1];
    out += theme.fg(color, run);
  }
  return out;
}

/** Padded or cut to exactly `width`. */
const fit = (text: string, width: number): string => truncateToWidth(text, width, "", true);

function spread({ left, right, width }: { left: string; right: string; width: number }): string {
  return left + " ".repeat(Math.max(1, width - visibleWidth(left) - visibleWidth(right))) + right;
}
