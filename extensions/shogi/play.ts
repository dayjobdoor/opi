// Shogi at the board as pure functions: the menu, choosing a piece and where it goes, taking back, resigning. Keys and
// clicks come in as `input(session, …)`; the computer's answer comes in as `answer(session, thought)`.
import { canDeclare, type Game, type Handicap, HANDICAP_NAMES, newGame, replay, type State } from "./game.ts";
import { BISHOP, dropped, fileOf, GOLD, GOTE, HAND_TYPES, KNIGHT, LANCE, type Move, moveFrom, moveTo, opponent, PAWN, promotes, rankOf, ROOK, SENTE, type Side, SILVER, square, SQUARES } from "./position.ts";
import { pliesToMate, type Thought } from "./search.ts";

/** 1 to 5 is the computer's strength; 0 is two people at one keyboard. */
type Level = 0 | 1 | 2 | 3 | 4 | 5;
export interface Setup {
  level: Level;
  you: Side;
  handicap: Handicap;
}
/** Games against the computer that reached an end. */
export interface Tally {
  wins: number;
  losses: number;
  draws: number;
}
type Held = { from: number } | { drop: number };
/** What the player is in the middle of: one thing at a time. */
type Doing =
  | { kind: "choosing" }
  | { kind: "holding"; held: Held }
  /** Both ways to make one move: whether to promote is the player's to say. */
  | { kind: "promoting"; held: Held; promote: Move; decline: Move }
  | { kind: "resigning" };
const CHOOSING: Doing = { kind: "choosing" };
export const MENU = ["level", "handicap", "you"] as const;

export interface Session {
  screen: "menu" | "board";
  row: number;
  /** What the menu is set to; the game on the board keeps its own in `playing`. */
  setup: Setup;
  playing: Setup;
  game: Game;
  state: State;
  cursor: number;
  doing: Doing;
  turned: boolean;
  letters: boolean;
  hint: Move | undefined;
  /** An earlier position of a finished game, being looked at again. */
  review: State | undefined;
  /** How the computer last judged the game, for sente, in hundredths of a pawn. */
  judged: number | undefined;
  tally: Tally;
}

const HOME = square(5, 5);

export function newSession({ setup, game, letters, tally }: { setup: Setup; game: Game | undefined; letters: boolean; tally: Tally }): Session {
  const saved = game && replay(game);
  const board = saved ? game : newGame(setup.handicap);
  return {
    screen: "menu",
    row: 0,
    setup,
    playing: setup,
    game: board,
    state: saved ?? replay(board)!,
    cursor: HOME,
    doing: CHOOSING,
    turned: false,
    letters,
    hint: undefined,
    review: undefined,
    judged: undefined,
    tally,
  };
}

/** A game worth offering to continue: begun and not over. */
export const resumable = ({ game, state }: Session): boolean => game.moves.length > 0 && !state.result;

/** Whose pieces are at the bottom of the screen. */
export const bottom = ({ playing, turned }: Session): Side => (playing.level === 0 ? (turned ? GOTE : SENTE) : turned ? opponent(playing.you) : playing.you);

export const computerToMove = (session: Session): boolean =>
  session.screen === "board" && !session.state.result && session.playing.level !== 0 && session.state.position.side !== session.playing.you;

export const yourTurn = (session: Session): boolean => session.screen === "board" && !session.state.result && !computerToMove(session);

/** The position on the screen: the game's own, unless an earlier one is being looked at. */
export const shown = ({ review, state }: Session): State => review ?? state;

export const heldOf = ({ doing }: Session): Held | undefined => ("held" in doing ? doing.held : undefined);

/** A question is open, and the board waits for its answer. */
export const asked = ({ doing }: Session): boolean => doing.kind === "promoting" || doing.kind === "resigning";

/** Squares the held piece may go to. */
export function targets(session: Session): Set<number> {
  const { state } = session;
  const held = heldOf(session);
  if (!held) return new Set();
  return new Set(state.legal.filter((move) => ("from" in held ? moveFrom(move) === held.from : dropped(move) === held.drop)).map(moveTo));
}

const DROP_KEYS: Record<string, number> = { p: PAWN, l: LANCE, n: KNIGHT, s: SILVER, g: GOLD, b: BISHOP, r: ROOK };
export const dropKey = (type: number): string => Object.keys(DROP_KEYS).find((key) => DROP_KEYS[key] === type)!;

const idle = { doing: CHOOSING, hint: undefined, review: undefined };

