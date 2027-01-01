// Guideline Tetris as pure functions over a JSON-safe state: every move returns a new Game, time comes in as `tick(game, ms)`,
// and the 7-bag randomizer is seeded, so a game replays exactly and saves as a session entry.
import { arr, bool, int, nullable, num, obj, oneOf, type Static, str } from "@earendil-works/pi-schema";

export const WIDTH = 10;
export const VISIBLE = 20;
/** Rows above the visible field where pieces spawn and can be rotated into, as in the Guideline's 40-row matrix. */
export const HIDDEN = 20;
export const HEIGHT = VISIBLE + HIDDEN;
export const LOCK_DELAY_MS = 500;
export const MAX_LOCK_RESETS = 15;
export const NEXT_COUNT = 5;

export const KINDS = ["I", "O", "T", "S", "Z", "J", "L"] as const;
const Kind = oneOf(KINDS);
export type Kind = Static<typeof Kind>;
const Rotation = oneOf([0, 1, 2, 3]);
type Rotation = Static<typeof Rotation>;
const Piece = obj({ kind: Kind, rot: Rotation, x: int(), y: int() });
export type Piece = Static<typeof Piece>;
const TSpin = oneOf(["none", "mini", "full"]);
type TSpin = Static<typeof TSpin>;
const Count = int({ minimum: 0 });

// The persisted shape of a saved game: a save that no longer fits is dropped without a word. Changing it takes a new
// save version; see readSave in tetris.ts.
const fields = {
  /** Rows top to bottom, one character per column: "." or the kind that locked there. */
  board: arr(str({ pattern: `^[.${KINDS.join("")}]{${WIDTH}}$` }), { minItems: HEIGHT, maxItems: HEIGHT }),
  active: Piece,
  hold: nullable(Kind),
  holdUsed: bool(),
  queue: arr(Kind, { minItems: NEXT_COUNT }),
  rng: int({ minimum: 0, maximum: 0xffffffff }),
  score: int({ minimum: 0 }),
  lines: int({ minimum: 0 }),
  /** Lock count of consecutive line clears: -1 after a lock that clears nothing. */
  combo: int({ minimum: -1 }),
  /** The last clear was a Tetris or a T-spin, so the next one of those earns the back-to-back bonus. */
  b2b: bool(),
  gravityMs: num({ minimum: 0 }),
  /** Time spent on the ground; null while the piece is falling. */
  lockMs: nullable(num({ minimum: 0 })),
  resets: int({ minimum: 0 }),
  /** Lowest row any cell of the piece has reached; reaching a lower one restores the lock resets. */
  lowest: int(),
  /** Kick test (0-4) of the rotation, while the piece's last successful move was a rotation: T-spins need it. */
  lastKick: nullable(int({ minimum: 0, maximum: 4 })),
  lastClear: nullable(
    obj({
      lines: int({ minimum: 0, maximum: 4 }),
      /** Rows the clear removed, as indices into the board before it collapsed. */
      rows: arr(int({ minimum: 0, maximum: HEIGHT - 1 }), { maxItems: 4 }),
      tspin: TSpin,
      b2b: bool(),
      combo: int(),
      points: int(),
    }),
  ),
  over: bool(),
  /** Play time and locked pieces, and clears by kind: a T-spin counts as a T-spin, not as its line count. */
  stats: obj({ timeMs: num({ minimum: 0 }), pieces: Count, single: Count, double: Count, triple: Count, tetris: Count, tspin: Count }),
};
/** A game as save version 1 kept it, when every game started at level 1. */
export const GameV1Schema = obj(fields);
/** The highest level a game can start at, as in the Guideline. */
export const MAX_START = 15;
export const StartLevel = int({ minimum: 1, maximum: MAX_START });
export const GameSchema = obj({ ...fields, start: StartLevel });
export type Game = Static<typeof GameSchema>;
export type Clear = NonNullable<Game["lastClear"]>;

export type Action = "left" | "right" | "cw" | "ccw" | "soft" | "hard" | "hold";

// Spawn orientation in an n×n box, y down. Rotating the box gives SRS's true rotation; the kick tables do the rest.
const SPAWN: Record<Kind, { n: number; cells: [number, number][] }> = {
  I: { n: 4, cells: [[0, 1], [1, 1], [2, 1], [3, 1]] },
  O: { n: 2, cells: [[0, 0], [1, 0], [0, 1], [1, 1]] },
  T: { n: 3, cells: [[1, 0], [0, 1], [1, 1], [2, 1]] },
  S: { n: 3, cells: [[1, 0], [2, 0], [0, 1], [1, 1]] },
  Z: { n: 3, cells: [[0, 0], [1, 0], [1, 1], [2, 1]] },
  J: { n: 3, cells: [[0, 0], [0, 1], [1, 1], [2, 1]] },
  L: { n: 3, cells: [[2, 0], [0, 1], [1, 1], [2, 1]] },
};

