// The shogi screens as pure functions of the session. The board is wood whatever the theme: sente's pieces are light tiles
// and gote's dark ones. A terminal cannot turn a character upside down, so the tile under it turns: as on a real board,
// its narrow end points away from its owner, and the sides differ without color too.
import { type Color, parseColor, styleText, type TerminalColorMode, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Lang } from "../i18n.ts";
import { center, keyHelp, type Paint, pad } from "../ui.ts";
import { canDeclare, kanji, notation, RANKS } from "./game.ts";
import {
  baseType,
  BISHOP,
  dropped,
  LETTERS,
  GOLD,
  GOTE,
  KING,
  KNIGHT,
  LANCE,
  type Move,
  moveFrom,
  moveTo,
  opponent,
  PAWN,
  pieceOf,
  PROMOTED,
  promotes,
  ROOK,
  SENTE,
  type Side,
  sideOf,
  SILVER,
  square,
  typeOf,
} from "./position.ts";
import { asked, bottom, computerToMove, dropKey, handOf, heldOf, type Input, MENU, resumable, type Session, shown, targets, yourTurn } from "./play.ts";
import { pliesToMate } from "./search.ts";
import type { Text } from "./text.ts";

export const MIN_WIDTH = 42;
export const MIN_ROWS = 19;
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export interface View {
  session: Session;
  theme: Paint;
  mode: TerminalColorMode;
  text: Text;
  lang: Lang;
  /** A hint is being looked for. */
  hinting: boolean;
  /** Advances with time; picks the spinner's frame. */
  frame: number;
  width: number;
  rows: number;
  /** The music's line, already drawn. */
  music: string;
}
export interface Screen {
  lines: string[];
  /** What a click at a place on the screen does. */
  spot: (x: number, y: number) => Input | undefined;
}

const hex = (value: string): Color => parseColor(value);
const WOOD = hex("#d8b06a");
const WOOD_DARK = hex("#cfa45b");
const LINE = hex("#8f6a35");
const LIGHT = hex("#fbeec8");
const DARK = hex("#5a3a1e");
// Every other tile where nothing lies between them, or a row of pieces would be one bar.
const LIGHT_ALT = hex("#ecd9a6");
const DARK_ALT = hex("#6d4928");
const INK = hex("#1d130a");
const CREAM = hex("#f7e3bb");
const RED = hex("#c4261b");
const RED_ON_DARK = hex("#ff9c80");
const LAST = hex("#e8c15a");
const HELD = hex("#7fb685");
const GOAL = hex("#3f7d4a");
const CAPTURE = hex("#d9764a");
const ALARM = hex("#e2543f");
const CURSOR = hex("#0f5fc2");

/** Large pieces with lines between them, large pieces alone, or small ones with lines, and a panel beside them; otherwise hands above and below a bare board. */
export const layout = (width: number, rows: number): "huge" | "large" | "grid" | "plain" =>
  width >= 94 && rows >= 43 ? "huge" : width >= 86 && rows >= 33 ? "large" : width >= 76 && rows >= 23 ? "grid" : "plain";

export function renderShogi(view: View): Screen {
  return view.session.screen === "menu" ? menu(view) : board(view);
}

export function renderTooSmall({ theme, text, width, rows }: Pick<View, "theme" | "text" | "width" | "rows">): string[] {
  return wrapTextWithAnsi(theme.fg("warning", text.tooSmall(`${MIN_WIDTH}×${MIN_ROWS}`, `${width}×${rows}`)), Math.max(1, width));
}

// ── Pieces and squares ─────────────────────────────────────────────────────────────────────────────────────────────

function glyph(type: number, side: Side, letters: boolean): string {
  return letters ? `${type > PROMOTED ? "+" : " "}${LETTERS[baseType(type)]}` : kanji(type, side);
}

/** Where a piece's narrow end points: away from its owner, who sits at the top or the bottom of the screen. */
type Facing = "up" | "down";
const facing = (session: Session, side: Side): Facing => (side === bottom(session) ? "up" : "down");

