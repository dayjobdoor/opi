// The screens around the engine as pure functions: title, countdown, play, pause and game over, with callouts, the
// line-clear flash and held-key auto-repeat. Time comes in as `step(session, ms)` and keys as `input(session, event)`.
import { type Action, act, type Clear, emptyBoard, type Game, gravityInterval, level, MAX_START, newGame, tick } from "./engine.ts";

/** 3, 2, 1 for half a second each, then GO. */
export const COUNTDOWN_MS = 1900;
/** Line-clear delay: cleared rows flash and wipe while the game waits. */
export const FLASH_MS = 300;
export const CALLOUT_MS = 2000;
/** The curtain that covers the board after a top out; keys wait for it so a held key does not restart at once. */
export const CURTAIN_MS = 800;
/** Delayed auto shift and auto repeat rate, Guideline-like; used only when the terminal reports key releases. */
export const DAS_MS = 167;
export const ARR_MS = 33;
/** The Guideline's soft drop: this many times the level's own fall speed. */
const SOFT_SPEED = 20;

type Phase =
  | { kind: "title" }
  | { kind: "countdown"; ms: number }
  | { kind: "playing" }
  | { kind: "paused" }
  | { kind: "over"; at: number };

export type Callout = { born: number } & ({ kind: "clear"; clear: Clear; perfect: boolean } | { kind: "level"; level: number });
export type CalloutStage = "fresh" | "steady" | "fading";

export type Session = {
  game: Game;
  phase: Phase;
  best: number;
  /** The game that just ended beat the best score it started with. */
  newBest: boolean;
  ghost: boolean;
  /** The level the title screen starts a new game at. */
  startLevel: number;
  /** Milliseconds the session has run; ages callouts, the flash and the curtain. */
  clock: number;
  callouts: Callout[];
  flash: { rows: number[]; born: number } | null;
  /** The terminal reports key releases (Kitty keyboard protocol), so held keys repeat here, not by the OS's repeat. */
  releases: boolean;
  /** The held direction that moves the piece, and whether the opposite one, pressed earlier, is still held under it. */
  shift: { action: "left" | "right"; ms: number; under: boolean } | null;
  /** ↓ is held; the time since its last row. */
  soft: { ms: number } | null;
};

export type KeyEvent = { key: string; type: "press" | "repeat" | "release"; seed: number };

const ACTIONS: Record<string, Action> = {
  left: "left",
  h: "left",
  a: "left",
  right: "right",
  l: "right",
  d: "right",
  down: "soft",
  j: "soft",
  s: "soft",
  up: "cw",
  x: "cw",
  k: "cw",
  w: "cw",
  z: "ccw",
  space: "hard",
  c: "hold",
};
const CONFIRM = new Set(["enter", "space"]);

export function newSession({ game, best, ghost, startLevel }: { game: Game | null; best: number; ghost: boolean; startLevel: number }): Session {
  return {
    game: game ?? newGame({ seed: Date.now() }),
    phase: { kind: "title" },
    best,
    newBest: false,
    ghost,
    startLevel,
    clock: 0,
    callouts: [],
    flash: null,
    releases: false,
    shift: null,
    soft: null,
  };
}

/** A game worth offering to continue: started and not over. */
export function resumable(game: Game): boolean {
  return !game.over && game.stats.timeMs > 0;
}

/** Whether time changes anything on screen; the caller stops its timer otherwise. */
export function needsClock(session: Session): boolean {
  const { phase } = session;
  if (phase.kind === "countdown" || phase.kind === "playing") return true;
  return phase.kind === "over" && (session.clock - phase.at < CURTAIN_MS || session.callouts.length > 0);
}

export function calloutStage(age: number): CalloutStage | null {
  if (age < 0 || age >= CALLOUT_MS) return null;
  return age < CALLOUT_MS * 0.5 ? "fresh" : age < CALLOUT_MS * 0.75 ? "steady" : "fading";
}

/** What the countdown shows with `ms` left. */
export function countdownLabel(ms: number): "3" | "2" | "1" | "GO" {
  const elapsed = COUNTDOWN_MS - ms;
  return elapsed < 500 ? "3" : elapsed < 1000 ? "2" : elapsed < 1500 ? "1" : "GO";
}

export function step(session: Session, ms: number): Session {
  const clock = session.clock + ms;
  const callouts = session.callouts.some((callout) => clock - callout.born >= CALLOUT_MS)
    ? session.callouts.filter((callout) => clock - callout.born < CALLOUT_MS)
    : session.callouts;
  const timed = { ...session, clock, callouts };
  const { phase } = session;
  if (phase.kind === "countdown") return { ...timed, phase: phase.ms > ms ? { kind: "countdown", ms: phase.ms - ms } : { kind: "playing" } };
  if (phase.kind !== "playing") return timed;
  if (session.flash) return clock - session.flash.born < FLASH_MS ? timed : { ...timed, flash: null };

  let game = session.game;
  let { shift, soft } = session;
  if (session.releases && shift) {
    game = repeat(game, shift.action, shiftsDue(shift.ms + ms) - shiftsDue(shift.ms));
    shift = { ...shift, ms: shift.ms + ms };
  }
  if (session.releases && soft) {
    const rate = gravityInterval(level(game)) / SOFT_SPEED;
    const held = soft.ms + ms;
    game = repeat(game, "soft", Math.floor(held / rate));
    soft = { ms: held % rate };
  }
  // A piece that locked just now may have cleared rows: the flash comes before the next one falls.
  return advance({ ...timed, shift, soft }, game.stats.pieces > session.game.stats.pieces ? game : tick(game, ms));
}