type Cells = [number, number][];
const turned = (n: number, cells: Cells): Cells => cells.map(([x, y]) => [n - 1 - y, x]);
const SHAPES = Object.fromEntries(
  KINDS.map((kind) => {
    const { n, cells } = SPAWN[kind];
    const r = turned(n, cells);
    const rr = turned(n, r);
    return [kind, [cells, r, rr, turned(n, rr)]];
  }),
) as Record<Kind, [Cells, Cells, Cells, Cells]>;

// SRS wall kicks as published (x right, y up), keyed by the rotation turned from (0 = spawn, 1 = R, 2 = 180, 3 = L)
// and the turn (1 clockwise, 3 counterclockwise).
type Kicks = Record<Rotation, Record<1 | 3, Cells>>;
const KICKS_JLSTZ: Kicks = {
  0: { 1: [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]], 3: [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]] },
  1: { 1: [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]], 3: [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]] },
  2: { 1: [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]], 3: [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]] },
  3: { 1: [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]], 3: [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]] },
};
const KICKS_I: Kicks = {
  0: { 1: [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]], 3: [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]] },
  1: { 1: [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]], 3: [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]] },
  2: { 1: [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]], 3: [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]] },
  3: { 1: [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]], 3: [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]] },
};

/** The T's front corners (the side it points to) per rotation, in its 3×3 box. */
const T_FRONT: [Cells, Cells, Cells, Cells] = [
  [[0, 0], [2, 0]],
  [[2, 0], [2, 2]],
  [[0, 2], [2, 2]],
  [[0, 0], [0, 2]],
];
const T_CORNERS: [number, number][] = [[0, 0], [2, 0], [0, 2], [2, 2]];

const LINE_POINTS = [0, 100, 300, 500, 800];
const CLEAR_KINDS = [null, "single", "double", "triple", "tetris"] as const;
const TSPIN_POINTS: Record<Exclude<TSpin, "none">, number[]> = { mini: [100, 200, 400], full: [400, 800, 1200, 1600] };
/** On top of the clear's own points when it leaves the board empty, by lines. */
const PERFECT_POINTS = [0, 800, 1200, 1800, 2000];
const PERFECT_B2B_TETRIS = 3200;

const EMPTY_ROW = ".".repeat(WIDTH);

export function newGame({ seed, start = 1 }: { seed: number; start?: number }): Game {
  const first = bag(seed >>> 0);
  const second = bag(first.rng);
  const [kind, ...queue] = [...first.bag, ...second.bag];
  return spawn(
    {
      board: Array.from({ length: HEIGHT }, () => EMPTY_ROW),
      active: { kind, rot: 0, x: 0, y: 0 },
      hold: null,
      holdUsed: false,
      queue,
      rng: second.rng,
      score: 0,
      lines: 0,
      combo: -1,
      b2b: false,
      gravityMs: 0,
      lockMs: null,
      resets: 0,
      lowest: 0,
      lastKick: null,
      lastClear: null,
      over: false,
      stats: { timeMs: 0, pieces: 0, single: 0, double: 0, triple: 0, tetris: 0, tspin: 0 },
      start,
    },
    kind,
  );
}

/** Ten lines a level. A game started higher stays there until it has the lines that reach it from level 1, as in the Guideline. */
export function level(game: Game): number {
  return Math.max(game.start, 1 + Math.floor(game.lines / 10));
}

/** From here a piece lands within a frame; much further up the formula would turn negative, then slow down again. */
const FASTEST_LEVEL = 20;

/** Milliseconds per row at a level, from the Guideline's (0.8 - (level - 1) × 0.007)^(level - 1) seconds. */
export function gravityInterval(lvl: number): number {
  const steps = Math.min(lvl, FASTEST_LEVEL) - 1;
  return (0.8 - steps * 0.007) ** steps * 1000;
}

/** Nothing is left on the board: right after a clear, a perfect clear. */
export function emptyBoard(game: Game): boolean {
  return game.board.every((row) => row === EMPTY_ROW);
}

