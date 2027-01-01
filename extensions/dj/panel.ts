import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, parseKey, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { t } from "../i18n.ts";
import { keyHelp, type Paint } from "../ui.ts";
import type { BoothKey } from "./booth.ts";
import { MAX_VOLUME, type NowPlaying, type QueueEntry } from "./mpv.ts";
import { describeEntry } from "./sources.ts";

export const SEEK_SECONDS = 10;
export type PanelAction = BoothKey | "back" | "forward";
export type Notice = { kind: "info" | "error"; text: string };

export interface PanelView {
  now: NowPlaying;
  volume: number;
  queue: readonly QueueEntry[];
  notice?: Notice;
  /** Advances with time; picks the loading spinner's frame. */
  frame: number;
}

/** What the panel asks for in words before it opens again: a song to play, or a station. */
export type PanelPrompt = "song" | "radio";

const KEYS: Record<string, PanelAction | PanelPrompt | "close"> = {
  space: "toggle",
  n: "next",
  p: "previous",
  "+": "louder",
  "=": "louder",
  "-": "quieter",
  _: "quieter",
  left: "back",
  right: "forward",
  s: "song",
  r: "radio",
  q: "close",
  escape: "close",
};

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const MAX_WIDTH = 120;
/** At this width and above the queue gets its own column. */
const WIDE = 100;
const VOLUME_CELLS = 13;
const NOTICE_MS = 4_000;
const TICK_MS = 250;

/** 83 → "1:23", 3723 → "1:02:03". */
export function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Elapsed, remaining (negative, as players show it) and the share played; live streams have no remaining or share. */
export function progress({ position = 0, duration }: { position?: number; duration?: number }) {
  if (duration === undefined) return { elapsed: formatTime(position), remaining: undefined, ratio: undefined };
  const clamped = Math.min(Math.max(position, 0), duration);
  return { elapsed: formatTime(clamped), remaining: `-${formatTime(duration - clamped)}`, ratio: clamped / duration };
}

/** The panel's lines for one terminal width; every line fits in `width`. */
export function renderPanel({ view, width, theme }: { view: PanelView; width: number; theme: Paint }): string[] {
  const outer = Math.min(width, MAX_WIDTH);
  // Too narrow for a frame: the essentials, unboxed.
  if (outer < 40) {
    return [header(view, theme), ...nowRows(view, outer, theme).filter(Boolean), ...keyRows(view, theme, outer)].map((line) =>
      truncateToWidth(line, Math.max(0, width), "…"),
    );
  }
  const inner = outer - 4;
  const border = (text: string) => theme.fg("border", text);
  const row = (content: string) => `${border("│")} ${truncateToWidth(content, inner, "…", true)} ${border("│")}`;
  const rule = (left: string, right: string) => border(`${left}${"─".repeat(outer - 2)}${right}`);

  const title = ` ${theme.fg("accent", "♪")} ${theme.bold(theme.fg("accent", "dj"))} `;
  const badge = ` ${header(view, theme)} `;
  const fill = Math.max(0, outer - 3 - visibleWidth(title) - visibleWidth(badge));
  const top = border("╭─") + title + border("─".repeat(fill)) + badge + border("╮");

  let body: string[];
  let frame = [top, rule("├", "┤")];
  if (outer >= WIDE) {
    const left = Math.floor((inner - 3) * 0.6);
    const right = inner - 3 - left;
    const leftRows = ["", ...nowRows(view, left, theme), ...noticeRows(view, theme), ""];
    const rightRows = ["", ...queueRows({ view, width: right, height: leftRows.length - 1, theme })];
    // The column line joins the frame above and below it.
    const column = left + 3;
    const before = visibleWidth(title) + 2;
    const rail = "─".repeat(outer - 4 - left - 1);
    frame = [
      border("╭─") + title + border(`${"─".repeat(column - before)}┬${"─".repeat(fill - (column - before) - 1)}`) + badge + border("╮"),
      border(`├${"─".repeat(left + 2)}┴${rail}┤`),
    ];
    const height = Math.max(leftRows.length, rightRows.length);
    body = Array.from({ length: height }, (_, i) =>
      row(`${truncateToWidth(leftRows[i] ?? "", left, "…", true)} ${border("│")} ${truncateToWidth(rightRows[i] ?? "", right, "…", true)}`),
    );
  } else {
    const queue = queueRows({ view, width: inner, height: 6, theme });
    body = ["", ...nowRows(view, inner, theme), ...(queue.length ? ["", ...queue] : []), ...noticeRows(view, theme), ""].map(row);
  }
  return [frame[0]!, ...body, frame[1]!, ...keyRows(view, theme, inner).map(row), rule("╰", "╯")];
}

