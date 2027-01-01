// A game of shogi as what was played: a start and its moves. Everything else (whose turn, check, the result, the score
// sheet) is worked out by replaying it, so a saved game cannot contradict itself.
import {
  BISHOP,
  baseType,
  dropped,
  fileOf,
  fromUsi,
  GOLD,
  GOTE,
  HIRATE,
  inCamp,
  LETTERS,
  KING,
  KNIGHT,
  LANCE,
  type Move,
  moveFrom,
  moveTo,
  opponent,
  PAWN,
  Position,
  PROMOTED,
  promotes,
  rankOf,
  ROOK,
  SENTE,
  type Side,
  SILVER,
  sideOf,
  SQUARES,
  toUsi,
  typeOf,
} from "./position.ts";

const rest = "ppppppppp/9/9/9/PPPPPPPPP/1B5R1/LNSGKGSNL w - 1";
/** Even, and the usual handicaps: gote gives pieces and moves first. */
export const HANDICAPS = {
  even: HIRATE,
  lance: `lnsgkgsn1/1r5b1/${rest}`,
  bishop: `lnsgkgsnl/1r7/${rest}`,
  rook: `lnsgkgsnl/7b1/${rest}`,
  two: `lnsgkgsnl/9/${rest}`,
  four: `1nsgkgsn1/9/${rest}`,
  six: `2sgkgs2/9/${rest}`,
} as const;
export type Handicap = keyof typeof HANDICAPS;
export const HANDICAP_NAMES = Object.keys(HANDICAPS) as Handicap[];

export interface Game {
  readonly handicap: Handicap;
  readonly moves: readonly Move[];
  /** How a side ended the game by itself, on its own turn. */
  readonly ended?: "resigned" | "declared";
}

export type Result = { winner: Side | null; by: "mate" | "resignation" | "repetition" | "perpetual check" | "declaration" | "impasse" };

/** A position the game went through: its hash, and whether the side to move was in check. */
export interface Seen {
  lo: number;
  hi: number;
  check: boolean;
}

export interface Played {
  move: Move;
  /** The piece type before the move. */
  type: number;
  side: Side;
  taken: boolean;
  /** It could have promoted and did not. */
  declined: boolean;
}

export interface State {
  position: Position;
  legal: Move[];
  check: boolean;
  result: Result | undefined;
  seen: Seen[];
  sheet: Played[];
}

/** A game this long is a draw; if its last move gave check, once the run of checks is broken. */
const LONGEST = 500;

export const newGame = (handicap: Handicap = "even"): Game => ({ handicap, moves: [] });

/** Whether a move could have promoted and does not. */
export const declines = (move: Move, legal: readonly Move[]): boolean =>
  !promotes(move) && legal.some((other) => promotes(other) && moveFrom(other) === moveFrom(move) && moveTo(other) === moveTo(move));

/** Undefined when a move is illegal, as in a save that was edited. */
export function replay(game: Game): State | undefined {
  const position = new Position(HANDICAPS[game.handicap]);
  const look = (): Seen => ({ lo: position.lo, hi: position.hi, check: position.inCheck() });
  const seen = [look()];
  const sheet: Played[] = [];
  for (const move of game.moves) {
    const legal = position.legalMoves();
    if (!legal.includes(move) || ends(seen, position.side)) return undefined;
    const from = moveFrom(move);
    sheet.push({
      move,
      type: from ? typeOf(position.board[from]!) : dropped(move),
      side: position.side,
      taken: position.board[moveTo(move)] !== 0,
      declined: declines(move, legal),
    });
    position.make(move);
    seen.push(look());
  }
  const legal = position.legalMoves();
  const { side } = position;
  const other = opponent(side);
  let result = ends(seen, side);
  if (!result && legal.length === 0) result = { winner: other, by: "mate" };
  // Only here, not as a move no longer accepted: a game saved before there was this rule may be longer.
  // Answering a check does not break the run: the side that gave it may give the next.
  const answered = game.moves.length > LONGEST && seen.at(-2)!.check;
  if (!result && game.moves.length >= LONGEST && !seen.at(-1)!.check && !answered) result = { winner: null, by: "impasse" };
  if (!result && game.ended === "resigned") result = { winner: other, by: "resignation" };
  if (!result && game.ended === "declared") {
    if (!canDeclare({ position, sheet })) return undefined;
    result = { winner: side, by: "declaration" };
  }
  return { position, legal: result ? [] : legal, check: seen.at(-1)!.check, result, seen, sheet };
}

/** The same position four times: a draw, or lost for the side that gave check all the way round. */
function ends(seen: readonly Seen[], toMove: Side): Result | undefined {
  const last = seen.at(-1)!;
  const times = seen.flatMap((s, i) => (s.lo === last.lo && s.hi === last.hi ? [i] : []));
  if (times.length < 4) return undefined;
  const checker = perpetual(seen, times[0]!);
  if (checker === undefined) return { winner: null, by: "repetition" };
  return { winner: checker === "mover" ? opponent(toMove) : toMove, by: "perpetual check" };
}