export function cells(piece: Piece): [number, number][] {
  return SHAPES[piece.kind][piece.rot].map(([x, y]) => [piece.x + x, piece.y + y]);
}

/** Cells of a kind in spawn orientation, shifted to start at 0,0: for hold and next previews. */
export function preview(kind: Kind): [number, number][] {
  const shape = SHAPES[kind][0];
  const top = Math.min(...shape.map(([, y]) => y));
  const left = Math.min(...shape.map(([x]) => x));
  return shape.map(([x, y]) => [x - left, y - top]);
}

export function ghost(game: Game): Piece {
  let piece = game.active;
  while (fits(game.board, { ...piece, y: piece.y + 1 })) piece = { ...piece, y: piece.y + 1 };
  return piece;
}

export function act(game: Game, action: Action): Game {
  if (game.over) return game;
  switch (action) {
    case "left":
    case "right": {
      const moved = { ...game.active, x: game.active.x + (action === "left" ? -1 : 1) };
      return fits(game.board, moved) ? afterMove({ ...game, lastKick: null }, moved, true) : game;
    }
    case "cw":
    case "ccw":
      return rotate(game, action === "cw" ? 1 : 3);
    case "soft": {
      const moved = { ...game.active, y: game.active.y + 1 };
      if (!fits(game.board, moved)) return game;
      return afterMove({ ...game, score: game.score + 1, gravityMs: 0, lastKick: null }, moved, false);
    }
    case "hard": {
      const landed = ghost(game);
      const rows = landed.y - game.active.y;
      return lock({ ...game, active: landed, score: game.score + 2 * rows, lastKick: rows > 0 ? null : game.lastKick });
    }
    case "hold": {
      if (game.holdUsed) return game;
      const held = { ...game, hold: game.active.kind, holdUsed: true };
      return game.hold ? spawn(held, game.hold) : spawn(...pull(held));
    }
  }
}

/** Advance gravity and the lock delay by `ms` of play time. */
export function tick(played: Game, ms: number): Game {
  if (played.over) return played;
  const game = { ...played, stats: { ...played.stats, timeMs: played.stats.timeMs + ms } };
  const grounded = !fits(game.board, { ...game.active, y: game.active.y + 1 });
  if (grounded) {
    const lockMs = (game.lockMs ?? 0) + ms;
    return lockMs >= LOCK_DELAY_MS ? lock(game) : { ...game, lockMs, gravityMs: 0 };
  }
  let next = { ...game, gravityMs: game.gravityMs + ms };
  const interval = gravityInterval(level(game));
  while (next.gravityMs >= interval) {
    const moved = { ...next.active, y: next.active.y + 1 };
    if (!fits(next.board, moved)) return { ...next, gravityMs: 0 };
    next = afterMove({ ...next, gravityMs: next.gravityMs - interval, lastKick: null }, moved, false);
  }
  return next;
}

function rotate(game: Game, turn: 1 | 3): Game {
  const { active } = game;
  if (active.kind === "O") return game;
  const rot = ((active.rot + turn) % 4) as Rotation;
  const kicks = (active.kind === "I" ? KICKS_I : KICKS_JLSTZ)[active.rot][turn];
  for (const [index, [dx, dy]] of kicks.entries()) {
    const moved = { ...active, rot, x: active.x + dx, y: active.y - dy };
    if (fits(game.board, moved)) return afterMove({ ...game, lastKick: index }, moved, true);
  }
  return game;
}

// Extended placement: once a piece has landed, each shift or rotation restarts the lock delay and uses up one of
// MAX_LOCK_RESETS, also while a kick holds it in the air. With none left it locks on the first surface it touches.
// Reaching a new lowest row restores them, so a piece cannot be spun forever.
function afterMove(game: Game, active: Piece, steered: boolean): Game {
  const lockMs = fits(game.board, { ...active, y: active.y + 1 }) ? null : 0;
  const bottom = Math.max(...cells(active).map(([, y]) => y));
  if (bottom > game.lowest) return { ...game, active, lowest: bottom, resets: 0, lockMs };
  // Leaving the ground is itself a counted move, so a landed piece in the air always has one.
  const landed = game.lockMs !== null || game.resets > 0;
  const resets = steered && landed ? game.resets + 1 : game.resets;
  const moved = { ...game, active, resets, lockMs };
  return lockMs !== null && resets >= MAX_LOCK_RESETS ? lock(moved) : moved;
}