/** Starts or goes on with the game the menu shows. */
function start(session: Session, game: Game): Session {
  return { ...session, ...idle, screen: "board", playing: session.setup, game, state: replay(game)!, cursor: HOME, judged: undefined };
}

export type Input = { key: string } | { square: number } | { hand: number } | { row: number };

export function input(session: Session, event: Input): Session {
  if (session.screen === "menu") {
    // A click on a row changes it as → would.
    if ("row" in event) return menuKey({ ...session, row: event.row }, "right");
    return "key" in event ? menuKey(session, event.key) : session;
  }
  if ("row" in event) return session;
  if ("square" in event) return yourTurn(session) && !asked(session) ? choose({ ...session, cursor: event.square }) : session;
  if ("hand" in event) return yourTurn(session) && !asked(session) ? takeFromHand(session, event.hand) : session;
  return boardKey(session, event.key);
}

function menuKey(session: Session, key: string): Session {
  const { row, setup } = session;
  switch (key) {
    case "up":
    case "down":
      return { ...session, row: (row + (key === "up" ? MENU.length - 1 : 1)) % MENU.length };
    case "left":
    case "right": {
      const by = key === "left" ? -1 : 1;
      switch (MENU[row]!) {
        case "level":
          return { ...session, setup: { ...setup, level: ((setup.level + by + 6) % 6) as Level } };
        case "handicap":
          return { ...session, setup: { ...setup, handicap: HANDICAP_NAMES[(HANDICAP_NAMES.indexOf(setup.handicap) + by + HANDICAP_NAMES.length) % HANDICAP_NAMES.length]! } };
        case "you":
          return { ...session, setup: { ...setup, you: opponent(setup.you) } };
      }
    }
    // Nothing falls through to here: every row above returns.
    case "enter":
    case "space":
      // As in Tetris: a new game over a saved one takes a key of its own.
      return resumable(session) ? { ...session, ...idle, screen: "board", setup: session.playing } : start(session, newGame(setup.handicap));
    case "n":
      return start(session, newGame(setup.handicap));
    default:
      return session;
  }
}

function boardKey(session: Session, key: string): Session {
  const { state, doing } = session;
  if (key === "f") return { ...session, turned: !session.turned };
  if (key === "k") return { ...session, letters: !session.letters };
  if (state.result) return key === "enter" ? { ...session, ...idle, screen: "menu" } : lookBack(session, key);
  if (doing.kind === "resigning") {
    if (key === "y" || key === "enter") return settle({ ...session, ...idle, game: { ...session.game, ended: "resigned" } });
    return key === "n" || key === "escape" || key === "x" ? { ...session, doing: CHOOSING } : session;
  }
  if (key === "u") return takeBack(session);
  if (!yourTurn(session)) return session;
  if (doing.kind === "promoting") {
    if (key === "y" || key === "enter" || key === "space") return play(session, doing.promote);
    if (key === "n") return play(session, doing.decline);
    return key === "escape" ? { ...session, doing: CHOOSING } : session;
  }
  const step = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[key];
  if (step) return { ...session, cursor: moveCursor(session, step[0]!, step[1]!) };
  switch (key) {
    case "enter":
    case "space":
      return choose(session);
    case "escape":
      return { ...session, doing: CHOOSING, hint: undefined };
    case "tab":
    case "shift+tab":
      return cycle(session, key === "tab" ? 1 : -1);
    case "x":
      return { ...session, ...idle, doing: { kind: "resigning" } };
    case "w":
      return canDeclare(state) ? declare(session) : session;
    default:
      return key in DROP_KEYS ? takeFromHand(session, DROP_KEYS[key]!) : session;
  }
}

/** Through a finished game: a move at a time, or to either end. */
function lookBack(session: Session, key: string): Session {
  const { game } = session;
  const at = shown(session).sheet.length;
  const to = { left: Math.max(0, at - 1), right: at + 1, up: 0, down: game.moves.length }[key];
  if (to === undefined) return session;
  return { ...session, review: to < game.moves.length ? replay({ handicap: game.handicap, moves: game.moves.slice(0, to) }) : undefined };
}

/** One step as the screen shows it, stopping at the edge. */
function moveCursor(session: Session, dx: number, dy: number): number {
  const seen = bottom(session) === SENTE ? 1 : -1;
  const within = (n: number) => Math.min(9, Math.max(1, n));
  return square(within(fileOf(session.cursor) - dx * seen), within(rankOf(session.cursor) + dy * seen));
}

