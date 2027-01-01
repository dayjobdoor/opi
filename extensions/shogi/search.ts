// The computer player: iterative deepening alpha-beta over a hand-written evaluation. It runs in pi's own thread, because
// pi can be a compiled binary or run on Node, where a worker cannot load this file; the upper part of the tree is a
// generator that pauses every few milliseconds, so keys, music and the screen go on while it thinks.
import { perpetual, type Seen } from "./game.ts";
import {
  BISHOP,
  baseType,
  dropped,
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
  type Position,
  Position as Board,
  PROMOTED,
  promotes,
  ROOK,
  SENTE,
  SILVER,
  SIZE,
  type Side,
  SLIDE_OFFSETS,
  SQUARES,
  STEP_OFFSETS,
  STRIDE,
  WALL,
  fileOf,
  rankOf,
} from "./position.ts";

export interface Thought {
  move: Move;
  /** For the side to move, in hundredths of a pawn; beyond ±MATE_SCORE a forced mate. */
  score: number;
  depth: number;
}

const MATE = 30_000;
const MATE_SCORE = MATE - 500;
const INFINITE = 32_000;

const LEVELS = [
  // `noise` is how far, in hundredths of a pawn, each move may be misjudged: what makes a weak player human.
  { depth: 1, ms: 500, noise: 190 },
  { depth: 2, ms: 1000, noise: 90 },
  { depth: 8, ms: 1500, noise: 0 },
  { depth: 32, ms: 2500, noise: 0 },
  { depth: 32, ms: 8000, noise: 0 },
] as const;

// ── Evaluation ─────────────────────────────────────────────────────────────────────────────────────────────────────

const VALUE = new Int32Array(16);
/** In hand, where it can land anywhere and be taken nowhere. */
const HELD = new Int32Array(16);
for (const [type, value, held, promoted] of [
  [PAWN, 100, 92, 427],
  [LANCE, 240, 274, 388],
  [KNIGHT, 260, 300, 373],
  [SILVER, 412, 472, 390],
  [GOLD, 468, 560, 0],
  [BISHOP, 647, 770, 947],
  [ROOK, 772, 990, 1150],
] as const) {
  VALUE[type] = value;
  HELD[type] = held;
  if (promoted) VALUE[type + PROMOTED] = promoted;
}

/** What taking a piece swings: it leaves one side and joins the other's hand. */
const SWING = VALUE.map((value, type) => value + HELD[baseType(type)]!);

const NEAR_ENEMY = [0, 62, 44, 20, 7, 0, 0, 0, 0];
const NEAR_OWN = [0, 38, 24, 7, 0, 0, 0, 0, 0];
const DISTANCE = new Uint8Array(SIZE * SIZE);
for (const a of SQUARES) for (const b of SQUARES) DISTANCE[a * SIZE + b] = Math.max(Math.abs(fileOf(a) - fileOf(b)), Math.abs(rankOf(a) - rankOf(b)));