/** Auto-repeats of a held ← or → due after `ms`: the first after DAS_MS, then one every ARR_MS. */
const shiftsDue = (ms: number): number => (ms < DAS_MS ? 0 : Math.floor((ms - DAS_MS) / ARR_MS) + 1);

/** Repeats an action until it no longer moves the piece or the piece locks. */
function repeat(game: Game, action: Action, times: number): Game {
  let next = game;
  for (let n = times; n > 0 && next.stats.pieces === game.stats.pieces; n--) {
    const moved = act(next, action);
    if (moved === next) break;
    next = moved;
  }
  return next;
}

export function input(session: Session, { key, type, seed }: KeyEvent): Session {
  if (type === "release") {
    const action = ACTIONS[key];
    return {
      ...session,
      releases: true,
      shift: releaseShift(session.shift, action),
      soft: action === "soft" ? null : session.soft,
    };
  }
  // Once releases arrive, a held key repeats on this side, so the terminal's own repeats are noise.
  if (type === "repeat" && session.releases) return session;

  const { phase } = session;
  const toggled = key === "g" ? { ...session, ghost: !session.ghost } : null;
  switch (phase.kind) {
    case "title": {
      const fresh = { seed, start: session.startLevel };
      if (CONFIRM.has(key)) return start(session, resumable(session.game) ? session.game : newGame(fresh));
      if (key === "n") return start(session, newGame(fresh));
      const action = ACTIONS[key];
      if (action === "left" && session.startLevel > 1) return { ...session, startLevel: session.startLevel - 1 };
      if (action === "right" && session.startLevel < MAX_START) return { ...session, startLevel: session.startLevel + 1 };
      return toggled ?? session;
    }
    case "countdown":
      return startRepeat(session, ACTIONS[key]);
    case "paused":
      if (key === "p" || CONFIRM.has(key)) return { ...session, phase: { kind: "countdown", ms: COUNTDOWN_MS } };
      if (key === "r") return start(session, newGame({ seed, start: session.game.start }));
      return toggled ?? session;
    case "over":
      // Not space: it is the hard drop a player may still be hammering when the game ends.
      if (session.clock - phase.at < CURTAIN_MS) return session;
      return key === "r" || key === "enter" ? start(session, newGame({ seed, start: session.game.start })) : session;
    case "playing": {
      if (key === "p") return { ...session, phase: { kind: "paused" }, shift: null, soft: null };
      if (toggled) return toggled;
      const action = ACTIONS[key];
      if (!action) return session;
      const held = startRepeat(session, action);
      return session.flash ? held : advance(held, act(session.game, action));
    }
  }
}

/** Of two held directions, letting one go moves the piece the way still held, after the full delay again. */
function releaseShift(shift: Session["shift"], action: Action | undefined): Session["shift"] {
  if (!shift || (action !== "left" && action !== "right")) return shift;
  if (shift.action !== action) return { ...shift, under: false };
  return shift.under ? { action: action === "left" ? "right" : "left", ms: 0, under: false } : null;
}

/** Starts the repeat of a held ← → or ↓; during the countdown or a flash only that, so the key repeats once they end while held. */
function startRepeat(session: Session, action: Action | undefined): Session {
  if (!session.releases) return session;
  const { shift } = session;
  if (action === "left" || action === "right") return { ...session, shift: { action, ms: 0, under: shift !== null && (shift.under || shift.action !== action) } };
  return action === "soft" ? { ...session, soft: { ms: 0 } } : session;
}

function start(session: Session, game: Game): Session {
  return {
    ...session,
    game,
    phase: { kind: "countdown", ms: COUNTDOWN_MS },
    // Restarting from pause abandons a game whose score still counts, as quitting it would.
    best: Math.max(session.best, session.game.score),
    callouts: [],
    flash: null,
    shift: null,
    soft: null,
    newBest: false,
  };
}

/** Take the engine's next state and turn what happened into callouts, the flash and the end of the game. */
function advance(session: Session, game: Game): Session {
  if (game === session.game) return session;
  const { clock } = session;
  let { callouts, flash } = session;
  // Newest shows first, so the level-up goes in before the clear that caused it and appears under it.
  if (level(game) > level(session.game)) callouts = [...callouts, { kind: "level", level: level(game), born: clock }];
  if (game.lastClear && game.lastClear !== session.game.lastClear) {
    callouts = [...callouts, { kind: "clear", clear: game.lastClear, perfect: emptyBoard(game), born: clock }];
    if (game.lastClear.rows.length > 0) flash = { rows: game.lastClear.rows, born: clock };
  }
  if (!game.over) return { ...session, game, callouts, flash };
  return {
    ...session,
    game,
    callouts,
    flash: null,
    phase: { kind: "over", at: clock },
    best: Math.max(session.best, game.score),
    newBest: game.score > session.best,
    shift: null,
    soft: null,
  };
}
