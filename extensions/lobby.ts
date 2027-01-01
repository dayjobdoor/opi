// The front door: what is on, and the three rooms with where each was left.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, parseKey, type TUI, type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Booth } from "./dj/booth.ts";
import { t } from "./i18n.ts";
import { center, fill, keyHelp, type Paint, pad } from "./ui.ts";

export const ROOMS = ["shogi", "tetris", "dj"] as const;
export type Room = (typeof ROOMS)[number];

export interface LobbyView {
  theme: Paint;
  width: number;
  rows: number;
  chosen: number;
  /** One line per room: the saved game, the best score, what plays. */
  notes: Record<Room, string>;
  /** Loudness of the music over the last moments, 0 to 1, the newest last. */
  loudness: readonly number[];
  music: string;
}

const LOGO = {
  O: ["######", "##  ##", "##  ##", "##  ##", "######"],
  P: ["######", "##  ##", "######", "##    ", "##    "],
  I: ["##", "##", "##", "##", "##"],
} as const;
const ART: Record<Room, readonly [string, string]> = {
  shogi: ["╭──╮ ╭──╮", "│王│ │玉│"],
  tetris: ["   ██    ", " ██████  "],
  dj: ["▂▅▇▅▂▃▆▃▁", "━━━●━━━━━"],
};
const TITLES = { shogi: { en: "SHOGI", ja: "将棋" }, tetris: { en: "TETRIS", ja: "テトリス" }, dj: { en: "DJ", ja: "DJ" } };
const CARD = 24;
const WAVE = 48;
const BARS = " ▁▂▃▄▅▆▇█";

const CARD_ROWS = 7;
const hasCards = (width: number, rows: number): boolean => width >= CARD * 3 + 4 && rows >= CARD_ROWS;

export function renderLobby({ theme, width, rows, chosen, notes, loudness, music }: LobbyView): { lines: string[]; card: (x: number, y: number) => number | undefined } {
  const logo = LOGO.O.map((_, y) =>
    [
      theme.fg("accent", LOGO.O[y]!.replaceAll("#", "█")),
      theme.fg("success", LOGO.P[y]!.replaceAll("#", "█")),
      theme.fg("warning", LOGO.I[y]!.replaceAll("#", "█")),
    ].join("  "),
  );
  const wave = Array.from({ length: Math.min(WAVE, width) }, (_, i, all = Math.min(WAVE, width)) => {
    const loud = loudness[loudness.length - all + i] ?? 0;
    return BARS[Math.round(Math.min(1, Math.max(0, loud)) * (BARS.length - 1))]!;
  }).join("");
  const header = [
    ...logo,
    "",
    theme.fg("muted", t({ en: "shogi, Tetris, and a DJ who follows the game", ja: "将棋とテトリスと、対局に合わせるDJ" })),
    theme.fg("accent", wave),
    music,
    "",
  ].map((line) => center(line, width));

  const cards = ROOMS.map((room, i) => {
    const on = i === chosen;
    const edge = (text: string) => theme.fg(on ? "accent" : "borderMuted", text);
    const inner = CARD - 4;
    const row = (text: string) => `${edge("│")} ${pad(center(truncateToWidth(text, inner, "…"), inner), inner)} ${edge("│")}`;
    const title = `${i + 1}  ${t(TITLES[room])}`;
    return [
      edge(`╭${"─".repeat(CARD - 2)}╮`),
      ...ART[room].map((line) => row(theme.fg(on ? "accent" : "muted", line))),
      row(""),
      row(on ? theme.bold(theme.fg("text", title)) : theme.fg("text", title)),
      row(theme.fg("muted", notes[room])),
      edge(`╰${"─".repeat(CARD - 2)}╯`),
    ];
  });
  const list = ROOMS.map((room, i) => {
    const on = i === chosen;
    return `${on ? theme.fg("accent", "›") : " "} ${theme.fg("accent", String(i + 1))} ${pad(theme.bold(theme.fg("text", t(TITLES[room]))), 10)} ${theme.fg("muted", notes[room])}`;
  });
  const block = Math.max(...list.map(visibleWidth));
  const body = hasCards(width, rows) ? cards[0]!.map((_, y) => center(cards.map((card) => card[y]).join("  "), width)) : list.map((line) => center(pad(line, block), width));
  const keys = keyHelp({
    theme,
    width,
    items: [
      ["←→", t({ en: "choose", ja: "選ぶ" })],
      ["enter", t({ en: "play", ja: "入る" })],
      ["q", t({ en: "leave", ja: "閉じる" })],
    ],
  }).map((line) => center(line, width));
  // A short terminal keeps the rooms: the header gives way, then the keys.
  const help = body.length + 1 + keys.length <= rows ? ["", ...keys] : [];
  const spare = Math.max(0, rows - body.length - help.length);
  const top = header.slice(Math.max(0, header.length - spare));
  const lines = [...top, ...body, ...help].map((line) => truncateToWidth(line, width));
  const margin = Math.floor((width - CARD * 3 - 4) / 2);
  return {
    lines,
    card: (x, y) => {
      const row = y - top.length;
      if (row < 0 || row >= body.length) return undefined;
      if (!hasCards(width, rows)) return row;
      const at = x - margin;
      return at >= 0 && at < CARD * 3 + 4 && at % (CARD + 2) < CARD ? Math.floor(at / (CARD + 2)) : undefined;
    },
  };
}