function lock(game: Game): Game {
  const placed = cells(game.active);
  const tspin = tSpin(game);
  const board = game.board.map((row, y) =>
    placed.reduce((cut, [x, py]) => (py === y ? cut.slice(0, x) + game.active.kind + cut.slice(x + 1) : cut), row),
  );
  const stats = { ...game.stats, pieces: game.stats.pieces + 1 };
  // Lock out: the whole piece came to rest above the visible field.
  if (placed.every(([, y]) => y < HIDDEN)) return { ...game, board, stats, over: true };

  const kept = board.filter((row) => row.includes("."));
  const rows = board.flatMap((row, y) => (row.includes(".") ? [] : [y]));
  const cleared = rows.length;
  const lvl = level(game);
  const difficult = cleared === 4 || (cleared > 0 && tspin !== "none");
  // A piece spans at most four rows, and a mini T-spin at most two.
  const base = (tspin === "none" ? LINE_POINTS[cleared] : TSPIN_POINTS[tspin][cleared])!;
  const b2b = difficult && game.b2b;
  const combo = cleared > 0 ? game.combo + 1 : -1;
  const perfect = kept.some((row) => row !== EMPTY_ROW) ? 0 : b2b && cleared === 4 ? PERFECT_B2B_TETRIS : PERFECT_POINTS[cleared]!;
  const points = ((b2b ? Math.floor(base * 1.5) : base) + Math.max(0, 50 * combo) + perfect) * lvl;
  const kind = tspin !== "none" ? "tspin" : CLEAR_KINDS[cleared];
  if (kind) stats[kind] += 1;
  const scored: Game = {
    ...game,
    board: [...Array.from({ length: cleared }, () => EMPTY_ROW), ...kept],
    score: game.score + points,
    lines: game.lines + cleared,
    combo,
    b2b: cleared > 0 ? difficult : game.b2b,
    lastClear: cleared > 0 || tspin !== "none" ? { lines: cleared, rows, tspin, b2b, combo, points } : game.lastClear,
    holdUsed: false,
    stats,
  };
  return spawn(...pull(scored));
}

function tSpin(game: Game): TSpin {
  const { active, board, lastKick } = game;
  if (active.kind !== "T" || lastKick === null) return "none";
  const filled = ([dx, dy]: [number, number]) => !free(board, active.x + dx, active.y + dy);
  if (T_CORNERS.filter(filled).length < 3) return "none";
  // The last SRS test lifts a T into a slot it could not otherwise reach, so the Guideline upgrades it to a full T-spin.
  return T_FRONT[active.rot].every(filled) || lastKick === 4 ? "full" : "mini";
}

function pull(game: Game): [Game, Kind] {
  const [kind, ...queue] = game.queue;
  // GameSchema's minItems: the queue always holds the next pieces.
  if (kind === undefined) throw new Error("the piece queue is empty");
  if (queue.length >= 7) return [{ ...game, queue }, kind];
  const next = bag(game.rng);
  return [{ ...game, queue: [...queue, ...next.bag], rng: next.rng }, kind];
}

function spawn(game: Game, kind: Kind): Game {
  const piece: Piece = { kind, rot: 0, x: kind === "O" ? 4 : 3, y: HIDDEN - 2 };
  const reset = { ...game, gravityMs: 0, lockMs: null, resets: 0, lastKick: null };
  // Block out: the new piece overlaps the stack.
  if (!fits(game.board, piece)) return { ...reset, active: piece, lowest: piece.y, over: true };
  // The Guideline drops a new piece one row at once, so its flat side shows on the top visible row.
  const dropped = fits(game.board, { ...piece, y: piece.y + 1 }) ? { ...piece, y: piece.y + 1 } : piece;
  return afterMove({ ...reset, lowest: 0 }, dropped, false);
}

function fits(board: string[], piece: Piece): boolean {
  return cells(piece).every(([x, y]) => free(board, x, y));
}

function free(board: string[], x: number, y: number): boolean {
  // Out of the board, a row or a column reads as undefined.
  return board[y]?.[x] === ".";
}

function bag(rng: number): { bag: [Kind, ...Kind[]]; rng: number } {
  const kinds: [Kind, ...Kind[]] = [...KINDS];
  let state = rng;
  for (let i = kinds.length - 1; i > 0; i--) {
    const roll = mulberry32(state);
    state = roll.state;
    const j = Math.floor(roll.value * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j]!, kinds[i]!];
  }
  return { bag: kinds, rng: state };
}

function mulberry32(state: number): { value: number; state: number } {
  const next = (state + 0x6d2b79f5) >>> 0;
  let t = next;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, state: next };
}