function header(view: PanelView, theme: Paint): string {
  switch (view.now.status) {
    case "idle":
      return theme.fg("dim", `■ ${t({ en: "stopped", ja: "停止中" })}`);
    case "loading":
      return theme.fg("accent", `${SPINNER[view.frame % SPINNER.length]} ${t({ en: "loading", ja: "読み込み中" })}`);
    case "paused":
      return theme.fg("warning", `❚❚ ${t({ en: "paused", ja: "一時停止" })}`);
    case "playing":
      return theme.fg("success", `▶ ${t({ en: "playing", ja: "再生中" })}`);
  }
}

/** Title, artist and station, the progress line and the volume meter. */
function nowRows(view: PanelView, width: number, theme: Paint): string[] {
  const { now } = view;
  if (now.status === "idle") {
    return [
      theme.fg("muted", t({ en: "Nothing is playing.", ja: "何も再生していません。" })),
      theme.fg("dim", t({ en: "space plays the default track, s a song, r a radio station", ja: "space で既定の曲、s で曲、r でラジオ" })),
    ];
  }
  if (now.status === "loading") {
    return [
      theme.bold(theme.fg("text", now.entry ?? "…")),
      theme.fg("dim", t({ en: "Opening… (a YouTube search can take a few seconds)", ja: "開いています…（YouTube 検索は数秒かかります）" })),
      "",
      volumeRow(view.volume, theme),
    ];
  }
  const by = [now.artist, now.station].filter(Boolean).join(" · ");
  return [theme.bold(theme.fg("text", now.title)), ...(by ? [theme.fg("muted", by)] : []), "", progressRow(now, width, theme), volumeRow(view.volume, theme)];
}

function progressRow(now: { position?: number; duration?: number }, width: number, theme: Paint): string {
  const { elapsed, remaining, ratio } = progress(now);
  if (remaining === undefined || ratio === undefined) return `${theme.fg("error", "●")} ${theme.bold("LIVE")}  ${theme.fg("muted", elapsed)}`;
  const bar = width - elapsed.length - remaining.length - 2;
  if (bar < 8) return theme.fg("muted", `${elapsed} / ${formatTime(now.duration ?? 0)}`);
  const done = Math.round(ratio * (bar - 1));
  return [
    theme.fg("muted", elapsed),
    theme.fg("accent", "━".repeat(done)) + theme.fg("accent", "●") + theme.fg("dim", "─".repeat(bar - 1 - done)),
    theme.fg("muted", remaining),
  ].join(" ");
}

function volumeRow(volume: number, theme: Paint): string {
  const lit = Math.round((Math.min(volume, MAX_VOLUME) / MAX_VOLUME) * VOLUME_CELLS);
  const loud = volume > 100;
  const meter = theme.fg(loud ? "warning" : "accent", "▮".repeat(lit)) + theme.fg("dim", "▯".repeat(VOLUME_CELLS - lit));
  return `${theme.fg("muted", "vol")} ${meter} ${theme.fg(loud ? "warning" : "text", String(volume))}`;
}

function noticeRows(view: PanelView, theme: Paint): string[] {
  if (!view.notice) return [];
  return ["", theme.fg(view.notice.kind === "error" ? "error" : "muted", `${view.notice.kind === "error" ? "✗" : "·"} ${view.notice.text}`)];
}

