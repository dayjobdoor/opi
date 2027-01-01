// A shogi position that is played and taken back in place: the rules, and the ground the computer searches on.
// Squares live on an 11×13 board whose rim is WALL, so no step, slide or knight's jump needs a bounds check.

export type Side = 0 | 1; // 0 = sente (▲, moves up the board), 1 = gote (△)
export const SENTE = 0;
export const GOTE = 1;
export const opponent = (side: Side): Side => (1 - side) as Side;

/** Piece types; a promoted piece is its type + PROMOTED. On the board gote's carry bit 16. */
export const [PAWN, LANCE, KNIGHT, SILVER, GOLD, BISHOP, ROOK, KING] = [1, 2, 3, 4, 5, 6, 7, 8] as const;
export const PROMOTED = 8;

export const WALL = 64;
export const HAND_TYPES = [ROOK, BISHOP, GOLD, SILVER, KNIGHT, LANCE, PAWN] as const;

export const STRIDE = 11;
export const SIZE = STRIDE * 13;

/** `file` 1-9 counts from the right as shogi does, `rank` 1-9 from gote's side. */
export const square = (file: number, rank: number): number => (rank + 1) * STRIDE + 10 - file;
export const fileOf = (sq: number): number => 10 - (sq % STRIDE);
export const rankOf = (sq: number): number => Math.floor(sq / STRIDE) - 1;
export const SQUARES: readonly number[] = Array.from({ length: 81 }, (_, i) => square(9 - (i % 9), Math.floor(i / 9) + 1));

export const typeOf = (piece: number): number => piece & 15;
export const sideOf = (piece: number): Side => ((piece >> 4) & 1) as Side;
export const baseType = (type: number): number => (type > KING ? type - PROMOTED : type);
export const pieceOf = (type: number, side: Side): number => type | (side << 4);
const canPromote = (type: number): boolean => type < KING && type !== GOLD;

/** A move in one number: to (8 bits), from (8 bits, 0 for a drop), promotes (1 bit), the type dropped (3 bits). */
export type Move = number;
export const moveTo = (move: Move): number => move & 255;
export const moveFrom = (move: Move): number => (move >> 8) & 255;
const PROMOTES = 0x10000;
export const promotes = (move: Move): boolean => (move & PROMOTES) !== 0;
export const dropped = (move: Move): number => (move >> 17) & 7;
const boardMove = (from: number, to: number): Move => to | (from << 8);
const dropMove = (type: number, to: number): Move => to | (type << 17);

// Directions clockwise from straight ahead, as sente sees them; gote's are half a turn away.
const DIRECTIONS = [-STRIDE, -STRIDE + 1, 1, STRIDE + 1, STRIDE, STRIDE - 1, -1, -STRIDE - 1];
const [N, NE, E, SE, S, SW, W, NW] = [1, 2, 4, 8, 16, 32, 64, 128];
const ORTHOGONAL = N! | E! | S! | W!;
const DIAGONAL = NE! | SE! | SW! | NW!;
const GOLD_STEPS = ORTHOGONAL | NE! | NW!;

/** Directions each type steps one square in, and slides in; the knight jumps apart from both. */
const STEPS = new Uint8Array(16);
const SLIDES = new Uint8Array(16);
STEPS[PAWN] = N!;
STEPS[SILVER] = N! | DIAGONAL;
for (const gold of [GOLD, PAWN + PROMOTED, LANCE + PROMOTED, KNIGHT + PROMOTED, SILVER + PROMOTED]) STEPS[gold] = GOLD_STEPS;
STEPS[KING] = ORTHOGONAL | DIAGONAL;
STEPS[BISHOP + PROMOTED] = ORTHOGONAL;
STEPS[ROOK + PROMOTED] = DIAGONAL;
SLIDES[LANCE] = N!;
SLIDES[BISHOP] = SLIDES[BISHOP + PROMOTED] = DIAGONAL;
SLIDES[ROOK] = SLIDES[ROOK + PROMOTED] = ORTHOGONAL;
/** The order in which to give pieces up, by type. */
const COST = new Uint8Array(16);
[PAWN, LANCE, KNIGHT, PAWN + PROMOTED, LANCE + PROMOTED, KNIGHT + PROMOTED, SILVER, SILVER + PROMOTED, GOLD, BISHOP, ROOK, BISHOP + PROMOTED, ROOK + PROMOTED, KING].forEach((type, i) => (COST[type] = i));
const JUMPS = [-2 * STRIDE - 1, -2 * STRIDE + 1];