const KING_OUT = [0, 280, 300, 260, 130, 40, -20, -45];
/** Where each piece likes to stand, by piece (with its side) and square; for gote the board turned round. */
const PLACE = new Int16Array(32 * SIZE);
for (const sq of SQUARES) {
  const [file, rank] = [fileOf(sq), rankOf(sq)];
  const edge = Math.abs(file - 5);
  const place = new Int16Array(16);
  place[PAWN] = (7 - rank) * 6 + (rank <= 4 ? 10 : 0) + (file === 2 ? 4 : 0);
  place[KNIGHT] = rank === 9 ? 0 : 14 - edge * 3;
  place[SILVER] = rank === 9 ? -14 : Math.min(9 - rank, 5) * 6 - edge * 2;
  place[GOLD] = rank === 9 ? -4 : 8 - (rank < 6 ? 0 : (8 - rank) * 4) - (edge === 4 ? 12 : 0);
  place[BISHOP] = 12 - edge * 3;
  place[ROOK] = rank <= 3 ? 30 : 0;
  // Home in a corner, out of the middle, and not out in the open, unless it gets all the way to the enemy's camp.
  place[KING] = rank >= 8 ? edge * 18 - (edge === 0 ? 20 : 0) + (edge === 4 ? -54 : 0) + (edge >= 3 ? 30 : 0) - (rank === 9 ? 40 : 15) : KING_OUT[rank]!;
  for (let type = 1; type < 16; type++) {
    PLACE[type * SIZE + sq] = place[type]!;
    PLACE[(type | 16) * SIZE + (SIZE - 1 - sq)] = place[type]!;
  }
}
/** What a side loses by its king's surroundings and by pieces left to be taken. Fitted to the results of 5,000 of its own games. */
const ATTACKED_AGAIN = 165; // each attack after the first on a square next to the king
const ATTACKED_OPEN = 95; // such a square with no other piece of its own to guard it
const DROPS_OPEN = 6; // the same, by what the enemy holds to drop there
const DROPS_HEAD = 29; // the same for the square in front of the king, where drops mate; half when it is guarded
const SHUT_IN = 95; // no square left to run to
const MAJOR_NEAR = 87; // an enemy rook or bishop within two squares
const TEMPO = 15;
/** A held piece's worth in an attack on the king. */
const DROPS = new Uint8Array(8);
[DROPS[LANCE], DROPS[KNIGHT], DROPS[SILVER], DROPS[GOLD], DROPS[BISHOP], DROPS[ROOK]] = [2, 2, 4, 5, 4, 6];
const AROUND = STEP_OFFSETS[KING]!;

// Filled anew by every evaluation: how many pieces other than kings reach a square, and the least valuable of them.
const REACHED = [new Uint8Array(SIZE), new Uint8Array(SIZE)] as const;
const CHEAPEST = [new Int16Array(SIZE), new Int16Array(SIZE)] as const;

/** The position's worth for the side to move. */
function evaluate(position: Position, taste: Int16Array): number {
  const { board, kings, hands } = position;
  REACHED[SENTE].fill(0);
  REACHED[GOTE].fill(0);
  CHEAPEST[SENTE].fill(MATE);
  CHEAPEST[GOTE].fill(MATE);
  let score = 0;
  // Counted loops and single assignments here and below: this runs for every position looked at.
  for (let i = 0; i < 81; i++) {
    const sq = SQUARES[i]!;
    const piece = board[sq]!;
    if (piece === 0) continue;
    const side = (piece >> 4) as Side;
    const type = piece & 15;
    const at = piece * SIZE + sq;
    let worth = VALUE[type]! + PLACE[at]! + taste[at]!;
    if (type !== KING) {
      const reached = REACHED[side];
      const cheapest = CHEAPEST[side];
      const value = VALUE[type]!;
      const steps = STEP_OFFSETS[piece]!;
      for (let j = 0; j < steps.length; j++) {
        const to = sq + steps[j]!;
        reached[to]!++;
        if (value < cheapest[to]!) cheapest[to] = value;
      }
      const slides = SLIDE_OFFSETS[piece]!;
      for (let j = 0; j < slides.length; j++) {
        const step = slides[j]!;
        for (let to = sq + step; ; to += step) {
          reached[to]!++;
          if (value < cheapest[to]!) cheapest[to] = value;
          if (board[to] !== 0) break;
          if (type !== LANCE) worth += 4;
        }
      }
      if (type !== PAWN) {
        const enemy = kings[1 - side]!;
        const own = kings[side]!;
        if (enemy) worth += NEAR_ENEMY[DISTANCE[sq * SIZE + enemy]!]!;
        if (own && (type === GOLD || type === SILVER)) worth += NEAR_OWN[DISTANCE[sq * SIZE + own]!]!;
      }
    }
    score += side === SENTE ? worth : -worth;
  }
  for (let type = PAWN; type < KING; type++) score += (hands[SENTE][type]! - hands[GOTE][type]!) * HELD[type]!;
  score += danger(position, GOTE) - danger(position, SENTE);
  return (position.side === SENTE ? score : -score) + TEMPO;
}