/** A piece as two columns of text and its colors. */
function face({ piece, bg, letters }: { piece: number; bg?: Color; letters: boolean }): { text: string; fg: Color; bg: Color } {
  const [type, side] = [typeOf(piece), sideOf(piece)];
  const back = bg ?? (side === SENTE ? LIGHT : DARK);
  const promoted = type > KING;
  // Over a highlight both sides need the dark ink; the way they face still tells them apart.
  const fg = bg ? (promoted ? RED : INK) : side === SENTE ? (promoted ? RED : INK) : promoted ? RED_ON_DARK : CREAM;
  return { text: glyph(type, side, letters), fg, bg: back };
}

/** One square: what its middle says in two columns, and the colors under it, by the state of the move being made. */
interface Cell {
  text: string;
  fg: Color;
  /** The piece's own color, or the square's when it is empty. */
  bg: Color;
  /** Undefined on an empty square. */
  facing: Facing | undefined;
  cursor: boolean;
}

function look({ view, sq, goals, shade }: { view: View; sq: number; goals: Set<number>; shade: Color }): Cell {
  const { session } = view;
  const { cursor, hint } = session;
  const held = heldOf(session);
  const state = shown(session);
  const piece = state.position.board[sq]!;
  const last = state.sheet.at(-1)?.move;
  const isLast = last !== undefined && (moveTo(last) === sq || moveFrom(last) === sq);
  const isHeld = held && "from" in held && held.from === sq;
  const isHint = hint !== undefined && (moveTo(hint) === sq || moveFrom(hint) === sq);
  const checked = state.check && sq === state.position.kings[state.position.side];
  const goal = goals.has(sq);
  const bg = goal && piece ? CAPTURE : isHeld || isHint ? HELD : checked ? ALARM : isLast ? LAST : undefined;
  const common = { cursor: sq === cursor && yourTurn(session), facing: piece ? facing(session, sideOf(piece)) : undefined };
  if (!piece) return { ...common, text: goal ? "● " : "  ", fg: GOAL, bg: bg ?? shade };
  return { ...common, ...face({ piece, bg, letters: session.letters }) };
}

const EDGES = { up: "▟▙", down: "▜▛" };

/** The square as one line of four columns, `under` showing where the piece narrows; the brackets of the cursor take the place of its edges. */
function small({ text, fg, bg, facing, cursor }: Cell, under: Color | undefined, mode: TerminalColorMode): string {
  const [left, right] = cursor ? "[]" : facing ? EDGES[facing] : "  ";
  const color = cursor ? { fg: bg === DARK || bg === DARK_ALT ? LAST : CURSOR, bg, bold: true } : { fg: bg, bg: facing ? under : bg };
  return styleText(left!, color, mode) + styleText(text, { fg, bg, bold: true }, mode) + styleText(right!, color, mode);
}

/** The square as three lines of six columns, the piece four wide at its foot and two at its head. */
function big({ text, fg, bg, facing, cursor }: Cell, shade: Color, mode: TerminalColorMode): [string, string, string] {
  const under = facing ? shade : bg;
  const wood = (mark: string) => styleText(mark, { fg: CURSOR, bg: under, bold: true }, mode);
  const cut = (mark: string) => styleText(mark, { fg: bg, bg: under }, mode);
  const [nw, ne, sw, se] = cursor ? ["┏", "┓", "┗", "┛"] : [" ", " ", " ", " "];
  const [above, below] = facing === "up" ? [" ▄▄ ", "▀▀▀▀"] : facing === "down" ? ["▄▄▄▄", " ▀▀ "] : ["    ", "    "];
  const [left, right] = facing ? EDGES[facing] : "  ";
  return [
    wood(nw!) + cut(above!) + wood(ne!),
    wood(" ") + cut(left!) + styleText(text, { fg, bg, bold: true }, mode) + cut(right!) + wood(" "),
    wood(sw!) + cut(below!) + wood(se!),
  ];
}

/** Files left to right and ranks top to bottom, as the player at the bottom sees them. */
function axes(session: Session): { files: number[]; ranks: number[] } {
  const up = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  return bottom(session) === SENTE ? { files: up.toReversed(), ranks: up } : { files: up, ranks: up.toReversed() };
}

