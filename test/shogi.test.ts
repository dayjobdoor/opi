import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { canDeclare, type Game, HANDICAP_NAMES, HANDICAPS, newGame, notation, replay } from "../extensions/shogi/game.ts";
import { answer, computerToMove, heldOf, input, newSession, type Session, shown, suggest, targets } from "../extensions/shogi/play.ts";
import { fromUsi, GOTE, HIRATE, type Move, PAWN, Position, SENTE, square, toUsi } from "../extensions/shogi/position.ts";
import { layout, MIN_ROWS, MIN_WIDTH, renderShogi, type View } from "../extensions/shogi/render.ts";
import { createShogi, soundOf } from "../extensions/shogi/shogi.ts";
import { pliesToMate, Search, think } from "../extensions/shogi/search.ts";
import { TEXT } from "../extensions/shogi/text.ts";
import { silentBooth } from "./booth.ts";
import { ansi } from "./theme.ts";
import { waitFor } from "./wait.ts";

const played = (usi: string, handicap: Game["handicap"] = "even"): Game => ({ handicap, moves: usi.split(" ").map((move) => fromUsi(move)!) });
const legal = (sfen: string): string[] => new Position(sfen).legalMoves().map(toUsi).sort();
const seenOf = (position: Position) => [{ lo: position.lo, hi: position.hi, check: position.inCheck() }];

/** Six-piece handicap: gote's king has entered, and with the pieces it gave gote may declare. */
const ENTERED =
  "5a5b 5i5h 4c4d 2h1h 5b4c 7i7h 2c2d 2g2f 2d2e 8h7i 2e2f 5g5f 2f2g+ 7i6h 2g1h 5h5g 1h2i 6h5i 2i1i 6i5h L*1h 5g6f P*2h 3i4h N*2g 4i3i 2g3i+ 5h5g G*8h 4g4f 8h9i 6f7e 9i8i 7g7f L*9h 4f4e 4d4e 8g8f N*4g 5g6f 4g5i+ 7h6i 5i6i 4h5i 6i5i 6f6e S*4h 6e5d 4c5d 5f5e 5d5e 3g3f S*9i 6g6f G*7i 6f6e 4a3b 9g9f 5e5f 8f8e 5f5g 1g1f";

