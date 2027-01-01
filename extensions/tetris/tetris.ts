import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { compile, bool, int, lit, nullable, obj, type Static } from "@earendil-works/pi-schema";
import { type Component, isKeyRelease, isKeyRepeat, parseKey, type TUI } from "@earendil-works/pi-tui";
import { GameSchema, GameV1Schema, level, StartLevel } from "./engine.ts";
import { type Palette, piecePalette } from "./palette.ts";
import { input, needsClock, newSession, resumable, type Session, step } from "./play.ts";
import { MIN_WIDTH, ROWS, renderTetris, renderTooSmall } from "./render.ts";
import type { Booth } from "../dj/booth.ts";
import type { Sound } from "../dj/sounds.ts";
import { currentLang } from "../i18n.ts";
import { center, FULLSCREEN, fill } from "../ui.ts";
import { TEXT, type Text } from "./text.ts";

// The name of the package /tetris once was: under another one, games already saved in a session would not be found.
const ENTRY = "@dayjobdoor/pi-tetris";
const FRAME_MS = 16;
/** A stalled event loop should not drop the piece through the stack in one frame. */
const MAX_FRAME_MS = 100;

// Every later version keeps `best` at the top level, so a best score survives a format change that drops the game.
const Later = compile(obj({ version: int({ minimum: 3 }), best: int({ minimum: 0 }) }, { open: true }));
const SaveV1 = compile(obj({ version: lit(1), best: int({ minimum: 0 }), game: nullable(GameV1Schema), ghost: bool() }));
const SaveSchema = obj({ version: lit(2), best: int({ minimum: 0 }), game: nullable(GameSchema), ghost: bool(), startLevel: StartLevel });
export type Save = Static<typeof SaveSchema>;
const Save = compile(SaveSchema);

export function createTetris(pi: ExtensionAPI, booth: Booth) {
  const text = TEXT[currentLang()];
  let view: TetrisView | undefined;

  pi.on("session_shutdown", async () => view?.quit());

  async function open(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") return ctx.ui.notify(text.needsTui, "error");
    const saved = load(ctx.sessionManager);
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      view = new TetrisView({
        tui,
        theme,
        text,
        saved,
        booth,
        save: (data) => pi.appendEntry(ENTRY, data),
        close: () => {
          view = undefined;
          done();
        },
      });
      return view;
    }, FULLSCREEN);
  }
  return { open, load, register: () => pi.registerCommand("tetris", { description: text.command, handler: (_args, ctx) => open(ctx) }) };
}

/** An entry of this version or an earlier one, in this version's shape. */
function readSave(data: unknown): Save | undefined {
  const now = Save.validate(data);
  if (now.ok) return now.value;
  const v1 = SaveV1.validate(data);
  if (!v1.ok) return undefined;
  const { best, game, ghost } = v1.value;
  return { version: 2, best, game: game && { ...game, start: 1 }, ghost, startLevel: 1 };
}

/** Best score over every saved entry; the game and settings from the latest one on this branch. */
function load(sessions: ExtensionContext["sessionManager"]): Save {
  let best = 0;
  for (const entry of sessions.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
    const later = Later.validate(entry.data);
    best = Math.max(best, later.ok ? later.value.best : (readSave(entry.data)?.best ?? 0));
  }
  for (const entry of sessions.getBranch().toReversed()) {
    if (entry.type !== "custom" || entry.customType !== ENTRY) continue;
    const save = readSave(entry.data);
    if (save) return { ...save, best };
  }
  return { version: 2, best, game: null, ghost: true, startLevel: 1 };
}

class TetrisView implements Component {
  readonly wantsKeyRelease = true;
  private session: Session;
  private palette: Palette | undefined;
  private lines: { width: number; lines: string[] } | undefined;
  private width = 0;
  private last = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly text: Text;
  private readonly save: (data: Save) => void;
  private readonly close: () => void;
  private readonly booth: Booth;
  private readonly unhook: () => void;
  private saved: string;

  constructor({ tui, theme, text, saved, booth, save, close }: { tui: TUI; theme: Theme; text: Text; saved: Save; booth: Booth; save: (data: Save) => void; close: () => void }) {
    this.booth = booth;
    this.unhook = booth.onChange(() => tui.requestRender());
    this.tui = tui;
    this.theme = theme;
    this.text = text;
    this.save = save;
    this.close = close;
    this.session = newSession(saved);
    this.saved = JSON.stringify({ version: 2, best: saved.best, game: saved.game, ghost: saved.ghost, startLevel: saved.startLevel } satisfies Save);
  }

