import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, int, lit, nullable, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { type Component, parseKey, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { Booth } from "../dj/booth.ts";
import type { Sound } from "../dj/sounds.ts";
import { currentLang } from "../i18n.ts";
import { fill, FULLSCREEN } from "../ui.ts";
import { canDeclare, decodeMoves, encodeMoves, type Game, HANDICAP_NAMES, replay } from "./game.ts";
import { answer, asked, computerToMove, declare, type Input, input, LEVELS, newSession, resumable, type Session, suggest, yourTurn } from "./play.ts";
import { SENTE, USI_PATTERN } from "./position.ts";
import { MIN_ROWS, MIN_WIDTH, renderShogi, renderTooSmall, type Screen } from "./render.ts";
import { think } from "./search.ts";
import { TEXT } from "./text.ts";

const ENTRY = "@dayjobdoor/opi-shogi";
const VERSION = 1;
const FRAME_MS = 120;
/** The computer answers a quick move after a moment, so its piece is seen to move. */
const PAUSE_MS = 350;

const Count = int({ minimum: 0 });
const SetupSchema = obj({ level: oneOf(LEVELS), you: oneOf([0, 1]), handicap: oneOf(HANDICAP_NAMES) });
const SaveSchema = obj({
  version: lit(VERSION),
  setup: SetupSchema,
  /** The unfinished game, as USI moves from its handicap's start. */
  moves: nullable(arr(str({ pattern: USI_PATTERN }), { maxItems: 2000 })),
  letters: opt(bool()),
  tally: obj({ wins: Count, losses: Count, draws: Count }),
});
export type Save = Static<typeof SaveSchema>;
const Save = compile(SaveSchema);
const FRESH: Save = { version: VERSION, setup: { level: 2, you: SENTE, handicap: "even" }, moves: null, tally: { wins: 0, losses: 0, draws: 0 } };

export function createShogi(pi: ExtensionAPI, booth: Booth) {
  const text = TEXT[currentLang()];
  let view: ShogiView | undefined;
  pi.on("session_shutdown", async () => view?.quit());

  /** The game from this branch; the tally from the whole session, where only the latest save has all of it. */
  function load(sessions: ExtensionContext["sessionManager"]): Save {
    const saves = (entries: ReturnType<typeof sessions.getEntries>) =>
      entries.flatMap((entry) => {
        if (entry.type !== "custom" || entry.customType !== ENTRY) return [];
        const parsed = Save.validate(entry.data);
        return parsed.ok ? [parsed.value] : [];
      });
    const games = ({ tally }: Save) => tally.wins + tally.losses + tally.draws;
    const most = saves(sessions.getEntries()).reduce((a, b) => (games(b) >= games(a) ? b : a), FRESH);
    const latest = saves(sessions.getBranch()).at(-1) ?? FRESH;
    const game = gameOf(latest);
    return { ...latest, moves: game && replay(game) ? latest.moves : null, tally: most.tally };
  }

  async function open(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") return ctx.ui.notify(text.needsTui, "error");
    const saved = load(ctx.sessionManager);
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      view = new ShogiView({
        tui,
        theme,
        booth,
        saved,
        save: (data) => pi.appendEntry(ENTRY, data),
        close: () => {
          view = undefined;
          done();
        },
      });
      return view;
    }, FULLSCREEN);
  }
  return { open, load, register: () => pi.registerCommand("shogi", { description: text.command, handler: (_args, ctx) => open(ctx) }) };
}

function gameOf({ setup, moves }: Save): Game | undefined {
  const decoded = moves && decodeMoves(moves);
  return decoded ? { handicap: setup.handicap, moves: decoded } : undefined;
}

function toSession(save: Save): Session {
  const { setup, letters = false, tally } = save;
  return newSession({ setup, game: gameOf(save), letters, tally });
}

function toSave(session: Session): Save {
  const going = resumable(session);
  return { version: VERSION, setup: going ? session.playing : session.setup, moves: going ? encodeMoves(session.game.moves) : null, letters: session.letters, tally: session.tally };
}

class ShogiView implements Component {
  #session: Session;
  #drawn: Screen | undefined;
  #top = 0;
  #width = 0;
  #frame = 0;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** The computer at work, on its own move or on a hint; aborted as soon as the game moves on without it. */
  #thinking: { abort: AbortController; hint: boolean } | undefined;
  #saved: string;
  readonly #tui: TUI;
  readonly #theme: Theme;
  readonly #booth: Booth;
  readonly #save: (data: Save) => void;
  readonly #close: () => void;
  readonly #unhook: () => void;