/** As the score sheet beside it names them: 一 to 九, or a to i. */
const rankName = (rank: number, { lang }: View): string => (lang === "en" ? String.fromCharCode(96 + rank) : RANKS[rank]!);

// ── The game ───────────────────────────────────────────────────────────────────────────────────────────────────────

function board(view: View): Screen {
  return layout(view.width, view.rows) === "plain" ? plain(view) : full(view);
}

/** The keys that do something now and the music, on as many lines as all the keys would take: the board must not jump when they change. */
function help({ session, theme, text, width, music }: View): string[] {
  const { state } = session;
  const keys = (drops: string): [string, string][] => [
    ["←↑↓→", text.help.move],
    ["enter", text.help.pick],
    ["tab", text.help.next],
    ...(drops ? ([[drops, text.help.drop]] as [string, string][]) : []),
    ["u", text.help.back],
    ["t", text.help.hint],
    ["f", text.help.turn],
    ["k", text.help.glyphs],
    ["x", text.help.resign],
    ["q", text.help.quit],
  ];
  const own = keys(handOf(state, state.position.side).map(({ type }) => dropKey(type)).join(""));
  const now: [string, string][] = state.result
    ? [["←→", text.help.step], ["↑↓", text.help.ends], ["enter", text.again], ["f", text.help.turn], ["k", text.help.glyphs], ["q", text.quit]]
    : asked(session)
      ? [["esc", text.help.letGo]]
      : heldOf(session)
        ? [["←↑↓→", text.help.move], ["enter", text.help.put], ["tab", text.help.next], ["esc", text.help.letGo]]
        : computerToMove(session)
          ? own.filter(([key]) => "ufkq".includes(key))
          : own;
  const lines = keyHelp({ theme, width, items: now });
  const most = keyHelp({ theme, width, items: keys("plnsgbr") }).length;
  return [...lines, ...(music ? [music] : []), ...Array<string>(Math.max(0, most - lines.length)).fill("")].map((line) => center(line, width));
}

function sideName({ session, text }: View, side: Side): string {
  const { level, you } = session.playing;
  if (level === 0) return side === SENTE ? text.black : text.white;
  return side === you ? text.you : text.computer(level);
}

function nameLine(view: View, side: Side): string {
  const { session, theme } = view;
  const state = shown(session);
  const turn = !state.result && state.position.side === side;
  const mark = side === SENTE ? "▲" : "△";
  return `${turn ? theme.fg("accent", "●") : " "} ${theme.bold(theme.fg(turn ? "accent" : "text", `${mark} ${sideName(view, side)}`))}`;
}

/** The pieces in hand as tiles with their counts, broken into rows of `perRow`; and the one at a column and row of them, if it is the player's to drop now. */
function hand(view: View, side: Side, perRow: number): { rows: string[]; at: (x: number, y: number) => Input | undefined } {
  const { session, theme, mode } = view;
  const mine = yourTurn(session) && session.state.position.side === side;
  const items = handOf(shown(session), side);
  if (items.length === 0) return { rows: [theme.fg("dim", "  ─")], at: () => undefined };
  const held = heldOf(session);
  const drawn = items.map(({ type, count }) => {
    const chosen = mine && held && "drop" in held && held.drop === type;
    const tile = small({ ...face({ piece: pieceOf(type, side), bg: chosen ? HELD : undefined, letters: session.letters }), facing: facing(session, side), cursor: false }, undefined, mode);
    const label = pad(count > 1 ? String(count) : "", 2);
    return tile + theme.fg("text", label) + (mine ? theme.fg("accent", dropKey(type)) : " ");
  });
  const rows: string[] = [];
  for (let i = 0; i < drawn.length; i += perRow) rows.push(drawn.slice(i, i + perRow).join(" "));
  return {
    rows,
    at: (x, y) => {
      const column = Math.floor(x / HAND_CELL);
      const item = mine && column >= 0 && column < perRow ? items[y * perRow + column] : undefined;
      return item && { hand: item.type };
    },
  };
}
/** Columns a piece in hand takes with the space after it. */
const HAND_CELL = 8;