const TICK_MS = 100;

export class Lobby implements Component {
  #chosen: number;
  #loudness: number[] = [];
  #drawn: ReturnType<typeof renderLobby> | undefined;
  #top = 0;
  readonly #tui: TUI;
  readonly #theme: Theme;
  readonly #booth: Booth;
  readonly #notes: Record<Room, string>;
  readonly #close: (room: Room | undefined) => void;
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #unhook: () => void;

  constructor({ tui, theme, booth, notes, last, close }: { tui: TUI; theme: Theme; booth: Booth; notes: Record<Room, string>; last: Room | undefined; close: (room: Room | undefined) => void }) {
    this.#tui = tui;
    this.#theme = theme;
    this.#booth = booth;
    this.#notes = notes;
    this.#chosen = last ? ROOMS.indexOf(last) : 0;
    this.#close = close;
    this.#unhook = booth.onChange(() => tui.requestRender());
    this.#timer = setInterval(() => void this.#listen(), TICK_MS);
  }

  async #listen(): Promise<void> {
    const loud = await this.#booth.loudness();
    if (loud === 0 && this.#loudness.every((past) => past === 0)) return;
    this.#loudness = [...this.#loudness, loud].slice(-WAVE);
    this.#tui.requestRender();
  }

  render(width: number): string[] {
    const { rows } = this.#tui.terminal;
    const music = this.#booth.line({ theme: this.#theme, width: Math.min(width, 76) });
    this.#drawn = renderLobby({ theme: this.#theme, width, rows, chosen: this.#chosen, notes: this.#notes, loudness: this.#loudness, music });
    const { lines, top } = fill(this.#drawn.lines, rows);
    this.#top = top;
    return lines;
  }

  handleInput(data: string): void {
    const key = parseKey(data)?.replace(/^shift\+(?=.$)/, "").toLowerCase();
    if (!key) return;
    if (key === "q" || key === "escape") return this.#leave(undefined);
    if (this.#booth.key(key)) return;
    if (key === "enter" || key === "space") return this.#leave(ROOMS[this.#chosen]);
    const room = ROOMS[Number(key) - 1];
    if (room) return this.#leave(room);
    const by = { left: -1, up: -1, right: 1, down: 1, tab: 1 }[key];
    if (!by) return;
    this.#chosen = (this.#chosen + by + ROOMS.length) % ROOMS.length;
    this.#tui.requestRender();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "press" || event.button !== "left") return undefined;
    const card = this.#drawn?.card(event.x, event.y - this.#top);
    if (card !== undefined) this.#leave(ROOMS[card]);
    return { handled: true };
  }

  invalidate(): void {}

  #leave(room: Room | undefined): void {
    this.dispose();
    this.#close(room);
  }

  dispose(): void {
    clearInterval(this.#timer);
    this.#unhook();
  }
}