/** 499 random moves without a result, after which the side to move can check, or not. Most seeds end in mate before. */
function longGame(): Game {
  let state = 3;
  const random = () => (state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32;
  const position = new Position();
  const moves = Array.from({ length: 499 }, () => {
    // Sorted, so that the game stays the same whatever order the moves are found in.
    const legal = position.legalMoves().sort((a, b) => a - b);
    const move = legal[Math.floor(random() * legal.length)]!;
    position.make(move);
    return move;
  });
  return { handicap: "even", moves };
}
/** A position as it stands after so many moves. */
const at = (position: Position, moves = 0) => ({ position, sheet: new Array(moves) });
const after = (game: Game, move: Move): Game => ({ ...game, moves: [...game.moves, move] });
/** A legal move that gives check and is no mate, or one that gives none. */
function find(game: Game, check: boolean): Move {
  const position = new Position(HANDICAPS[game.handicap]);
  for (const move of game.moves) position.make(move);
  return position.legalMoves().find((move) => {
    position.make(move);
    const fits = position.inCheck() === check && position.canMove();
    position.unmake(move);
    return fits;
  })!;
}

function countLines(position: Position, depth: number): number {
  let count = 0;
  for (const move of position.pseudoMoves()) {
    position.make(move);
    if (!position.broke(move)) count += depth === 1 ? 1 : countLines(position, depth - 1);
    position.unmake(move);
  }
  return count;
}

describe("rules", () => {
  // The counts every shogi program is checked against: a wrong rule anywhere changes them.
  test.each([
    ["the opening", HIRATE, 4, 719_731],
    ["a middle game with checks and full hands", "l6nl/5+P1gk/2np1S3/p1p4Pp/3P2Sp1/1PPb2P1P/P5GS1/R8/LN4bKL w GR5pnsg 1", 2, 28_684],
    ["the position with the most moves", "R8/2K1S1SSk/4B4/9/9/9/9/9/1L1L1L3 b RBGSNLP3g3n17p 1", 2, 105_677],
  ])("%s has the published number of lines", (_name, sfen, depth, count) => {
    const position = new Position(sfen);
    expect(countLines(position, depth)).toBe(count);
    // Everything was taken back, and what is written down is the same position.
    const [start, written] = [new Position(sfen), new Position(position.toSfen())];
    for (const other of [start, written]) expect([other.lo, other.hi]).toEqual([position.lo, position.hi]);
  });

  test("no second pawn on a file, but one beside a promoted pawn", () => {
    expect(legal("4k4/9/9/9/9/9/4P4/9/4K4 b P 1").filter((move) => /^P\*5/.test(move))).toEqual([]);
    expect(legal("4k4/9/9/9/4+P4/9/9/9/4K4 b P 1").filter((move) => /^P\*5/.test(move))).toEqual(["P*5b", "P*5c", "P*5d", "P*5f", "P*5g", "P*5h"]);
  });

  test("a pawn may not be dropped for mate, though one may be pushed for it", () => {
    // Gote's king in the corner; its own pieces take the other squares and a gold guards the pawn's.
    expect(legal("7lk/7l1/8G/9/9/9/9/9/K8 b P 1")).not.toContain("P*1b");
    expect(legal("7lk/7l1/8G/9/9/9/9/9/K8 b L 1")).toContain("L*1b");
    expect(legal("7lk/7l1/7GP/9/9/9/9/9/K8 b - 1")).toContain("1c1b+");
  });

  test("pawns, lances and knights must promote where they could not move on", () => {
    expect(legal("4k4/P7N/9/L7N/9/9/9/9/4K4 b - 1").filter((move) => /^(9b|9d|1d)/.test(move))).toEqual(["1d2b+", "9b9a+", "9d9c", "9d9c+"]);
  });

  test("a move that leaves the king attacked is not legal", () => {
    expect(legal("4r3k/9/9/9/9/9/4G4/9/4K4 b - 1").filter((move) => move.startsWith("5g"))).toEqual(["5g5f", "5g5h"]);
  });
});

describe("results", () => {
  test("mate ends the game, and no move is accepted after it", () => {
    const mate = played("7g7f 6a7b 8h3c+ 4a4b 3c4b 5a6b G*5b");
    expect(replay(mate)!.result).toEqual({ winner: SENTE, by: "mate" });
    expect(replay({ ...mate, moves: [...mate.moves, fromUsi("6b5b")!] })).toBeUndefined();
  });

  const shuffle = "2h3h 8b7b 3h2h 7b8b";
  test("the fourth repetition is a draw, the third is not", () => {
    expect(replay(played([shuffle, shuffle].join(" ")))!.result).toBeUndefined();
    expect(replay(played([shuffle, shuffle, shuffle].join(" ")))!.result).toEqual({ winner: null, by: "repetition" });
  });

  test("repeating by checks alone loses for the side that checks", () => {
    // Sente's bishop checks from 7c and 6d in turn, and the king only steps out of the way.
    const [opening, around] = ["9g9f 8b3b 3i4h 3b8b 5g5f 5a5b 7g7f 5b6b 8h5e 5c5d 5e7c", "6b5c 7c6d 5c6b 6d7c"];
    expect(replay(played([opening, around, around].join(" ")))!.result).toBeUndefined();
    expect(replay(played([opening, around, around, around].join(" ")))!.result).toEqual({ winner: GOTE, by: "perpetual check" });
  });

  test("it loses in a handicap game too, where white moves first", () => {
    const [opening, around] = ["5c5d 7g7f 6a5b 8h4d 3c3d", "4d3c 5a6b 3c4d 6b5a"];
    expect(replay(played([opening, around, around, around].join(" "), "six"))!.result).toEqual({ winner: GOTE, by: "perpetual check" });
  });

  test("an entering king may declare with ten pieces and enough points, not before", () => {
    // Ten tokins count ten, two rooks and a bishop in hand fifteen, three pawns three: 28.
    const camp = "1K7/+P+P+P+P+P+P+P+P+P/+P8/9/9/9/9/9/8k";
    expect(canDeclare(at(new Position(`${camp} b 2RB3P 1`)))).toBe(true);
    expect(canDeclare(at(new Position(`${camp} b 2RB2P 1`)))).toBe(false);
    expect([499, 500, 501].map((moves) => canDeclare(at(new Position(`${camp} b 2RB3P 1`), moves)))).toEqual([true, false, false]);
    expect(canDeclare(at(new Position(`1K7/+P+P+P+P+P+P+P+P+P/9/9/9/9/9/9/8k b 2R2B9P 1`)))).toBe(false);
  });

  test("in a handicap game the pieces gote gave count for its declaration", () => {
    // Six pieces are 14 points; ten tokins and three pawns in hand make it 27.
    const camp = "8K/9/9/9/9/9/9/+p+p+p+p+p+p+p+p+p/1k6+p w RB4G4S2N2L";
    expect(canDeclare(at(new Position(`${camp}5P3p 1`)))).toBe(true);
    expect(canDeclare(at(new Position(`${camp}6P2p 1`)))).toBe(false);
    // The same in an even game, where sente holds the rest.
    expect(canDeclare(at(new Position("8K/9/9/9/9/9/9/+p+p+p+p+p+p+p+p+p/1k6+p w 2R2B4G4S4N4L5P3p 1")))).toBe(false);
  });

  test("the 500th move draws the game, but a run of checks may go on", () => {
    const game = longGame();
    const draw = { winner: null, by: "impasse" } as const;
    expect(replay(game)).toMatchObject({ result: undefined, check: false });
    expect(replay(after(game, find(game, false)))!.result).toEqual(draw);
    const checked = after(game, find(game, true));
    expect(replay(checked)).toMatchObject({ result: undefined, check: true });
    const answered = after(checked, find(checked, false));
    expect(replay(answered)).toMatchObject({ result: undefined, check: false });
    expect(replay(after(answered, find(answered, true)))).toMatchObject({ result: undefined, check: true });
    const broken = after(answered, find(answered, false));
    expect(replay(broken)!.result).toEqual(draw);
    // A game that went on is still read: one may have been saved before there was this rule.
    expect(replay(after(broken, find(broken, false)))!.result).toEqual(draw);
  });

  test("every handicap starts with gote to move and can be played", () => {
    for (const name of HANDICAP_NAMES) {
      const state = replay(newGame(name))!;
      expect([name, state.position.toSfen(), state.position.side]).toEqual([name, HANDICAPS[name].replace(/ 1$/, ""), name === "even" ? SENTE : GOTE]);
      expect(state.legal.length).toBeGreaterThan(20);
    }
  });
});

test("the score sheet reads as printed ones do", () => {
  const { sheet } = replay(played("7g7f 3c3d 8h2b+ 3a2b B*5e 2b3c 5e3c"))!;
  const write = (lang: "en" | "ja") => sheet.map((move, i) => notation({ played: move, previous: sheet[i - 1], lang }));
  expect(write("ja")).toEqual(["▲７六歩(77)", "△３四歩(33)", "▲２二角成(88)", "△同　銀(31)", "▲５五角打", "△３三銀(22)", "▲同　角不成(55)"]);
  expect(write("en")).toEqual(["▲P7g-7f", "△P3c-3d", "▲B8hx2b+", "△S3ax2b", "▲B*5e", "△S2b-3c", "▲B5ex3c="]);
});

describe("the computer", () => {
  const best = (sfen: string, depth: number) => {
    const position = new Position(sfen);
    const search = new Search({ position, seen: seenOf(position), random: () => 0.5 });
    for (const _ of search.run({ depth, noise: 0 }));
    return search.best!;
  };

  test("finds a mate in one and a mate in two", () => {
    // The spare pawn keeps gote able to move, so only a real mate wins.
    const one = best("p7k/9/8P/9/9/9/9/9/4K4 b G 1", 3);
    expect([toUsi(one.move), pliesToMate(one.score)]).toEqual(["G*1b", 1]);
    const two = best("7nl/7k1/9/7P1/9/9/9/9/4K4 b 2G 1", 5);
    expect([toUsi(two.move), pliesToMate(two.score)]).toEqual(["G*2c", 3]);
  });

  test("its only move is judged too, by what comes of it", () => {
    // Out of the lance's check there is one way, since the silver guards the other; gote stays a silver and a lance down.
    const only = "8k/9/6S2/9/9/9/9/9/4K3L w - 1";
    expect(legal(only)).toHaveLength(1);
    expect(best(only, 32).score).toBeLessThan(-200);
  });

  test("a repetition by checks is no mate, even to a level that misjudges", () => {
    // The king can go back to a square where sente's checks repeat.
    const { position, seen } = replay(played("9g9f 8b3b 3i4h 3b8b 5g5f 5a5b 7g7f 5b6b 8h5e 5c5d 5e7c 6b5c 7c6d 5c6b 6d7c 6b5c 7c6d"))!;
    const search = new Search({ position, seen, random: () => 0.999 });
    for (const _ of search.run({ depth: 1, noise: 260 }));
    expect(pliesToMate(search.best!.score)).toBeUndefined();
  });

  test("takes what is left hanging and does not leave its own rook to be taken", () => {
    expect(toUsi(best("4k4/9/9/9/4r4/9/9/4R4/4K4 b - 1", 4).move)).toBe("5h5e");
    const { move } = best("4k4/9/9/9/4p4/4R4/9/9/4K4 b - 1", 4);
    expect(toUsi(move)).toStartWith("5f");
  });

  test("thinking answers with a legal move, and stops when told to", async () => {
    const state = replay(played("7g7f 3c3d 2g2f 8c8d"))!;
    expect(state.legal).toContain((await think({ ...state, level: 2 }))!.move);
    const abort = new AbortController();
    const thinking = think({ ...state, level: 5, signal: abort.signal });
    const started = performance.now();
    abort.abort();
    expect(await thinking).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

const setup = { level: 2, you: SENTE, handicap: "even" } as const;
const fresh = (over: Partial<Session["setup"]> = {}): Session =>
  input(newSession({ setup: { ...setup, ...over }, game: undefined, letters: false, tally: { wins: 0, losses: 0, draws: 0 } }), { key: "enter" });
const press = (session: Session, ...keys: string[]): Session => keys.reduce((s, key) => input(s, { key }), session);
const click = (session: Session, ...squares: number[]): Session => squares.reduce((s, sq) => input(s, { square: sq }), session);
const moves = (session: Session): string => session.game.moves.map(toUsi).join(" ");
const reply = (session: Session, usi: string): Session => answer(session, { move: fromUsi(usi) as Move, score: 0, depth: 1 });

describe("at the board", () => {
  test("a piece is picked up and put down with the keys, and then it is the computer's turn", () => {
    const start = fresh();
    const held = press(start, "down", "down", "enter");
    expect([...targets(held)]).toEqual([square(5, 6)]);
    const done = press(held, "up", "enter");
    expect(moves(done)).toBe("5g5f");
    expect(computerToMove(done)).toBe(true);
    // Nothing moves on the computer's turn.
    expect(click(done, square(5, 3), square(5, 4))).toMatchObject({ game: done.game, doing: { kind: "choosing" } });
  });

  test("a click works like the keys, and playing white the board is turned", () => {
    expect(moves(click(fresh(), square(7, 7), square(7, 6)))).toBe("7g7f");
    const white = reply(fresh({ you: GOTE }), "7g7f");
    // Up on the screen is towards sente: rank 3 to rank 4.
    expect(moves(press({ ...white, cursor: square(3, 3) }, "enter", "up", "enter"))).toBe("7g7f 3c3d");
  });

  test("whether to promote is asked, and either answer is played", () => {
    const ready = reply(click(fresh(), square(7, 7), square(7, 6)), "3c3d");
    const asked = click(ready, square(8, 8), square(2, 2));
    expect(moves(asked)).toBe("7g7f 3c3d");
    expect(moves(press(asked, "y"))).toEndWith("8h2b+");
    expect(moves(press(asked, "n"))).toEndWith("8h2b");
    expect(press(asked, "escape").doing).toEqual({ kind: "choosing" });
    // A hint that was still being worked out leaves the question and its piece as they are.
    expect(moves(press(suggest(asked, fromUsi("2g2f")!), "y"))).toEndWith("8h2b+");
    expect(heldOf(suggest(asked, fromUsi("2g2f")!))).toEqual({ from: square(8, 8) });
  });

  test("a piece in hand is dropped by its letter", () => {
    const traded = reply(press(click(reply(click(fresh(), square(7, 7), square(7, 6)), "3c3d"), square(8, 8), square(2, 2)), "y"), "3a2b");
    const held = press(traded, "b");
    expect(targets(held).has(square(5, 5))).toBe(true);
    expect(moves(click(held, square(5, 5)))).toEndWith("B*5e");
    expect(heldOf(press(traded, "r"))).toBeUndefined();
    expect(heldOf(suggest(held, fromUsi("2g2f")!))).toBeUndefined();
  });

  test("taking back undoes the computer's reply too, and nothing before one's own first turn", () => {
    const later = reply(click(fresh(), square(7, 7), square(7, 6)), "3c3d");
    expect(moves(press(later, "u"))).toBe("");
    const white = reply(fresh({ you: GOTE }), "7g7f");
    expect(moves(press(white, "u"))).toBe("7g7f");
    const friends = click(fresh({ level: 0 }), square(7, 7), square(7, 6), square(3, 3), square(3, 4));
    expect(moves(press(friends, "u"))).toBe("7g7f");
    // In a handicap game gote has moved first.
    const handicap = reply(click(reply(fresh({ handicap: "six" }), "5c5d"), square(7, 7), square(7, 6)), "3c3d");
    expect(moves(handicap)).toBe("5c5d 7g7f 3c3d");
    expect(moves(press(handicap, "u"))).toBe("5c5d");
    expect(moves(press(handicap, "u", "u"))).toBe("5c5d");
  });

  test("a move, a capture and a check each have their sound, and picking up none", () => {
    const friends = (usi: string) => press(newSession({ setup: { ...setup, level: 0 }, game: played(usi), letters: false, tally: { wins: 0, losses: 0, draws: 0 } }), "enter");
    const heard = (usi: string, from: number, to: number, ...keys: string[]) => {
      const held = click(friends(usi), from);
      return [soundOf(friends(usi), held), soundOf(held, press(click(held, to), ...keys))];
    };
    expect(heard("7g7f 3c3d", square(2, 7), square(2, 6))).toEqual([undefined, "place"]);
    expect(heard("7g7f 3c3d", square(8, 8), square(2, 2), "y")).toEqual([undefined, "take"]);
    // The bishop takes a pawn and attacks the king: the check is what is heard.
    expect(heard("7g7f 4a3b", square(8, 8), square(3, 3), "y")).toEqual([undefined, "check"]);
  });

  test("resigning asks first and counts as a loss, once", () => {
    const asked = press(fresh(), "x");
    expect(press(asked, "n").state.result).toBeUndefined();
    const over = press(asked, "y");
    expect(over.state.result).toEqual({ winner: GOTE, by: "resignation" });
    expect(over.tally).toEqual({ wins: 0, losses: 1, draws: 0 });
    expect(press(over, "u", "enter")).toMatchObject({ screen: "menu", tally: { losses: 1 } });
    expect(soundOf(asked, over)).toBe("lose");
  });

  test("a finished game can be looked back through, and stays as it ended", () => {
    const over = press(reply(click(fresh(), square(7, 7), square(7, 6)), "3c3d"), "x", "y");
    const at = (session: Session) => shown(session).sheet.length;
    expect([press(over, "left"), press(over, "left", "left", "left"), press(over, "up", "right"), press(over, "up", "down"), press(over, "right")].map(at)).toEqual([1, 0, 1, 2, 2]);
    const first = press(over, "up");
    expect(shown(first).position.toSfen()).toBe(new Position(HIRATE).toSfen());
    expect(first).toMatchObject({ game: over.game, tally: over.tally, state: { result: over.state.result! } });
    expect(shown(press(over, "up", "down")).result).toEqual(over.state.result!);
    expect(press(first, "enter")).toMatchObject({ screen: "menu", review: undefined });
  });

  test("a mate the computer sees is counted from after its move", () => {
    const mated = answer(press(click(fresh(), square(7, 7), square(7, 6))), { move: fromUsi("3c3d")!, score: 30_000 - 3, depth: 5 });
    expect(pliesToMate(mated.judged!)).toBe(2);
    expect(mated.judged!).toBeLessThan(0);
  });

  test("a player may declare the win of an entered king", () => {
    const friends = press(newSession({ setup: { ...setup, level: 0, handicap: "six" }, game: played(ENTERED, "six"), letters: false, tally: { wins: 0, losses: 0, draws: 0 } }), "enter");
    expect(press(friends, "w").state.result).toEqual({ winner: GOTE, by: "declaration" });
    expect(moves(press(friends, "w"))).toBe(ENTERED);
    // A move earlier it is not to be declared.
    expect(replay({ ...played(ENTERED, "six"), moves: played(ENTERED, "six").moves.slice(0, 60), ended: "declared" })).toBeUndefined();
  });

  test("the judgement goes with the move that is taken back", () => {
    expect(press({ ...reply(click(fresh(), square(7, 7), square(7, 6)), "3c3d"), judged: 90 }, "u").judged).toBeUndefined();
  });
});

describe("the screen", () => {
  const start = fresh();
  const long = reply(press(click(reply(click(start, square(7, 7), square(7, 6)), "3c3d"), square(8, 8), square(2, 2)), "y"), "3a2b");
  const sessions: Record<string, Session> = {
    menu: newSession({ setup, game: played("7g7f 3c3d"), letters: false, tally: { wins: 12, losses: 3, draws: 1 } }),
    start,
    long: { ...long, judged: -250 },
    holding: press(long, "b"),
    letters: press(long, "k", "f"),
    over: press(long, "x", "y"),
    review: press(long, "x", "y", "left", "left"),
    asked: click(reply(click(start, square(7, 7), square(7, 6)), "3c3d"), square(8, 8), square(2, 2)),
  };
  const view = (session: Session, width: number, rows: number, lang: "en" | "ja" = "en"): View => ({
    session,
    theme: ansi,
    mode: "truecolor",
    text: TEXT[lang],
    lang,
    hinting: false,
    frame: 0,
    width,
    rows,
    music: "♪ 123",
  });

  test.each([
    [MIN_WIDTH, MIN_ROWS],
    [76, 23],
    [80, 24],
    [86, 33],
    [94, 43],
    [200, 60],
  ])("fits a %i×%i terminal and shows the whole board there", (width, rows) => {
    for (const session of Object.values(sessions)) {
      for (const lang of ["en", "ja"] as const) {
        const { lines } = renderShogi(view(session, width, rows, lang));
        expect(lines.length).toBeLessThanOrEqual(rows);
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        if (session.screen === "board") {
          const text = Bun.stripANSI(lines.join("\n"));
          for (const piece of session.letters ? ["K", "R"] : ["玉", "王"]) expect(text).toContain(piece);
          // Whose turn it is, or how it ended, never falls off the bottom.
          const word = session.state.result ? TEXT[lang].lost : session.doing.kind === "promoting" ? TEXT[lang].promotes[1]! : TEXT[lang].yourMove;
          expect(text).toContain(word);
        }
      }
    }
  });

  test("a finished game shows no mate to come, and the computer's turn only the keys that work", () => {
    const text = (session: Session) => Bun.stripANSI(renderShogi(view(session, 120, 40)).lines.join("\n"));
    const seen = { ...long, judged: -(30_000 - 2) };
    expect(text(seen)).toContain("△ mate in 1");
    expect(text(press(seen, "x", "y"))).not.toContain("mate in");
    expect(text(click(seen, square(6, 7), square(6, 6)))).not.toContain("mate in");
    const theirs = text(click(start, square(7, 7), square(7, 6)));
    for (const label of ["take back", "letters", "save & quit"]) expect(theirs).toContain(label);
    for (const label of ["pick/put", "hint", "resign"]) expect(theirs).not.toContain(label);
  });

  test.each(["en", "ja"] as const)("a hint does not hide that the win may be declared (%s)", (lang) => {
    const friends = press(newSession({ setup: { ...setup, level: 0, handicap: "six" }, game: played(ENTERED, "six"), letters: false, tally: { wins: 0, losses: 0, draws: 0 } }), "enter");
    const { lines } = renderShogi(view(suggest(friends, friends.state.legal[0]!), MIN_WIDTH, MIN_ROWS, lang));
    const line = Bun.stripANSI(lines.find((text) => text.includes(TEXT[lang].declare))!);
    expect(line).toContain(TEXT[lang].hint);
    expect(visibleWidth(line)).toBeLessThanOrEqual(MIN_WIDTH);
  });

  test("Japanese names the sides of a handicap game as such, and only there", () => {
    const menu = (handicap: Game["handicap"]) =>
      Bun.stripANSI(renderShogi(view(newSession({ setup: { ...setup, handicap }, game: undefined, letters: false, tally: { wins: 0, losses: 0, draws: 0 } }), 80, 24, "ja")).lines.join("\n"));
    expect(menu("even")).toMatch(/▲ 先手\s/);
    expect(menu("six")).toMatch(/▲ 下手\s/);
  });

  test.each([42, 43, 80, 81])("the menu's rows take clicks just as wide as they are drawn, at %i columns", (width) => {
    const { lines, spot } = renderShogi(view(sessions.menu!, width, 24));
    const y = lines.findIndex((line) => line.includes("handicap"));
    const hit = Array.from({ length: width }, (_, x) => x).filter((x) => spot(x, y));
    const row = Bun.stripANSI(lines[y]!);
    expect([hit[0], hit.length]).toEqual([row.search(/\S/) - 2, visibleWidth(row) - (row.search(/\S/) - 2)]);
  });

  const sizes = { huge: [120, 50], large: [120, 40], grid: [80, 24], plain: [50, 24] } as const;
  /** What a click on the first place that says `label` does. */
  const clickOn = (session: Session, [width, rows]: readonly [number, number], label: string) => {
    const { lines, spot } = renderShogi(view(session, width, rows));
    const text = lines.map((line) => Bun.stripANSI(line));
    const y = text.findIndex((line) => line.includes(label));
    return spot(visibleWidth(text[y]!.slice(0, text[y]!.indexOf(label))), y);
  };

  test.each(["huge", "large", "grid", "plain"] as const)("questions and the menu take clicks on the %s screen", (kind) => {
    const size = sizes[kind];
    const ready = click(reply(click(start, square(7, 7), square(7, 6)), "3c3d"), square(8, 8), square(2, 2));
    expect(clickOn(ready, size, TEXT.en.promotes[0]!)).toBeUndefined();
    expect([clickOn(ready, size, "y ▟馬▙"), clickOn(ready, size, "n ▟角▙")]).toEqual([{ key: "y" }, { key: "n" }]);
    expect([clickOn(press(start, "x"), size, "y yes"), clickOn(press(start, "x"), size, "n no")]).toEqual([{ key: "y" }, { key: "n" }]);
    expect([clickOn(sessions.menu!, size, "handicap"), clickOn(sessions.menu!, size, "continue")]).toEqual([{ row: 1 }, { key: "enter" }]);
    expect(input(sessions.menu!, { row: 1 })).toMatchObject({ row: 1, setup: { handicap: "lance" } });
  });

  test("the board stays where it is while the keys below it change", () => {
    const ready = click(reply(click(start, square(7, 7), square(7, 6)), "3c3d"), square(8, 8));
    for (const [width, rows] of Object.values(sizes)) {
      for (const lang of ["en", "ja"] as const) {
        const heights = [start, press(start, "x"), press(start, "x", "y"), ready, click(ready, square(2, 2))].map((session) => renderShogi(view(session, width, rows, lang)).lines.length);
        expect(new Set(heights).size).toBe(1);
      }
    }
  });

  test.each(["huge", "large", "grid", "plain"] as const)("pieces on the %s board point away from the side they belong to, whichever way it is turned", (kind) => {
    const [width, rows] = sizes[kind];
    for (const turned of [false, true]) {
      // The cursor's own marks would hide a small piece's edges; it starts on an empty square.
      const text = renderShogi(view({ ...start, turned }, width, rows)).lines.map((line) => Bun.stripANSI(line));
      /** The tile round a king; on a large board with the lines above and below it. */
      const tile = (king: string) => {
        const y = text.findIndex((line) => line.includes(king));
        const x = text[y]!.indexOf(king);
        const middle = text[y]!.slice(x - 1, x + 2);
        if (kind === "grid" || kind === "plain") return middle;
        const from = visibleWidth(text[y]!.slice(0, x)) - 1;
        return [text[y - 1]!.slice(from, from + 4), middle, text[y + 1]!.slice(from, from + 4)].join("\n");
      };
      const around = (above: string, middle: string, below: string) => (kind === "grid" || kind === "plain" ? middle : [above, middle, below].join("\n"));
      const up = (king: string) => around(" ▄▄ ", `▟${king}▙`, "▀▀▀▀");
      const down = (king: string) => around("▄▄▄▄", `▜${king}▛`, " ▀▀ ");
      expect([tile("玉"), tile("王")]).toEqual(turned ? [down("玉"), up("王")] : [up("玉"), down("王")]);
    }
  });

  test.each(["huge", "large", "grid", "plain"] as const)("a click on the %s board finds the square or one's own piece in hand drawn there", (kind) => {
    const [width, rows] = sizes[kind];
    expect(layout(width, rows)).toBe(kind);
    for (const session of [long, { ...long, turned: true }]) {
      const { lines, spot } = renderShogi(view(session, width, rows));
      const text = lines.map((line) => Bun.stripANSI(line));
      const at = (label: string) => {
        const y = text.findIndex((line) => line.includes(label));
        return spot(visibleWidth(text[y]!.slice(0, text[y]!.indexOf(label))), y);
      };
      // Each king stands on its first square.
      expect([at("玉"), at("王")]).toEqual([{ square: square(5, 9) }, { square: square(5, 1) }]);
      const hits = new Set<number>();
      for (let y = 0; y < rows; y++) for (let x = 0; x < width; x++) {
        const found = spot(x, y);
        if (found && "square" in found) hits.add(found.square);
      }
      expect(hits.size).toBe(81);
      // Both sides hold a bishop; the one whose turn it is can click its own, wherever it lies.
      const bishop = (row: number) => spot(visibleWidth(text[row]!.slice(0, text[row]!.lastIndexOf("角"))), row);
      const [above, below] = [text.findIndex((line) => line.includes("▜角▛")), text.findLastIndex((line) => line.includes("▟角▙"))];
      expect(above).toBeLessThan(below);
      expect([bishop(above), bishop(below)]).toEqual(session.turned ? [{ hand: 6 }, undefined] : [undefined, { hand: 6 }]);
    }
  });
});

interface Opened {
  render(width: number): string[];
  handleInput(data: string): void;
  handleMouse(event: { type: string; button: string; x: number; y: number }): unknown;
}

const entries = (saves: unknown[]) => saves.map((entry) => ({ type: "custom", customType: "@dayjobdoor/opi-shogi", data: entry }));

/** Opens /shogi over these session entries, presses `keys`, goes `on` and quits; returns the last screen and what was saved. */
async function openShogi(
  data: unknown[],
  keys: string[],
  { branch = data, on }: { branch?: unknown[]; on?: (view: Opened, terminal: { rows: number }) => void | Promise<void> } = {},
): Promise<{ text: string; written: unknown[] }> {
  const written: unknown[] = [];
  const pi = { on: () => {}, registerCommand: () => {}, appendEntry: (_type: string, entry: unknown) => written.push(entry) };
  const terminal = { rows: 40 };
  const theme = { ...ansi, getColorMode: () => "truecolor" };
  let text = "";
  await createShogi(pi as never, silentBooth()).open({
    mode: "tui",
    sessionManager: { getEntries: () => entries(data), getBranch: () => entries(branch) },
    ui: {
      custom: async (factory: (...args: unknown[]) => Opened) => {
        const view = factory({ terminal, requestRender: () => {} }, theme, {}, () => {});
        view.render(120);
        for (const key of keys) view.handleInput(key);
        view.render(120);
        await on?.(view, terminal);
        text = Bun.stripANSI(view.render(120).join("\n"));
        view.handleInput("q");
      },
    },
  } as never);
  return { text, written };
}

describe("saves", () => {
  const save = { version: 1, setup: { level: 0, you: 0, handicap: "even" }, moves: ["7g7f", "3c3d"], letters: false, tally: { wins: 2, losses: 1, draws: 0 } };

  test("a saved game goes on where it was, and quitting without a move writes nothing", async () => {
    const { text, written } = await openShogi([save], ["\r"]);
    expect(text).toContain("▲P7g-7f");
    expect(text).toContain("black to move");
    expect(written).toEqual([]);
  });

  test("the computer answers by itself", async () => {
    const { written } = await openShogi([{ ...save, setup: { level: 1, you: 1, handicap: "even" }, moves: null }], ["\r"], {
      on: (view) => waitFor("the computer's first move", () => Bun.stripANSI(view.render(120).join("\n")).includes("your move")),
    });
    expect((written[0] as typeof save).moves).toHaveLength(1);
  });

  test("the computer declares its win at once, though its level thinks for eight seconds", async () => {
    const started = performance.now();
    // Two moves on there is no quick mate to cut the thinking short.
    const moves = `${ENTERED} R*9a 8e8d`.split(" ");
    const { text, written } = await openShogi([{ ...save, setup: { level: 5, you: 0, handicap: "six" }, moves }], ["\r"], {
      on: (view) => waitFor("the declaration", () => Bun.stripANSI(view.render(120).join("\n")).includes("entering king"), 10_000),
    });
    expect(performance.now() - started).toBeLessThan(4000);
    expect(text).toContain("YOU LOSE");
    expect(written).toEqual([expect.objectContaining({ moves: null, tally: { ...save.tally, losses: 2 } })]);
  });

  test("letters instead of kanji are there again next time", async () => {
    const { text, written } = await openShogi([save], ["\r", "k"]);
    expect(text).not.toContain("玉");
    expect(written).toEqual([{ ...save, letters: true }]);
    expect((await openShogi(written, ["\r"])).text).not.toContain("玉");
  });

  test("the tally is the session's, though the branch went on from an older save", async () => {
    const older = { ...save, tally: { wins: 0, losses: 0, draws: 0 } };
    const { written } = await openShogi([older, save], ["\r", "\t", "\r", "\t", "\r"], { branch: [older] });
    expect((written[0] as typeof save).tally).toEqual(save.tally);
  });

  test("a click does nothing while the terminal is too small to show the board", async () => {
    // Once on each 6×3 square, up file by file, so that a pawn is picked up and then put on the rank ahead of it.
    const clickAll = (view: Opened) => {
      for (let x = 0; x < 120; x += 6) for (let y = 39; y >= 0; y -= 3) view.handleMouse({ type: "press", button: "left", x, y });
    };
    const small = await openShogi([save], ["\r"], {
      on: (view, terminal) => {
        view.render(120);
        terminal.rows = 12;
        clickAll(view);
        terminal.rows = 40;
      },
    });
    expect(small.written).toEqual([]);
    expect((await openShogi([save], ["\r"], { on: clickAll })).written).not.toEqual([]);
  });

  test("a move made is saved", async () => {
    // Tab to the first piece that can move, take it and put it on its first square.
    const { written } = await openShogi([save], ["\r", "\t", "\r", "\t", "\r"]);
    expect(written).toHaveLength(1);
    expect((written[0] as typeof save).moves).toHaveLength(3);
  });

  test("only n starts over a saved game, with what the menu is set to", async () => {
    // Right on the first row: from a friend to the computer's level 1.
    const { text } = await openShogi([save], ["\x1b[C", "n"]);
    expect(text).toContain("no moves yet");
    expect(text).toContain("computer 1");
  });

  test.each([
    ["an illegal move", { ...save, moves: ["7g7f", "7g7f"] }],
    ["text that is no move", { ...save, moves: ["hello"] }],
    ["another version", { ...save, version: 2 }],
  ])("%s in a save is not played on", async (_name, broken) => {
    const { text } = await openShogi([broken], []);
    expect(text).not.toContain("continue");
    expect(text).toContain("start");
    // Nor does the lobby offer it.
    const sessions = { getEntries: () => entries([broken]), getBranch: () => entries([broken]) };
    expect(createShogi({ on: () => {} } as never, silentBooth()).load(sessions as never).moves).toBeNull();
  });
});

test("a pawn in hand is picked up only while there is a file for it", () => {
  const holding = (sfen: string) => {
    const position = new Position(sfen);
    const session = fresh();
    return heldOf(input({ ...session, state: { ...session.state, position, legal: position.legalMoves() } }, { hand: PAWN }));
  };
  expect(holding("4k4/9/9/9/9/9/PPPPPPPPP/9/4K4 b P 1")).toBeUndefined();
  expect(holding("4k4/9/9/9/9/9/PPPP1PPPP/9/4K4 b P 1")).toEqual({ drop: PAWN });
});