/** What `side` stands to lose, once every piece's reach is known. */
function danger({ board, kings, hands, side: toMove }: Position, side: Side): number {
  const other = opponent(side);
  const reached = REACHED[other];
  const guarded = REACHED[side];
  const cheapest = CHEAPEST[other];
  const king = kings[side];
  let loss = 0;
  if (king) {
    let drops = 0;
    let ways = 0;
    for (let type = LANCE; type < KING; type++) drops += hands[other][type]! * DROPS[type]!;
    for (let i = 0; i < 8; i++) {
      const to = king + AROUND[i]!;
      const piece = board[to]!;
      if (piece === WALL) continue;
      const attacks = reached[to]!;
      if (attacks === 0) {
        if (piece === 0 || piece >> 4 !== side) ways++;
        continue;
      }
      loss += (attacks - 1) * ATTACKED_AGAIN;
      if (guarded[to] === 0) loss += ATTACKED_OPEN + drops * DROPS_OPEN;
    }
    if (ways === 0) loss += SHUT_IN;
    const front = king + (side === SENTE ? -STRIDE : STRIDE);
    if (board[front] !== WALL && reached[front]) loss += (drops * DROPS_HEAD) >> (guarded[front] ? 1 : 0);
  }
  let hanging = 0;
  for (let i = 0; i < 81; i++) {
    const sq = SQUARES[i]!;
    const piece = board[sq]!;
    if (piece === 0) continue;
    const type = piece & 15;
    if (type === KING) continue;
    if (piece >> 4 !== side) {
      if (king && (type === BISHOP || type >= BISHOP + PROMOTED || type === ROOK) && DISTANCE[sq * SIZE + king]! <= 2) loss += MAJOR_NEAR;
    } else if (reached[sq]) {
      const value = VALUE[type]!;
      if (guarded[sq] === 0 && !(king && DISTANCE[sq * SIZE + king]! === 1)) hanging += value >> 1;
      else if (cheapest[sq]! < value) hanging += value - cheapest[sq]!;
    }
  }
  // Worse when the other side is to move and may take.
  return loss + (toMove === side ? (hanging * 3) >> 3 : hanging);
}

// ── Search ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const TABLE = 1 << 20;
/** Evaluations kept, by position. */
const JUDGED = 1 << 17;
const EXACT = 0;
const LOWER = 1;
const UPPER = 2;
/** Moves examined between pauses: a few milliseconds. */
const SLICE = 1500;
const MAX_PLY = 80;

/** How much shallower a late move is searched, by depth and by how many were tried before it. */
const LATE = new Uint8Array(64 * 64);
for (let depth = 1; depth < 64; depth++) for (let tried = 1; tried < 64; tried++) LATE[depth * 64 + tried] = Math.floor(0.4 + (Math.log(depth) * Math.log(tried)) / 1.9);

/** Squares numbered 0-80, and a move seen as the piece it moves and where to: how its past success is remembered. */
const INDEX = new Uint8Array(SIZE);
SQUARES.forEach((sq, i) => (INDEX[sq] = i));
const MOVED = 16 * 81;
const LEARNT = 1 << 14;

/** What one search leaves for the next: a game's next position is one this one has already looked into. */
export class Memory {
  // The transposition table, one entry per slot, the newest kept.
  readonly keyLo = new Int32Array(TABLE);
  readonly keyHi = new Int32Array(TABLE);
  readonly moves = new Int32Array(TABLE);
  readonly scores = new Int16Array(TABLE);
  readonly info = new Uint8Array(TABLE); // depth << 2 | bound; 0 is empty
  /** Past success of a quiet move: by itself for each side, and as an answer to, or a follow-up of, the moves before it. */
  readonly history = new Int16Array(2 * MOVED);
  readonly sequels = new Int16Array(MOVED * MOVED);
}

export class Search {
  best: Thought | undefined;
  nodes = 0;
  /** The move that was best has just turned out much worse, and what to play instead is not known yet. */
  shaken = false;
  #rested = 0;
  readonly #position: Position;
  readonly #seen: Seen[];
  readonly #taste: Int16Array;
  readonly #random: () => number;
  readonly #keyLo: Int32Array;
  readonly #keyHi: Int32Array;
  readonly #moves: Int32Array;
  readonly #scores: Int16Array;
  readonly #info: Uint8Array;
  readonly #history: Int16Array;
  readonly #sequels: Int16Array;
  readonly #killers = new Int32Array(MAX_PLY * 2 + 4);
  /** What was played at each ply, offset by two so that the root can look back; 0 for nothing. */
  readonly #line = new Int32Array(MAX_PLY + 4);
  readonly #standing = new Int32Array(MAX_PLY + 4);
  readonly #judgedLo = new Int32Array(JUDGED);
  readonly #judgedHi = new Int32Array(JUDGED);
  readonly #judgements = new Int32Array(JUDGED);