/** How far each piece, with its side, steps and slides, as distances on the board; the knight's jumps are steps here. */
const offsets = (bits: Uint8Array, piece: number): number[] => DIRECTIONS.flatMap((step, d) => (bits[piece & 15]! & (1 << d) ? [piece >> 4 ? -step : step] : []));
export const STEP_OFFSETS = Array.from({ length: 32 }, (_, piece) => ((piece & 15) === KNIGHT ? JUMPS.map((jump) => (piece >> 4 ? -jump : jump)) : offsets(STEPS, piece)));
export const SLIDE_OFFSETS = Array.from({ length: 32 }, (_, piece) => offsets(SLIDES, piece));

// Zobrist keys: two 32-bit halves, from a fixed seed so a position hashes the same in every run.
const KEYS = (() => {
  let state = 0x9e3779b9;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return t ^ (t >>> 14);
  };
  const fill = (length: number) => Int32Array.from({ length }, next);
  // Hands: one key per side, type and count held (at most 18 pawns).
  return { board: [fill(SIZE * 32), fill(SIZE * 32)], hand: [fill(2 * 8 * 19), fill(2 * 8 * 19)], side: fill(2) } as const;
})();

export const LETTERS = ".PLNSGBRK";
export const HIRATE = "lnsgkgsnl/1r5b1/ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL b - 1";

export class Position {
  readonly board = new Uint8Array(SIZE).fill(WALL);
  readonly hands: readonly [Uint8Array, Uint8Array] = [new Uint8Array(8), new Uint8Array(8)];
  readonly kings: [number, number] = [0, 0];
  side: Side = SENTE;
  /** Zobrist hash in two halves: the board, both hands and the side to move. */
  lo = 0;
  hi = 0;
  readonly #undo: number[] = [];

  /** From SFEN, the notation every shogi program speaks. Throws on one that is not a position. */
  constructor(sfen = HIRATE) {
    const [rows = "", turn = "", hand = ""] = sfen.trim().split(/\s+/);
    for (const sq of SQUARES) this.board[sq] = 0;
    const ranks = rows.split("/");
    if (ranks.length !== 9 || (turn !== "b" && turn !== "w")) throw new Error(`not a shogi position: ${sfen}`);
    ranks.forEach((row, y) => {
      let file = 9;
      for (const [, promoted, letter = ""] of row.matchAll(/(\+?)(.)/g)) {
        if (/[1-9]/.test(letter)) {
          file -= Number(letter);
          continue;
        }
        const type = LETTERS.indexOf(letter.toUpperCase());
        if (type < 1 || file < 1 || (promoted && !canPromote(type))) throw new Error(`not a shogi position: ${sfen}`);
        this.#put(square(file, y + 1), pieceOf(promoted ? type + PROMOTED : type, letter === letter.toUpperCase() ? SENTE : GOTE));
        file--;
      }
      if (file !== 0) throw new Error(`not a shogi position: ${sfen}`);
    });
    for (const [, count, letter = ""] of hand.replace("-", "").matchAll(/(\d*)(\D)/g)) {
      const type = LETTERS.indexOf(letter.toUpperCase());
      if (type < 1 || type === KING) throw new Error(`not a shogi position: ${sfen}`);
      this.#hold(letter === letter.toUpperCase() ? SENTE : GOTE, type, Number(count || 1));
    }
    if (turn === "w") this.#pass();
  }