/** A question and its two answers, each of which can be clicked. */
function question(view: View): { text: string; key?: string }[] | undefined {
  const { session, theme, text, mode } = view;
  const { state, doing } = session;
  const ask = ({ words, yes, no }: { words: string; yes: string; no: string }) => [
    { text: `${theme.bold(theme.fg("warning", words))}  ` },
    { text: `${theme.fg("accent", "y")} ${yes}`, key: "y" },
    { text: "   " },
    { text: `${theme.fg("accent", "n")} ${no}`, key: "n" },
  ];
  if (doing.kind === "resigning") return ask({ words: text.resign, yes: theme.fg("text", text.yes), no: theme.fg("text", text.no) });
  if (doing.kind !== "promoting") return undefined;
  const piece = state.position.board[moveFrom(doing.promote)]!;
  const side = sideOf(piece);
  const tile = (type: number, label: string) =>
    `${small({ ...face({ piece: pieceOf(type, side), letters: session.letters }), facing: facing(session, side), cursor: false }, undefined, mode)} ${theme.fg("text", label)}`;
  return ask({ words: text.promote, yes: tile(typeOf(piece) + PROMOTED, text.promotes[0]!), no: tile(typeOf(piece), text.promotes[1]!) });
}

/** What is happening, or what is being asked, in the middle of the screen; and the key a click on it stands for. */
function statusLine(view: View): { line: string; key: (x: number) => string | undefined } {
  const parts = question(view) ?? [{ text: status(view) }];
  const line = center(parts.map(({ text }) => text).join(""), view.width);
  return {
    line,
    key: (x) => {
      let from = visibleWidth(line) - parts.reduce((sum, { text }) => sum + visibleWidth(text), 0);
      for (const { text, key } of parts) {
        const to = from + visibleWidth(text);
        if (x >= from && x < to) return key;
        from = to;
      }
      return undefined;
    },
  };
}

function status(view: View): string {
  const { session, theme, text, frame } = view;
  const { state } = session;
  const spin = theme.fg("accent", SPINNER[frame % SPINNER.length]!);
  if (state.result) {
    const { winner, by } = state.result;
    const { level, you } = session.playing;
    const [word, color] =
      winner === null
        ? ([text.drawn, "warning"] as const)
        : level === 0
          ? ([text.sideWon(sideName(view, winner)), "success"] as const)
          : winner === you
            ? ([text.won, "success"] as const)
            : ([text.lost, "error"] as const);
    const total = String(state.sheet.length);
    return `${theme.bold(theme.fg(color, word))} ${theme.fg("muted", `· ${text.results[by]} · ${text.length(session.review ? `${session.review.sheet.length}/${total}` : total)}`)}`;
  }
  const alarm = state.check ? `${theme.bold(theme.fg("error", text.check))}  ` : "";
  if (computerToMove(session)) return `${alarm}${spin} ${theme.fg("muted", text.thinking)}`;
  if (view.hinting) return `${alarm}${spin} ${theme.fg("muted", text.hinting)}`;
  if (session.hint !== undefined) return `${alarm}${theme.fg("success", text.hint)} ${theme.bold(theme.fg("text", describe(view, session.hint)))}`;
  const who = session.playing.level === 0 ? text.toMove(sideName(view, state.position.side)) : text.yourMove;
  const declare = canDeclare(state) ? `  ${theme.fg("accent", "w")} ${theme.fg("success", text.declare)}` : "";
  return `${alarm}${theme.fg("text", who)}${declare}`;
}

/** A move not yet played, as the score sheet would have it. */
function describe({ session, lang }: View, move: Move): string {
  const { position, legal, sheet } = session.state;
  const from = moveFrom(move);
  const declined = !promotes(move) && legal.some((other) => promotes(other) && moveFrom(other) === from && moveTo(other) === moveTo(move));
  const type = from ? typeOf(position.board[from]!) : dropped(move);
  return notation({ played: { move, type, side: position.side, taken: position.board[moveTo(move)] !== 0, declined }, previous: sheet.at(-1), lang });
}