/** "Queue n/m" and a window of entries around the current one, at most `height` rows. */
function queueRows({ view, width, height, theme }: { view: PanelView; width: number; height: number; theme: Paint }): string[] {
  const { queue, now } = view;
  if (!queue.length) return [];
  // -1 when idle after the last track: nothing is marked and the heading gives no position.
  const current = queue.findIndex((entry) => entry.current);
  const title = theme.bold(theme.fg("accent", t({ en: "Queue", ja: "キュー" })));
  const heading = current === -1 ? title : `${title} ${theme.fg("dim", `${current + 1}/${queue.length}`)}`;
  const room = Math.max(1, height - 1);
  const start = Math.min(Math.max(0, current - 1), Math.max(0, queue.length - room));
  const digits = String(queue.length).length;
  const rows = queue.slice(start, start + room).map((entry, offset) => {
    const i = start + offset;
    const number = String(i + 1).padStart(digits);
    if (i !== current) return theme.fg("muted", `  ${number}  ${entry.title ?? describeEntry(entry.filename)}`);
    const label = now.status === "playing" || now.status === "paused" ? now.title : (entry.title ?? describeEntry(entry.filename));
    return theme.fg(now.status === "paused" ? "warning" : "accent", `▶ ${number}  `) + theme.bold(theme.fg("text", label));
  });
  const hidden = queue.length - start - rows.length;
  if (hidden > 0 && rows.length > 1) rows[rows.length - 1] = theme.fg("dim", `  ${t({ en: `+${hidden + 1} more`, ja: `ほか ${hidden + 1} 曲` })}`);
  return [heading, ...rows].map((line) => truncateToWidth(line, width, "…"));
}

/** On one line from 80 columns up. */
function keyRows({ now }: PanelView, theme: Paint, width: number): string[] {
  const items: [string, string][] = [
    ["space", now.status === "idle" ? t({ en: "play", ja: "再生" }) : now.status === "paused" ? t({ en: "resume", ja: "再開" }) : t({ en: "pause", ja: "一時停止" })],
    ["n/p", t({ en: "skip", ja: "前後" })],
    ["←/→", t({ en: "seek", ja: "移動" })],
    ["+/-", t({ en: "vol", ja: "音量" })],
    ["s", t({ en: "song", ja: "曲" })],
    ["r", t({ en: "radio", ja: "ラジオ" })],
    ["q", t({ en: "close", ja: "閉じる" })],
  ];
  return keyHelp({ items, width, theme });
}

/** The /dj screen: reads the player on every frame and turns keys into player actions. */
export class DjPanel implements Component {
  #cache: { width: number; lines: string[] } | undefined;
  #notice: (Notice & { at: number }) | undefined;
  #frame = 0;
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #tui: TUI;
  readonly #theme: Theme;
  readonly #read: () => Omit<PanelView, "notice" | "frame">;
  readonly #act: (action: PanelAction) => Promise<string | undefined>;
  readonly #close: (next: PanelPrompt | undefined) => void;

  constructor(options: {
    tui: TUI;
    theme: Theme;
    read: () => Omit<PanelView, "notice" | "frame">;
    act: (action: PanelAction) => Promise<string | undefined>;
    close: (next: PanelPrompt | undefined) => void;
  }) {
    this.#tui = options.tui;
    this.#theme = options.theme;
    this.#read = options.read;
    this.#act = options.act;
    this.#close = options.close;
    // Progress and the spinner move without events: mpv's time-pos is observed, not announced.
    this.#timer = setInterval(() => {
      this.#frame++;
      this.refresh();
    }, TICK_MS);
  }

  notify(notice: Notice): void {
    this.#notice = { ...notice, at: Date.now() };
    this.refresh();
  }

  refresh(): void {
    this.invalidate();
    this.#tui.requestRender();
  }

  render(width: number): string[] {
    if (this.#cache?.width === width) return this.#cache.lines;
    const player = this.#read();
    // Why nothing plays stays for as long as nothing does.
    const lasting = this.#notice?.kind === "error" && player.now.status === "idle";
    if (this.#notice && !lasting && Date.now() - this.#notice.at > NOTICE_MS) this.#notice = undefined;
    const view = { ...player, notice: this.#notice, frame: this.#frame };
    const lines = renderPanel({ view, width, theme: this.#theme });
    this.#cache = { width, lines };
    return lines;
  }

  handleInput(data: string): void {
    const key = KEYS[parseKey(data) ?? ""];
    if (!key) return;
    if (key === "close" || key === "song" || key === "radio") {
      this.dispose();
      this.#close(key === "close" ? undefined : key);
      return;
    }
    this.#act(key).then(
      (message) => message && this.notify({ kind: "info", text: message }),
      (error: Error) => this.notify({ kind: "error", text: error.message }),
    );
  }

  invalidate(): void {
    this.#cache = undefined;
  }

  dispose(): void {
    clearInterval(this.#timer);
  }
}