  render(width: number): string[] {
    this.width = width;
    const rows = this.tui.terminal.rows;
    if (!this.fits()) return fill(renderTooSmall({ width, rows, theme: this.theme, text: this.text }), rows).lines;
    if (this.lines?.width !== width) this.lines = { width, lines: this.draw(width) };
    // The music takes a row of its own when there is one to spare; its keys work either way.
    const music = rows > ROWS ? [center(this.booth.line({ theme: this.theme, width: Math.min(width, 76) }), width)] : [];
    return fill([...this.lines.lines, ...music], rows).lines;
  }

  handleInput(data: string): void {
    const type = isKeyRelease(data) ? "release" : isKeyRepeat(data) ? "repeat" : "press";
    const key = parseKey(data)?.replace(/^shift\+(?=.$)/, "").toLowerCase();
    if (!key) return;
    if (type === "press" && (key === "q" || key === "escape")) return this.quit();
    if (type !== "release" && this.booth.key(key)) return;
    if (!this.fits() && type !== "release") return;
    this.update(input(this.session, { key, type, seed: Date.now() }));
  }

  invalidate(): void {
    this.lines = undefined;
    this.palette = undefined;
  }

  /** Save and leave; also runs on session shutdown. */
  quit(): void {
    this.dispose();
    this.persist();
    this.close();
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unhook();
    this.booth.scene();
  }

  /** Appends an entry only when it differs from the last one loaded or written. */
  private persist(): void {
    const { game, best, ghost, startLevel } = this.session;
    const data: Save = { version: 2, best: Math.max(best, game.score), game: resumable(game) ? game : null, ghost, startLevel };
    const json = JSON.stringify(data);
    if (json === this.saved) return;
    this.save(data);
    this.saved = json;
  }

  private fits(): boolean {
    return this.width >= MIN_WIDTH && this.tui.terminal.rows >= ROWS;
  }

  private draw(width: number): string[] {
    this.palette ??= piecePalette(this.theme.colors);
    return renderTetris({ session: this.session, theme: this.theme, palette: this.palette, text: this.text, width });
  }

  private frame(): void {
    const now = performance.now();
    const elapsed = Math.min(now - this.last, MAX_FRAME_MS);
    this.last = now;
    // A terminal shrunk mid-game pauses it, so the game does not run on unseen.
    if (!this.fits() && this.session.phase.kind === "playing") return this.update(input(this.session, { key: "p", type: "press", seed: 0 }));
    this.update(step(this.session, elapsed));
  }

  private update(next: Session): void {
    if (next === this.session) return;
    const ended = next.phase.kind === "over" && this.session.phase.kind !== "over";
    const sound = soundOf(this.session, next);
    if (sound) this.booth.sound(sound);
    this.session = next;
    this.booth.scene({ tempo: next.phase.kind === "playing" ? tempo(level(next.game)) : 1, hush: next.phase.kind === "paused" });
    if (ended) this.persist();
    this.runClock();
    // Most frames change nothing visible (gravity and lock timers, a callout mid-stage); redraw only real changes.
    if (this.width === 0) return;
    const lines = this.draw(this.width);
    if (this.lines?.width === this.width && same(lines, this.lines.lines)) return;
    this.lines = { width: this.width, lines };
    this.tui.requestRender();
  }

  private runClock(): void {
    if (needsClock(this.session) === (this.timer !== undefined)) return;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    this.last = performance.now();
    this.timer = setInterval(() => this.frame(), FRAME_MS);
  }
}

/** The music speeds up with the game: 2% a level, up to 32% faster at level 17. */
export const tempo = (lvl: number): number => 1 + Math.min(lvl - 1, 16) * 0.02;

/** What a step of the game sounds like, the loudest thing first. */
export function soundOf(before: Session, after: Session): Sound | undefined {
  if (after.phase.kind === "over" && before.phase.kind !== "over") return after.newBest ? "win" : "lose";
  if (after.phase.kind !== "playing" || before.phase.kind !== "playing") return undefined;
  if (after.flash && after.flash !== before.flash) return after.flash.rows.length === 4 ? "tetris" : level(after.game) > level(before.game) ? "level" : "clear";
  return after.game.stats.pieces > before.game.stats.pieces ? "lock" : undefined;
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}