function sheetLines(view: View, count: number): string[] {
  const { session, theme, text, lang } = view;
  const { sheet } = session.state;
  if (sheet.length === 0) return [theme.fg("dim", text.noMoves)];
  const digits = String(sheet.length).length;
  // The move on the board stays in sight, with those after it when an earlier one is looked at.
  const now = shown(session).sheet.length;
  const first = Math.max(0, Math.min(now - Math.ceil(count / 2), sheet.length - count));
  return sheet.slice(first, first + count).map((played, i) => {
    const n = first + i;
    const line = `${theme.fg("dim", String(n + 1).padStart(digits))} ${notation({ played, previous: sheet[n - 1], lang })}`;
    return n === now - 1 ? theme.bold(theme.fg("text", line)) : theme.fg("muted", line);
  });
}

/** Who stands better by the computer's last look: a bar from gote's side to sente's. */
function balance({ session, theme, text }: View, width: number): string[] {
  const { judged, review } = session;
  // It was judged where the game stands, not where one is looking.
  if (judged === undefined || review) return [];
  const mate = pliesToMate(judged);
  // A mate is counted from the computer's last move, so it is a move out once the game goes on from there.
  if (mate !== undefined && (session.state.result || computerToMove(session))) return [];
  // 600 is about a bishop's worth of a clear lead; the curve keeps a rout on the bar.
  const share = 1 / (1 + Math.exp(-judged / 600));
  const cells = Math.round(share * width);
  const label = mate !== undefined ? `${judged > 0 ? "▲" : "△"} ${text.mate(mate)}` : `${judged >= 0 ? "▲" : "△"} +${Math.abs(judged)}`;
  return [`${theme.fg("muted", text.balance)} ${theme.fg("text", label)}`, theme.fg("accent", "█".repeat(cells)) + theme.fg("dim", "░".repeat(width - cells))];
}

const PANEL = 24;

/** A drawn board: its lines, how wide its squares lie, and which of the 81 is at a column and line of it. */
interface Drawn {
  rows: string[];
  width: number;
  at: (x: number, y: number) => { column: number; row: number } | undefined;
}

/** Squares with lines between them and the four star points, as a real board has. */
function lined(view: View, large: boolean): Drawn {
  const { session, theme, mode } = view;
  const { files, ranks } = axes(session);
  const goals = targets(session);
  const [across, down] = large ? [6, 3] : [4, 1];
  const line = (text: string) => styleText(text, { fg: LINE, bg: WOOD }, mode);
  const rule = (left: string, middle: string, right: string, star = middle) =>
    line(left + files.map((_, x) => "─".repeat(across) + (x === 8 ? right : x === 2 || x === 5 ? star : middle)).join(""));
  const rows = [theme.fg("muted", ` ${files.map((file) => pad(`  ${file}`, across + 1)).join("")}`)];
  for (const [y, rank] of ranks.entries()) {
    rows.push(y === 0 ? rule("┌", "┬", "┐") : rule("├", "┼", "┤", y === 3 || y === 6 ? "╋" : "┼"));
    const cells = files.map((file) => {
      const cell = look({ view, sq: square(file, rank), goals, shade: WOOD });
      return large ? big(cell, WOOD, mode) : [small(cell, WOOD, mode)];
    });
    for (let i = 0; i < down; i++) {
      const name = i === (down - 1) / 2 ? theme.fg("muted", ` ${rankName(rank, view)}`) : "";
      rows.push(line("│") + cells.map((cell) => cell[i]).join(line("│")) + line("│") + name);
    }
  }
  rows.push(rule("└", "┴", "┘"));
  return {
    rows,
    width: 9 * (across + 1) + 1,
    at: (x, y) => {
      const [column, row] = [Math.floor((x - 1) / (across + 1)), Math.floor((y - 2) / (down + 1))];
      const onLine = (x - 1) % (across + 1) === across || (y - 2) % (down + 1) === down;
      return column >= 0 && column < 9 && row >= 0 && row < 9 && !onLine ? { column, row } : undefined;
    },
  };
}