/** Who gave check with every move since the position at `from`: the side now to move, the other one, or neither. */
export function perpetual(seen: readonly Seen[], from: number): "mover" | "other" | undefined {
  const last = seen.length - 1;
  let [mover, other] = [true, true];
  for (let i = last; i > from; i--) {
    if ((last - i) % 2 === 0) other &&= seen[i]!.check;
    else mover &&= seen[i]!.check;
  }
  return other ? "other" : mover ? "mover" : undefined;
}

/**
 * Entering king, the 27-point rule: the side to move wins by declaring when its king is in the enemy camp and not in check,
 * at least ten of its other pieces are there too, and those and its hand count 28 points for sente, 27 for gote (rooks and
 * bishops five, the rest one). In a handicap game the pieces gote gave count for it as if they were in its hand.
 * Once 500 moves have been played nobody may, not even while a run of checks keeps the game going.
 */
export function canDeclare({ position, sheet }: Pick<State, "position" | "sheet">): boolean {
  if (sheet.length >= LONGEST) return false;
  const { side, kings, board, hands } = position;
  if (!kings[side] || !inCamp(kings[side], side) || position.inCheck()) return false;
  const worth = (type: number) => (baseType(type) === ROOK || baseType(type) === BISHOP ? 5 : 1);
  const inside = SQUARES.map((sq) => board[sq]!).filter((piece, i) => piece && sideOf(piece) === side && typeOf(piece) !== KING && inCamp(SQUARES[i]!, side));
  if (inside.length < 10) return false;
  const pointsOf = (pieces: readonly number[]) => pieces.reduce((sum, piece) => sum + (typeOf(piece) === KING ? 0 : worth(typeOf(piece))), 0);
  const inHand = (of: Side) => hands[of].reduce((sum, n, type) => sum + n * worth(type), 0);
  const points = pointsOf(inside) + inHand(side);
  if (side === SENTE) return points >= 28;
  // Pieces never leave a game, so what is missing from the full set is what was given.
  const given = 54 - pointsOf(SQUARES.map((sq) => board[sq]!).filter((piece) => piece !== 0)) - inHand(SENTE) - inHand(GOTE);
  return points + given >= 27;
}

// ── Saving ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const encodeMoves = (moves: readonly Move[]): string[] => moves.map(toUsi);

export function decodeMoves(moves: readonly string[]): Move[] | undefined {
  const decoded = moves.map(fromUsi);
  return decoded.every((move) => move !== undefined) ? decoded : undefined;
}

// ── The score sheet ────────────────────────────────────────────────────────────────────────────────────────────────

const KANJI: Record<number, string> = {
  [PAWN]: "歩",
  [LANCE]: "香",
  [KNIGHT]: "桂",
  [SILVER]: "銀",
  [GOLD]: "金",
  [BISHOP]: "角",
  [ROOK]: "飛",
  [KING]: "玉",
  [PAWN + PROMOTED]: "と",
  [LANCE + PROMOTED]: "杏",
  [KNIGHT + PROMOTED]: "圭",
  [SILVER + PROMOTED]: "全",
  [BISHOP + PROMOTED]: "馬",
  [ROOK + PROMOTED]: "龍",
};
/** One character per piece, as printed boards have it; gote's king is 王. */
export const kanji = (type: number, side: Side): string => (type === KING && side === GOTE ? "王" : KANJI[type]!);

const FULLWIDTH = "０１２３４５６７８９";
export const RANKS = "〇一二三四五六七八九";

/** "▲７六歩(77)", "△同　銀(42)", "▲５五角打"; or in Western notation "▲P7g-7f", "△S3ax2b", "▲B*5e". */
export function notation({ played, previous, lang }: { played: Played; previous: Played | undefined; lang: "en" | "ja" }): string {
  const { move, type, side } = played;
  const [from, to] = [moveFrom(move), moveTo(move)];
  const mark = side === SENTE ? "▲" : "△";
  if (lang === "en") {
    const usi = toUsi(move);
    if (!from) return mark + usi;
    const letter = (type > PROMOTED ? "+" : "") + LETTERS[baseType(type)]!;
    return `${mark}${letter}${usi.slice(0, 2)}${played.taken ? "x" : "-"}${usi.slice(2, 4)}${promotes(move) ? "+" : played.declined ? "=" : ""}`;
  }
  const place = previous && moveTo(previous.move) === to ? "同　" : FULLWIDTH[fileOf(to)]! + RANKS[rankOf(to)]!;
  const piece = place + kanji(type, SENTE);
  if (!from) return `${mark}${piece}打`;
  return `${mark}${piece}${promotes(move) ? "成" : played.declined ? "不成" : ""}(${fileOf(from)}${rankOf(from)})`;
}