  toSfen(): string {
    const letter = (piece: number) => {
      const type = typeOf(piece);
      const base = LETTERS[baseType(type)]!;
      return (type > KING ? "+" : "") + (sideOf(piece) === SENTE ? base : base.toLowerCase());
    };
    const rows = Array.from({ length: 9 }, (_, y) =>
      SQUARES.slice(y * 9, y * 9 + 9)
        .map((sq) => (this.board[sq] ? letter(this.board[sq]!) : "1"))
        .join("")
        .replace(/1+/g, (gap) => String(gap.length)),
    );
    const held = ([SENTE, GOTE] as const)
      .flatMap((side) => HAND_TYPES.map((type) => ({ n: this.hands[side][type]!, piece: letter(pieceOf(type, side)) })))
      .map(({ n, piece }) => (n > 1 ? n + piece : n ? piece : ""))
      .join("");
    return `${rows.join("/")} ${this.side === SENTE ? "b" : "w"} ${held || "-"}`;
  }

  #put(sq: number, piece: number): void {
    const old = this.board[sq]!;
    if (old) this.#hash(KEYS.board, sq * 32 + old);
    if (piece) this.#hash(KEYS.board, sq * 32 + piece);
    this.board[sq] = piece;
    if (typeOf(piece) === KING) this.kings[sideOf(piece)] = sq;
  }

  #hold(side: Side, type: number, change: number): void {
    const slot = (side * 8 + type) * 19;
    const held = this.hands[side][type]!;
    this.#hash(KEYS.hand, slot + held);
    this.#hash(KEYS.hand, slot + held + change);
    this.hands[side][type] = held + change;
  }

  #hash(keys: readonly [Int32Array, Int32Array], index: number): void {
    this.lo ^= keys[0][index]!;
    this.hi ^= keys[1][index]!;
  }

  #pass(): void {
    this.side = opponent(this.side);
    this.lo ^= KEYS.side[0]!;
    this.hi ^= KEYS.side[1]!;
  }

  /** Plays a move without asking whether it is legal; returns the piece taken, 0 for none. */
  make(move: Move): number {
    const from = moveFrom(move);
    const to = moveTo(move);
    const { side } = this;
    const taken = this.board[to]!;
    this.#undo.push(taken);
    if (from === 0) {
      this.#hold(side, dropped(move), -1);
      this.#put(to, pieceOf(dropped(move), side));
    } else {
      const piece = this.board[from]!;
      this.#put(from, 0);
      this.#put(to, promotes(move) ? piece + PROMOTED : piece);
      if (taken) this.#hold(side, baseType(typeOf(taken)), 1);
    }
    this.#pass();
    return taken;
  }

  unmake(move: Move): void {
    this.#pass();
    const from = moveFrom(move);
    const to = moveTo(move);
    const { side } = this;
    const taken = this.#undo.pop()!;
    if (from === 0) {
      this.#put(to, 0);
      this.#hold(side, dropped(move), 1);
      return;
    }
    const piece = this.board[to]!;
    this.#put(to, taken);
    this.#put(from, promotes(move) ? piece - PROMOTED : piece);
    if (taken) this.#hold(side, baseType(typeOf(taken)), -1);
  }

  /** Hands the turn over without a move: only the search does, to see whether the position is good even so. */
  skip(): void {
    this.#pass();
  }

  attacked(sq: number, by: Side): boolean {
    const { board } = this;
    for (let d = 0; d < 8; d++) {
      // An attacker standing in direction d reaches back the other way, which for gote is its own direction d.
      const reach = 1 << (by === SENTE ? (d + 4) & 7 : d);
      const step = DIRECTIONS[d]!;
      let at = sq + step;
      const near = board[at]!;
      if (near === 0) {
        do at += step;
        while (board[at] === 0);
        const far = board[at]!;
        if (far !== WALL && far >> 4 === by && SLIDES[far & 15]! & reach) return true;
      } else if (near !== WALL && near >> 4 === by && (STEPS[near & 15]! | SLIDES[near & 15]!) & reach) return true;
    }
    const knight = pieceOf(KNIGHT, by);
    const back = by === SENTE ? -1 : 1;
    return board[sq + back * JUMPS[0]!] === knight || board[sq + back * JUMPS[1]!] === knight;
  }

  /** Where `by`'s cheapest piece that could take on `sq` stands, or 0; pins are not looked at. */
  cheapestAttacker(sq: number, by: Side): number {
    const { board } = this;
    let found = 0;
    let cost = 99;
    for (let d = 0; d < 8; d++) {
      const step = DIRECTIONS[d]!;
      let at = sq + step;
      const near = board[at] !== 0;
      while (board[at] === 0) at += step;
      const piece = board[at]!;
      if (piece === WALL || piece >> 4 !== by || COST[piece & 15]! >= cost) continue;
      const reach = 1 << (by === SENTE ? (d + 4) & 7 : d);
      if (!((near ? STEPS[piece & 15]! | SLIDES[piece & 15]! : SLIDES[piece & 15]!) & reach)) continue;
      found = at;
      cost = COST[piece & 15]!;
    }
    if (cost <= COST[KNIGHT]!) return found;
    const knight = pieceOf(KNIGHT, by);
    for (let i = 0; i < 2; i++) {
      const at = by === SENTE ? sq - JUMPS[i]! : sq + JUMPS[i]!;
      if (board[at] === knight) return at;
    }
    return found;
  }

  /** The king of `side` stands attacked. A side without a king, as in a problem, never does. */
  inCheck(side: Side = this.side): boolean {
    return this.kings[side] !== 0 && this.attacked(this.kings[side], opponent(side));
  }

  /**
   * Moves that follow how the pieces move, before asking about the own king. `captures` keeps those that take or promote;
   * `useful` leaves out declining to promote a pawn, bishop or rook, which only ever helps to avoid a pawn-drop mate.
   */
  pseudoMoves({ captures = false, useful = false }: { captures?: boolean; useful?: boolean } = {}): Move[] {
    const { board, side } = this;
    const moves: Move[] = [];
    const answers = this.#answers();
    const add = (from: number, to: number, type: number) => {
      if (answers && type !== KING && !answers.includes(to)) return;
      const zone = canPromote(type) && (inCamp(to, side) || inCamp(from, side));
      const target = board[to]!;
      if (captures && target === 0 && !zone) return;
      const move = boardMove(from, to);
      if (zone) moves.push(move | PROMOTES);
      if (stuck(type, to, side)) return;
      if (captures && target === 0) return;
      if (zone && useful && (type === PAWN || type === BISHOP || type === ROOK)) return;
      moves.push(move);
    };
    const free = (to: number) => board[to] === 0 || (board[to] !== WALL && board[to]! >> 4 !== side);
    for (const from of SQUARES) {
      const piece = board[from]!;
      if (piece === 0 || piece >> 4 !== side) continue;
      const type = piece & 15;
      for (const step of STEP_OFFSETS[piece]!) if (free(from + step)) add(from, from + step, type);
      for (const step of SLIDE_OFFSETS[piece]!) {
        let to = from + step;
        for (; board[to] === 0; to += step) add(from, to, type);
        if (free(to)) add(from, to, type);
      }
    }
    if (captures) return moves;
    const hand = this.hands[side];
    const held = HAND_TYPES.filter((type) => hand[type]! > 0);
    if (held.length === 0) return moves;
    // Nifu: a file holds at most one unpromoted pawn of each side.
    let pawnFiles = 0;
    if (hand[PAWN]) for (const sq of SQUARES) if (board[sq] === pieceOf(PAWN, side)) pawnFiles |= 1 << sq % STRIDE;
    for (const to of answers ?? SQUARES) {
      if (board[to] !== 0) continue;
      for (const type of held) {
        if (stuck(type, to, side) || (type === PAWN && pawnFiles & (1 << to % STRIDE))) continue;
        moves.push(dropMove(type, to));
      }
    }
    return moves;
  }

  /** In check, the squares where a piece other than the king can end it: the checker's and those in between; none for two checkers. */
  #answers(): number[] | undefined {
    const { board, side } = this;
    const king = this.kings[side];
    if (king === 0) return undefined;
    let answers: number[] | undefined;
    for (let d = 0; d < 8; d++) {
      const reach = 1 << (side === GOTE ? (d + 4) & 7 : d);
      const step = DIRECTIONS[d]!;
      let at = king + step;
      while (board[at] === 0) at += step;
      const piece = board[at]!;
      if (piece === WALL || piece >> 4 === side) continue;
      if (!((at === king + step ? STEPS[piece & 15]! | SLIDES[piece & 15]! : SLIDES[piece & 15]!) & reach)) continue;
      if (answers) return [];
      answers = [];
      for (let to = king + step; to !== at + step; to += step) answers.push(to);
    }
    for (const jump of JUMPS) {
      const at = king + (side === GOTE ? -jump : jump);
      if (board[at] !== pieceOf(KNIGHT, opponent(side))) continue;
      if (answers) return [];
      answers = [at];
    }
    return answers;
  }

  /** After `move` was made: it left the mover's king attacked, or mated by dropping a pawn. */
  broke(move: Move): boolean {
    const mover = opponent(this.side);
    if (this.inCheck(mover)) return true;
    if (dropped(move) !== PAWN) return false;
    const front = moveTo(move) + (mover === SENTE ? -STRIDE : STRIDE);
    return front === this.kings[this.side] && !this.canMove();
  }

  isLegal(move: Move): boolean {
    this.make(move);
    const broken = this.broke(move);
    this.unmake(move);
    return !broken;
  }

  legalMoves(): Move[] {
    return this.pseudoMoves().filter((move) => this.isLegal(move));
  }

  canMove(): boolean {
    return this.pseudoMoves().some((move) => this.isLegal(move));
  }
}