/** Enter or a click on the cursor's square: pick up, put down, or change one's mind. */
function choose(session: Session): Session {
  const { cursor, state } = session;
  const held = heldOf(session);
  const clear = { ...session, doing: CHOOSING, hint: undefined };
  if (held && targets(session).has(cursor)) {
    const ways = state.legal.filter((move) => moveTo(move) === cursor && ("from" in held ? moveFrom(move) === held.from : dropped(move) === held.drop));
    const promote = ways.find(promotes);
    const decline = ways.find((move) => !promotes(move));
    if (promote && decline) return { ...clear, doing: { kind: "promoting", held, promote, decline } };
    return play(session, (promote ?? decline)!);
  }
  if (held && "from" in held && held.from === cursor) return clear;
  return state.legal.some((move) => moveFrom(move) === cursor) ? { ...clear, doing: { kind: "holding", held: { from: cursor } } } : clear;
}

function takeFromHand(session: Session, type: number): Session {
  const held = heldOf(session);
  if (held && "drop" in held && held.drop === type) return { ...session, doing: CHOOSING };
  return session.state.legal.some((move) => dropped(move) === type) ? { ...session, doing: { kind: "holding", held: { drop: type } }, hint: undefined } : session;
}

/** Tab: with a piece picked up its squares in turn, otherwise the pieces that can move. */
function cycle(session: Session, by: number): Session {
  const goals = targets(session);
  const movers = new Set(session.state.legal.map(moveFrom));
  const stops = SQUARES.filter((sq) => (heldOf(session) ? goals : movers).has(sq));
  if (stops.length === 0) return session;
  const at = stops.indexOf(session.cursor);
  return { ...session, cursor: stops[at === -1 ? (by > 0 ? 0 : stops.length - 1) : (at + by + stops.length) % stops.length]! };
}

function play(session: Session, move: Move): Session {
  const game = { ...session.game, moves: [...session.game.moves, move] };
  return settle({ ...session, ...idle, cursor: moveTo(move), game });
}

const declare = (session: Session): Session => settle({ ...session, ...idle, game: { ...session.game, ended: "declared" } });

/** Works out where the game stands, and counts it once it has ended. */
function settle(session: Session): Session {
  const state = replay(session.game);
  if (!state) return session;
  const { result } = state;
  const { playing, tally } = session;
  if (!result || playing.level === 0) return { ...session, state };
  const won = result.winner === playing.you;
  return {
    ...session,
    state,
    tally: { wins: tally.wins + (won ? 1 : 0), losses: tally.losses + (!won && result.winner !== null ? 1 : 0), draws: tally.draws + (result.winner === null ? 1 : 0) },
  };
}

/** Back to one's own last turn: the computer's reply goes with the move it answered. */
function takeBack(session: Session): Session {
  const { game, playing } = session;
  let count = game.moves.length - 1;
  const turnAt = (moves: number) => ((moves + (game.handicap === "even" ? 0 : 1)) % 2) as Side;
  while (playing.level !== 0 && count > 0 && turnAt(count) !== playing.you) count--;
  if (count < 0 || (playing.level !== 0 && turnAt(count) !== playing.you)) return session;
  const back = { handicap: game.handicap, moves: game.moves.slice(0, count) };
  return { ...session, ...idle, game: back, state: replay(back)!, judged: undefined };
}

/** A move to suggest: it takes the place of a piece picked up meanwhile, but not of a question. */
export const suggest = (session: Session, hint: Move): Session => ({ ...session, hint, doing: asked(session) ? session.doing : CHOOSING });

/** The computer's move, for the position it was asked about; or the win it declares instead. */
export function answer(session: Session, thought: Thought): Session {
  const { position } = session.state;
  if (canDeclare(session.state)) return declare(session);
  const { side } = position;
  // It was judged before the move, and is shown after it: a mate is one move nearer.
  const score = pliesToMate(thought.score) === undefined ? thought.score : thought.score + Math.sign(thought.score);
  return { ...play(session, thought.move), judged: side === SENTE ? score : -score, cursor: session.cursor };
}

/** The pieces in hand in the order boards list them, with how many. */
export const handOf = (state: State, side: Side): { type: number; count: number }[] =>
  HAND_TYPES.flatMap((type) => (state.position.hands[side][type] ? [{ type, count: state.position.hands[side][type]! }] : []));