  constructor({ tui, theme, booth, saved, save, close }: { tui: TUI; theme: Theme; booth: Booth; saved: Save; save: (data: Save) => void; close: () => void }) {
    this.#tui = tui;
    this.#theme = theme;
    this.#booth = booth;
    this.#save = save;
    this.#close = close;
    this.#session = toSession(saved);
    this.#saved = JSON.stringify(toSave(this.#session));
    this.#unhook = booth.onChange(() => tui.requestRender());
  }

  render(width: number): string[] {
    const { rows } = this.#tui.terminal;
    const lang = currentLang();
    const [theme, text] = [this.#theme, TEXT[lang]];
    this.#width = width;
    if (!this.#fits()) return fill(renderTooSmall({ theme, text, width, rows }), rows).lines;
    this.#drawn = renderShogi({
      session: this.#session,
      theme,
      mode: theme.getColorMode(),
      text,
      lang,
      hinting: this.#thinking?.hint === true,
      frame: this.#frame,
      width,
      rows,
      music: this.#booth.line({ theme, width: Math.min(width, 76) }),
    });
    const { lines, top } = fill(this.#drawn.lines, rows);
    this.#top = top;
    return lines;
  }

  #fits(): boolean {
    return this.#width >= MIN_WIDTH && this.#tui.terminal.rows >= MIN_ROWS;
  }

  handleInput(data: string): void {
    const pressed = parseKey(data);
    const key = pressed?.replace(/^shift\+(?=.$)/, "").toLowerCase();
    if (!key) return;
    const { screen, doing } = this.#session;
    // Escape first lets go of what is being done, and only then leaves.
    const busy = screen === "board" && doing.kind !== "choosing";
    if (key === "q" || (key === "escape" && !busy)) return this.quit();
    if (this.#booth.key(key) || !this.#fits()) return;
    if (key === "t" && yourTurn(this.#session) && !asked(this.#session)) return void this.#think(true);
    this.#act({ key });
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "press" || event.button !== "left") return undefined;
    // On too small a terminal the board last drawn is not what one sees.
    const spot = this.#fits() ? this.#drawn?.spot(event.x, event.y - this.#top) : undefined;
    if (spot) this.#act(spot);
    return { handled: true };
  }

  invalidate(): void {}

  #act(event: Input): void {
    this.#update(input(this.#session, event));
  }

  #update(next: Session): void {
    const before = this.#session;
    if (next === before) return;
    this.#session = next;
    const sound = soundOf(before, next);
    if (sound) this.#booth.sound(sound);
    if (next.game !== before.game || next.screen !== before.screen) this.#stopThinking();
    if (next.state.result && !before.state.result) this.#persist();
    if (computerToMove(next) && !this.#thinking) void this.#think(false);
    this.#tui.requestRender();
  }

  /** Works out the computer's move, or as a hint the player's own. */
  async #think(hint: boolean): Promise<void> {
    if (this.#thinking) return;
    const abort = new AbortController();
    this.#thinking = { abort, hint };
    this.#timer = setInterval(() => {
      this.#frame++;
      this.#tui.requestRender();
    }, FRAME_MS);
    this.#tui.requestRender();
    const { state, playing } = this.#session;
    const won = !hint && canDeclare(state);
    const [thought] = await Promise.all([
      won ? undefined : think({ ...state, level: hint ? 4 : playing.level, signal: abort.signal }),
      new Promise((resolve) => setTimeout(resolve, hint ? 0 : PAUSE_MS)),
    ]);
    if (abort.signal.aborted) return;
    this.#stopThinking();
    if (won) this.#update(declare(this.#session));
    else if (thought) this.#update(hint ? suggest(this.#session, thought.move) : answer(this.#session, thought));
  }

  #stopThinking(): void {
    this.#thinking?.abort.abort();
    this.#thinking = undefined;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Save and leave; also runs on session shutdown. */
  quit(): void {
    this.dispose();
    this.#persist();
    this.#close();
  }

  dispose(): void {
    this.#stopThinking();
    this.#unhook();
    this.#booth.scene();
  }

  #persist(): void {
    const data = toSave(this.#session);
    const json = JSON.stringify(data);
    if (json === this.#saved) return;
    this.#save(data);
    this.#saved = json;
  }
}

/** What a change on the board sounds like. */
export function soundOf(before: Session, after: Session): Sound | undefined {
  const { result, check, sheet } = after.state;
  if (result && !before.state.result) return after.playing.level !== 0 && result.winner !== after.playing.you ? "lose" : "win";
  if (after.game.moves.length <= before.game.moves.length) return undefined;
  return check ? "check" : sheet.at(-1)!.taken ? "take" : "place";
}