/** In the three far ranks, where `side`'s pieces promote. */
export function inCamp(sq: number, side: Side): boolean {
  return side === SENTE ? sq < STRIDE * 5 : sq >= STRIDE * 8;
}

/** A pawn, lance or knight on `to` could never move again. */
function stuck(type: number, to: number, side: Side): boolean {
  if (type > KNIGHT) return false;
  const rank = side === SENTE ? rankOf(to) : 10 - rankOf(to);
  return rank === 1 || (type === KNIGHT && rank === 2);
}

// ── USI, the move notation shogi programs share: 7g7f, 8h2b+, P*5e ─────────────────────────────────────────────────

const usiSquare = (sq: number): string => `${fileOf(sq)}${String.fromCharCode(96 + rankOf(sq))}`;

export function toUsi(move: Move): string {
  const from = moveFrom(move);
  if (from === 0) return `${LETTERS[dropped(move)]}*${usiSquare(moveTo(move))}`;
  return usiSquare(from) + usiSquare(moveTo(move)) + (promotes(move) ? "+" : "");
}

export const USI_PATTERN = "^([1-9][a-i][1-9][a-i]\\+?|[PLNSGBR]\\*[1-9][a-i])$";
const USI = new RegExp(USI_PATTERN);

/** Undefined for text that is not a move; whether it is legal is the position's to say. */
export function fromUsi(text: string): Move | undefined {
  if (!USI.test(text)) return undefined;
  const at = (i: number) => square(Number(text[i]), text.charCodeAt(i + 1) - 96);
  if (text[1] === "*") return dropMove(LETTERS.indexOf(text[0]!), at(2));
  return boardMove(at(0), at(2)) | (text[4] === "+" ? PROMOTES : 0);
}