/** Large pieces on squares told apart by the wood's shade. */
function shaded(view: View): Drawn {
  const { session, theme, mode } = view;
  const { files, ranks } = axes(session);
  const goals = targets(session);
  const rows = [theme.fg("muted", files.map((file) => `  ${file}   `).join(""))];
  for (const rank of ranks) {
    const cells = files.map((file) => {
      const shade = (file + rank) % 2 ? WOOD : WOOD_DARK;
      return big(look({ view, sq: square(file, rank), goals, shade }), shade, mode);
    });
    for (const i of [0, 1, 2] as const) rows.push(cells.map((cell) => cell[i]).join("") + (i === 1 ? theme.fg("muted", ` ${rankName(rank, view)}`) : ""));
  }
  return { rows, width: 54, at: (x, y) => (x >= 0 && x < 54 && y >= 1 && y < 28 ? { column: Math.floor(x / 6), row: Math.floor((y - 1) / 3) } : undefined) };
}

/** The board, and beside it the players, their hands and the score sheet. */
function full(view: View): Screen {
  const { session, theme, width } = view;
  const { files, ranks } = axes(session);
  const kind = layout(width, view.rows);
  const drawn = kind === "large" ? shaded(view) : lined(view, kind === "huge");
  const { rows } = drawn;

  const [far, near] = [opponent(bottom(session)), bottom(session)];
  const top = hand(view, far, 3);
  const own = hand(view, near, 3);
  const meter = balance(view, PANEL);
  const head = [nameLine(view, far), ...top.rows, ""];
  const foot = ["", ...meter, ...(meter.length ? [""] : []), nameLine(view, near), ...own.rows];
  const room = rows.length - head.length - foot.length - 1;
  const side = [...head, theme.bold(theme.fg("muted", view.text.moves)), ...sheetLines(view, Math.max(1, room))];
  while (side.length < rows.length - foot.length) side.push("");
  side.push(...foot);

  const boardWidth = drawn.width + 3;
  const total = boardWidth + 2 + PANEL;
  const margin = Math.floor((width - total) / 2);
  const body = rows.map((row, i) => `${" ".repeat(margin)}${pad(row, boardWidth)}  ${truncateToWidth(side[i] ?? "", PANEL, "…")}`);
  const asked = statusLine(view);
  const under = [asked.line, ...help(view)];
  // Room to breathe when there is any; when the terminal is short the last lines give way.
  const air = body.length + under.length < view.rows ? [""] : [];
  const lines = [...body, ...air, ...under].slice(0, view.rows);
  const ownAt = side.length - own.rows.length;
  return {
    lines,
    spot: (x, y) => {
      const at = drawn.at(x - margin, y);
      if (at) return { square: square(files[at.column]!, ranks[at.row]!) };
      if (y === body.length + air.length) {
        const key = asked.key(x);
        return key === undefined ? undefined : { key };
      }
      const across = x - margin - boardWidth - 2;
      return top.at(across, y - 1) ?? own.at(across, y - ownAt);
    },
  };
}

/** For small terminals: squares told apart by their shade, a hand above and one below. */
function plain(view: View): Screen {
  const { session, theme, width } = view;
  const { files, ranks } = axes(session);
  const goals = targets(session);
  const margin = Math.floor((width - 39) / 2);
  const indent = " ".repeat(margin);
  const [far, near] = [opponent(bottom(session)), bottom(session)];
  const top = hand(view, far, 5);
  const own = hand(view, near, 5);
  const last = session.state.sheet.length ? sheetLines(view, 1)[0]! : "";
  const asked = statusLine(view);
  const cell = (sq: number, odd: boolean): string => {
    const shade = odd ? WOOD : WOOD_DARK;
    const drawn = look({ view, sq, goals, shade });
    return small(odd ? drawn : { ...drawn, bg: drawn.bg === LIGHT ? LIGHT_ALT : drawn.bg === DARK ? DARK_ALT : drawn.bg }, shade, view.mode);
  };
  const above = [`${indent}${pad(nameLine(view, far), 22)}${last}`, ...top.rows.map((row) => indent + row)];
  const lines = [
    ...above,
    theme.fg("muted", `${indent}${files.map((file) => ` ${file}  `).join("")}`),
    ...ranks.map(
      (rank) =>
        indent +
        files.map((file) => cell(square(file, rank), (file + rank) % 2 === 1)).join("") +
        theme.fg("muted", ` ${rankName(rank, view)}`),
    ),
    ...own.rows.map((row) => indent + row),
    indent + nameLine(view, near),
    asked.line,
    ...help(view),
  ]
    .slice(0, view.rows)
    .map((row) => truncateToWidth(row, width));
  const first = above.length + 1;
  return {
    lines,
    spot: (x, y) => {
      const [bx, by] = [x - margin, y - first];
      if (bx >= 0 && bx < 36 && by >= 0 && by < 9) return { square: square(files[Math.floor(bx / 4)]!, ranks[by]!) };
      // Under the board come the hand, the name and then the status.
      if (by === 9 + own.rows.length + 1) {
        const key = asked.key(x);
        return key === undefined ? undefined : { key };
      }
      return top.at(bx, y - 1) ?? own.at(bx, by - 9);
    },
  };
}