  /** `seen` is the game so far, the position to think about last. */
  constructor({ position, seen, random = Math.random, memory = new Memory() }: { position: Position; seen: readonly Seen[]; random?: () => number; memory?: Memory }) {
    // Copied out so that the search reads them without a detour.
    ({ keyLo: this.#keyLo, keyHi: this.#keyHi, moves: this.#moves, scores: this.#scores, info: this.#info, history: this.#history, sequels: this.#sequels } = memory);
    this.#position = new Board(position.toSfen());
    this.#seen = [...seen];
    this.#random = random;
    // In the opening a taste of its own for every square, so that it does not play the same game each time.
    const strength = seen.length < 24 ? 5 : 0;
    this.#taste = Int16Array.from({ length: 32 * SIZE }, () => Math.round((random() * 2 - 1) * strength));
  }

  /** Thinks deeper and deeper, pausing every few milliseconds; `best` holds the answer so far. Stop by not going on. */
  *run({ depth: limit, noise }: { depth: number; noise: number }): Generator<void> {
    const position = this.#position;
    const legal = position.legalMoves();
    const moves = legal.filter((move) => !this.#losesByRepeating(move));
    let order = moves.length ? moves : legal;
    if (order.length === 0) return;
    this.best = { move: order[0]!, score: 0, depth: 0 };
    // The only move needs no thought, just a look at where it leads.
    const deepest = order.length === 1 ? Math.min(limit, 3) : limit;
    const misjudged = new Map(order.map((move) => [move, Math.round((this.#random() * 2 - 1) * noise)]));
    for (let depth = 1; depth <= deepest; depth++) {
      const expected = this.best.score;
      const scored: { move: Move; score: number }[] = [];
      let alpha = -INFINITE;
      for (const move of order) {
        this.#enter(move);
        let score: number;
        if (noise || scored.length === 0) score = -(yield* this.#search(depth - 1, -INFINITE, noise ? INFINITE : -alpha, 1, true));
        else {
          score = -(yield* this.#search(depth - 1, -alpha - 1, -alpha, 1, true));
          if (score > alpha) score = -(yield* this.#search(depth - 1, -INFINITE, -alpha, 1, true));
        }
        this.#leave(move);
        // A mate is seen even by the weak; everything else they may misjudge.
        // Nor a repetition by checks, scored just below a mate: misjudged, it would read as one.
        if (Math.abs(score) < MATE_SCORE - 1) score += misjudged.get(move)!;
        scored.push({ move, score });
        if (score > alpha) {
          alpha = score;
          // The first move of a new depth is the last depth's best, so an unfinished depth still answers at least as well.
          this.best = { move, score, depth };
          this.shaken = depth > 1 && score < expected - 80;
        }
      }
      this.shaken = false;
      if (Math.abs(alpha) >= MATE_SCORE) return;
      // Later moves have only a bound, so the best moves to the front and the rest keep their order.
      const { move: first } = this.best;
      order = [first, ...order.filter((move) => move !== first)];
    }
  }

  #losesByRepeating(move: Move): boolean {
    this.#enter(move);
    const score = this.#repeated();
    this.#leave(move);
    return score !== undefined && score > 0;
  }

  #enter(move: Move): void {
    this.#line[2] = this.#moved(move);
    this.#position.make(move);
    this.#seen.push({ lo: this.#position.lo, hi: this.#position.hi, check: this.#position.inCheck() });
  }

  #leave(move: Move): void {
    this.#seen.pop();
    this.#position.unmake(move);
  }

  /** The score of a position that came up before: a draw, or lost for whoever forced it with checks. */
  #repeated(): number | undefined {
    const seen = this.#seen;
    const { lo, hi } = seen.at(-1)!;
    for (let i = seen.length - 5; i >= 0; i -= 2) {
      if (seen[i]!.lo !== lo || seen[i]!.hi !== hi) continue;
      const checker = perpetual(seen, i);
      return checker === "other" ? MATE_SCORE - 1 : checker === "mover" ? 1 - MATE_SCORE : 0;
    }
    return undefined;
  }

  *#search(depth: number, alpha: number, beta: number, ply: number, canSkip: boolean): Generator<void, number> {
    if (this.nodes - this.#rested > SLICE) {
      this.#rested = this.nodes;
      yield;
    }
    this.nodes++;
    const repeated = this.#repeated();
    if (repeated !== undefined) return repeated;
    const position = this.#position;
    const { check } = this.#seen.at(-1)!;
    if (check && ply < MAX_PLY / 2) depth++;
    if (depth <= 0 || ply >= MAX_PLY) return this.#quiesce(alpha, beta, ply, 0);

    const slot = position.lo & (TABLE - 1);
    const known = this.#info[slot] !== 0 && this.#keyLo[slot] === position.lo && this.#keyHi[slot] === position.hi;
    const hint = known ? this.#moves[slot]! : 0;
    const open = beta - alpha > 1;
    if (known && !open && this.#info[slot]! >> 2 >= depth) {
      const bound = this.#info[slot]! & 3;
      const stored = fromTable(this.#scores[slot]!, ply);
      if (bound === EXACT || (bound === LOWER && stored >= beta) || (bound === UPPER && stored <= alpha)) return stored;
    }

    const standing = check ? -INFINITE : this.#judge();
    this.#standing[ply + 2] = standing;
    const improving = !check && standing > this.#standing[ply]!;
    if (!check && !open && Math.abs(beta) < MATE_SCORE) {
      // So far ahead that the few moves left will not change it.
      if (depth <= 6 && standing - 120 * depth + (improving ? 60 : 0) >= beta) return standing;
      // Good enough even after passing the turn: no need to look closely.
      if (canSkip && depth >= 2 && standing >= beta) {
        const less = 3 + (depth >> 2) + Math.min(3, Math.floor((standing - beta) / 200));
        position.skip();
        this.#seen.push({ lo: position.lo, hi: position.hi, check: false });
        this.#line[ply + 2] = 0;
        const score = -(yield* this.#search(depth - less, -beta, 1 - beta, ply + 1, false));
        this.#seen.pop();
        position.skip();
        if (score >= beta && score < MATE_SCORE) return score;
      }
    }
    // Nothing known about it: a shallower look will find a move to start with next time.
    if (!hint && depth >= 4) depth--;

    const before = alpha;
    const enemy = position.kings[1 - position.side]!;
    const moves = position.pseudoMoves({ useful: true });
    const scores = this.#rate(moves, hint, ply);
    let best = -INFINITE;
    let bestMove = 0;
    let played = 0;
    let late = 0;
    for (let i = 0; i < moves.length; i++) {
      const move = next(moves, scores, i);
      const to = moveTo(move);
      const quiet = position.board[to] === 0 && !promotes(move);
      if (best > -MATE_SCORE && !check) {
        // Near the king even a quiet move can mate.
        if (quiet && DISTANCE[to * SIZE + enemy]! > 2) {
          if (depth <= 6 && late >= 5 + depth * depth * (improving ? 2 : 1)) continue;
          if (depth <= 6 && standing + 130 + 120 * depth <= alpha) continue;
        }
        if (depth <= 7 && this.#exchange(move) < (quiet ? -50 : -130) * depth) continue;
      }
      const moved = this.#moved(move);
      const past = quiet ? scores[i]! : 0;
      position.make(move);
      if (position.broke(move)) {
        position.unmake(move);
        continue;
      }
      const checks = position.inCheck();
      this.#seen.push({ lo: position.lo, hi: position.hi, check: checks });
      this.#line[ply + 2] = moved;
      played++;
      if (quiet) late++;
      let score: number;
      if (played === 1) score = -(yield* this.#search(depth - 1, -beta, -alpha, ply + 1, true));
      else {
        // Late quiet moves rarely matter: a shallower look first, the full one when it surprises.
        let less = 0;
        if (quiet && depth >= 2 && played > 2 && move !== hint) {
          less = LATE[Math.min(depth, 63) * 64 + Math.min(played, 63)]! + (improving ? 0 : 1) - (open ? 1 : 0) - (checks || check ? 1 : 0);
          if (past < 1 << 20) less -= Math.trunc(past / 8000);
          less = Math.max(0, Math.min(less, depth - 1));
        }
        score = -(yield* this.#search(depth - 1 - less, -alpha - 1, -alpha, ply + 1, true));
        if (less && score > alpha) score = -(yield* this.#search(depth - 1, -alpha - 1, -alpha, ply + 1, true));
        if (score > alpha && score < beta) score = -(yield* this.#search(depth - 1, -beta, -alpha, ply + 1, true));
      }
      this.#leave(move);
      if (score <= best) continue;
      best = score;
      if (score <= alpha) continue;
      bestMove = move;
      alpha = score;
      if (alpha < beta) continue;
      if (quiet) this.#reward(moves, i, depth, ply);
      break;
    }
    if (played === 0) return ply - MATE;
    this.#keyLo[slot] = position.lo;
    this.#keyHi[slot] = position.hi;
    this.#moves[slot] = bestMove || hint;
    this.#scores[slot] = toTable(best, ply);
    this.#info[slot] = (Math.min(depth, 60) << 2) | (best >= beta ? LOWER : best > before ? EXACT : UPPER);
    return best;
  }

  /** Plays out captures and promotions until the dust settles, so no exchange is judged halfway. */
  #quiesce(alpha: number, beta: number, ply: number, deep: number): number {
    const position = this.#position;
    const check = deep < 3 && position.inCheck();
    let best = -INFINITE;
    if (!check) {
      best = this.#judge();
      if (best >= beta || deep >= 8 || ply >= MAX_PLY) return best;
      if (best > alpha) alpha = best;
    }
    const standing = best;
    const moves = position.pseudoMoves({ captures: !check, useful: true });
    const scores = this.#rate(moves, 0, ply);
    let played = 0;
    for (let i = 0; i < moves.length; i++) {
      const move = next(moves, scores, i);
      const taken = position.board[moveTo(move)]! & 15;
      if (!check) {
        if (standing + SWING[taken]! + (promotes(move) ? 420 : 0) + 120 <= alpha) continue;
        if (this.#exchange(move) < 0) continue;
      }
      position.make(move);
      if (!position.broke(move)) {
        this.nodes++;
        played++;
        const score = -this.#quiesce(-beta, -alpha, ply + 1, deep + 1);
        if (score > best) best = score;
        if (score > alpha) alpha = score;
      }
      position.unmake(move);
      if (alpha >= beta) return best;
    }
    return check && played === 0 ? ply - MATE : best;
  }

  #judge(): number {
    const position = this.#position;
    const slot = position.lo & (JUDGED - 1);
    if (this.#judgedLo[slot] === position.lo && this.#judgedHi[slot] === position.hi) return this.#judgements[slot]!;
    this.#judgedLo[slot] = position.lo;
    this.#judgedHi[slot] = position.hi;
    return (this.#judgements[slot] = evaluate(position, this.#taste));
  }

  /** What a move wins or loses once every capture that pays on its square has been made. */
  #exchange(move: Move): number {
    const { board, side } = this.#position;
    const from = moveFrom(move);
    const to = moveTo(move);
    const piece = board[from]!;
    const mine = from ? piece & 15 : dropped(move);
    const stands = promotes(move) ? mine + PROMOTED : mine;
    if (from) board[from] = 0;
    const score = SWING[board[to]! & 15]! + VALUE[stands]! - VALUE[mine]! - this.#retake(to, 1 - side, stands);
    if (from) board[from] = piece;
    return score;
  }

  /** The most `by` can win by taking the piece of type `standing` on `to`, or 0 by leaving it. */
  #retake(to: number, by: number, standing: number): number {
    const { board } = this.#position;
    const from = this.#position.cheapestAttacker(to, by as 0 | 1);
    if (from === 0) return 0;
    const piece = board[from]!;
    board[from] = 0;
    const won = (standing === KING ? MATE : SWING[standing]!) - this.#retake(to, 1 - by, piece & 15);
    board[from] = piece;
    return Math.max(0, won);
  }

  #moved(move: Move): number {
    const from = moveFrom(move);
    return (from ? this.#position.board[from]! & 15 : dropped(move)) * 81 + INDEX[moveTo(move)]!;
  }

  /** Which move to try first: the table's, then captures and promotions, killers, and quiet moves by past success. */
  #rate(moves: Move[], hint: Move, ply: number): Int32Array {
    const { board, side } = this.#position;
    const scores = new Int32Array(moves.length);
    const one = this.#killers[ply * 2]!;
    const two = this.#killers[ply * 2 + 1]!;
    const answer = this.#line[ply + 1]! * MOVED;
    const sequel = this.#line[ply]! * MOVED;
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i]!;
      const taken = board[moveTo(move)]! & 15;
      const moved = this.#moved(move);
      if (move === hint) scores[i] = 1 << 30;
      else if (taken || promotes(move)) scores[i] = (1 << 24) + SWING[taken]! * 16 - VALUE[Math.floor(moved / 81)]! + (promotes(move) ? 3000 : 0);
      else if (move === one || move === two) scores[i] = 1 << 23;
      else scores[i] = this.#history[side * MOVED + moved]! + this.#sequels[answer + moved]! + this.#sequels[sequel + moved]!;
    }
    return scores;
  }

  /** The quiet move at `i` was good enough, those tried before it were not. */
  #reward(moves: Move[], i: number, depth: number, ply: number): void {
    const { board, side } = this.#position;
    const good = moves[i]!;
    if (this.#killers[ply * 2] !== good) {
      this.#killers[ply * 2 + 1] = this.#killers[ply * 2]!;
      this.#killers[ply * 2] = good;
    }
    const step = Math.min(depth * depth * 16 + 32 * depth, 2000);
    const learn = (table: Int16Array, at: number, by: number) => (table[at]! += by - Math.trunc((table[at]! * step) / LEARNT));
    for (let j = 0; j <= i; j++) {
      const move = moves[j]!;
      if (board[moveTo(move)] !== 0 || promotes(move)) continue;
      const moved = this.#moved(move);
      const by = j === i ? step : -step;
      learn(this.#history, side * MOVED + moved, by);
      if (this.#line[ply + 1]) learn(this.#sequels, this.#line[ply + 1]! * MOVED + moved, by);
      if (this.#line[ply]) learn(this.#sequels, this.#line[ply]! * MOVED + moved, by);
    }
  }
}

/** The best move not yet tried, brought to place `i`: most nodes stop after a few, so a full sort would be wasted. */
function next(moves: Move[], scores: Int32Array, i: number): Move {
  let top = i;
  for (let j = i + 1; j < moves.length; j++) if (scores[j]! > scores[top]!) top = j;
  const move = moves[top]!;
  if (top !== i) {
    moves[top] = moves[i]!;
    moves[i] = move;
    const score = scores[top]!;
    scores[top] = scores[i]!;
    scores[i] = score;
  }
  return move;
}

// Mates are counted from the root while searching and from the position in the table, where other paths find them.
const toTable = (score: number, ply: number): number => (score >= MATE_SCORE ? score + ply : score <= -MATE_SCORE ? score - ply : score);
const fromTable = (score: number, ply: number): number => (score >= MATE_SCORE ? score - ply : score <= -MATE_SCORE ? score + ply : score);

/** Moves until mate, both sides' counted, for a score that is one: 1 for a mate with the next move. */
export function pliesToMate(score: number): number | undefined {
  return Math.abs(score) >= MATE_SCORE ? MATE - Math.abs(score) : undefined;
}

/** Made with the first thought, so that a pi where nobody plays shogi does without it. */
let memory: Memory | undefined;

/** The level's move for a position; undefined once `signal` aborts or when there is none. */
export async function think({
  position,
  seen,
  level,
  signal,
  random,
}: {
  position: Position;
  seen: readonly Seen[];
  level: number;
  signal?: AbortSignal;
  random?: () => number;
}): Promise<Thought | undefined> {
  const { depth, ms, noise } = LEVELS[level - 1]!;
  const search = new Search({ position, seen, random, memory: (memory ??= new Memory()) });
  const run = search.run({ depth, noise });
  const end = performance.now() + ms;
  for (;;) {
    const slice = performance.now();
    while (performance.now() - slice < 8) if (run.next().done) return search.best;
    if (performance.now() >= (search.shaken ? end + ms : end)) return search.best;
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (signal?.aborted) return undefined;
  }
}