// ── The menu ───────────────────────────────────────────────────────────────────────────────────────────────────────

function menu(view: View): Screen {
  const { session, theme, text, mode, width } = view;
  const { setup, row, tally } = session;
  const values = { level: text.levels[setup.level]!, handicap: text.handicaps[setup.handicap], you: text.sides[setup.you]! };
  const label = Math.max(...Object.values(text.rows).map(visibleWidth)) + 2;
  const options = MENU.map((name, i) => {
    const chosen = i === row;
    // Alone at one keyboard both sides are yours.
    const value = name === "you" && setup.level === 0 ? "▲ △" : values[name];
    const choice = chosen ? theme.bold(theme.fg("accent", `◀ ${value} ▶`)) : theme.fg("text", `  ${value}`);
    return `${chosen ? theme.fg("accent", "›") : " "} ${theme.fg(chosen ? "text" : "muted", pad(text.rows[name], label))}${choice}`;
  });
  const block = Math.max(34, ...options.map(visibleWidth));
  // Some of each side's pieces, as the box is opened: on a strip of the board when there is room.
  const show = (types: number[], side: Side): string[] => {
    const cells = types.map((type): Cell => ({ ...face({ piece: pieceOf(type, side), letters: session.letters }), facing: side === SENTE ? "up" : "down", cursor: false }));
    if (view.rows < 24) return [cells.map((cell) => small(cell, undefined, mode)).join(" ")];
    const tiles = cells.map((cell) => big(cell, WOOD, mode));
    return [0, 1, 2].map((i) => tiles.map((tile) => tile[i]).join(""));
  };
  const keys = keyHelp({
    theme,
    width,
    items: [
      ["↑↓", text.choose],
      ["←→", text.change],
      ...(resumable(session) ? ([["n", text.newGame]] as const) : []),
      ["q", text.quit],
    ],
  });
  const played = tally.wins + tally.losses + tally.draws > 0;
  const above = [
    ...show([LANCE, KNIGHT, SILVER, KING, GOLD, BISHOP, ROOK], GOTE),
    "",
    theme.bold(theme.fg("accent", text.title)),
    "",
    ...show([ROOK + PROMOTED, BISHOP + PROMOTED, GOLD, KING, SILVER, PAWN + PROMOTED, PAWN], SENTE),
    "",
  ];
  const going = resumable(session);
  const lines = [
    ...above,
    ...options.map((option) => pad(option, block)),
    setup.handicap === "even" ? "" : theme.fg("muted", text.handicapNote),
    `${theme.fg("accent", "enter")} ${theme.bold(theme.fg("text", going ? text.resume : text.start))}${going ? `  ${theme.fg("muted", text.saved(session.game.moves.length))}` : ""}`,
    played ? theme.fg("muted", text.tally(tally)) : "",
    "",
    ...keys,
    ...(view.music ? [view.music] : []),
  ];
  return {
    lines: lines.slice(0, view.rows).map((line) => truncateToWidth(center(line, width), width)),
    spot: (x, y) => {
      const at = y - above.length;
      const left = Math.floor((width - block) / 2);
      if (x < left || x >= left + block) return undefined;
      if (at >= 0 && at < MENU.length) return { row: at };
      return at === MENU.length + 1 ? { key: "enter" } : undefined;
    },
  };
}
