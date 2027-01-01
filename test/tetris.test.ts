import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { colorToHex, colorToOklch, parseColor, visibleWidth } from "@earendil-works/pi-tui";
import { act, type Game, gravityInterval, HEIGHT, type Kind, WIDTH, KINDS, LOCK_DELAY_MS, level, MAX_LOCK_RESETS, newGame, type Piece, tick } from "../extensions/tetris/engine.ts";
import { type Palette, piecePalette } from "../extensions/tetris/palette.ts";
import {
  ARR_MS,
  CALLOUT_MS,
  type Callout,
  calloutStage,
  COUNTDOWN_MS,
  countdownLabel,
  CURTAIN_MS,
  DAS_MS,
  FLASH_MS,
  input,
  needsClock,
  newSession,
  resumable,
  type Session,
  step,
} from "../extensions/tetris/play.ts";
import { beforeClear, clockTime, MIN_WIDTH, pps, ROWS, renderTetris, renderTooSmall, WIDE_WIDTH, wiped } from "../extensions/tetris/render.ts";
import { TEXT } from "../extensions/tetris/text.ts";
import { silentBooth } from "./booth.ts";
import { ansi } from "./theme.ts";
import { waitFor } from "./wait.ts";
import { createTetris, soundOf, tempo } from "../extensions/tetris/tetris.ts";

/** A board from rows counted up from the floor, written top to bottom: `floor(["IIIII.IIII", "IIII..IIII"])`. */
function floor(rows: string[], above: Record<number, string> = {}): string[] {
  const board = Array.from({ length: HEIGHT }, (_, y) => above[y] ?? "..........");
  rows.forEach((row, i) => (board[HEIGHT - rows.length + i] = row));
  return board;
}

function place(game: Game, { board, active }: { board: string[]; active: Piece }): Game {
  return { ...game, board, active, lowest: active.y, lockMs: null, resets: 0, lastKick: null, gravityMs: 0 };
}

describe("SRS rotation", () => {
  test("a JLSTZ piece against the left wall takes the second kick test", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 1, x: -1, y: 30 } });
    const turned = act(game, "cw");
    expect(turned.active).toEqual({ kind: "T", rot: 2, x: 0, y: 30 });
    expect(turned.lastKick).toBe(1);
  });

  test("the I piece uses its own table: R→2 at the left wall kicks two columns right", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "I", rot: 1, x: -2, y: 30 } });
    const turned = act(game, "cw");
    expect(turned.active).toEqual({ kind: "I", rot: 2, x: 0, y: 30 });
    expect(turned.lastKick).toBe(2);
  });

  test("a rotation with no fitting test leaves the piece as it was", () => {
    const game = place(newGame({ seed: 1 }), { board: floor(["I.IIIIIIII", "I.IIIIIIII", "I.IIIIIIII", "I.IIIIIIII"]), active: { kind: "I", rot: 1, x: -1, y: 36 } });
    expect(act(game, "cw")).toBe(game);
  });

  test("T-spin triple through the fifth kick test scores 1600 and clears three rows", () => {
    const board = floor([".....I....", "..........", "IIIII.IIII", "IIII..IIII", "IIIII.IIII"]);
    const game = place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 35 } });
    const turned = act(game, "ccw");
    expect(turned.active).toEqual({ kind: "T", rot: 3, x: 4, y: 37 });
    expect(turned.lastKick).toBe(4);
    const locked = act(turned, "hard");
    expect(locked.lastClear).toEqual({ lines: 3, rows: [37, 38, 39], tspin: "full", b2b: false, combo: 0, points: 1600 });
    expect(locked.score).toBe(1600);
    expect(locked.board.slice(-2)).toEqual([".....I....", ".........."]);
  });

  test("T-spin mini single: three corners, only one of them in front", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([".IIIIIIIII"]), active: { kind: "T", rot: 0, x: 0, y: 37 } });
    const turned = act(game, "cw");
    expect(turned.active).toEqual({ kind: "T", rot: 1, x: -1, y: 37 });
    expect(act(turned, "hard").lastClear).toEqual({ lines: 1, rows: [39], tspin: "mini", b2b: false, combo: 0, points: 200 });
  });
});

describe("randomizer", () => {
  function sequence(seed: number): string[] {
    let game = newGame({ seed });
    const kinds = [game.active.kind];
    for (let i = 1; i < 70; i++) {
      game = { ...act(game, "hard"), board: floor([]) };
      kinds.push(game.active.kind);
    }
    return kinds;
  }

  test("every bag of seven holds each tetromino once, and a seed replays the same order", () => {
    const kinds = sequence(42);
    for (let i = 0; i < kinds.length; i += 7) expect(kinds.slice(i, i + 7).sort()).toEqual([...KINDS].sort());
    expect(sequence(42)).toEqual(kinds);
    expect(sequence(43)).not.toEqual(kinds);
  });

  test("the next queue always holds at least five pieces", () => {
    let game = newGame({ seed: 7 });
    for (let i = 0; i < 20; i++) {
      expect(game.queue.length).toBeGreaterThanOrEqual(5);
      game = { ...act(game, "hard"), board: floor([]) };
    }
  });
});

describe("hold", () => {
  test("holds once per piece, then swaps after the next lock", () => {
    const game = newGame({ seed: 3 });
    const first = game.active.kind;
    const held = act(game, "hold");
    expect(held.hold).toBe(first);
    expect([held.active.kind]).toEqual(game.queue.slice(0, 1));
    expect(act(held, "hold")).toBe(held);
    const dropped = act(held, "hard");
    const swapped = act(dropped, "hold");
    expect(swapped.active.kind).toBe(first);
    expect(swapped.hold).toBe(dropped.active.kind);
  });
});

describe("scoring", () => {
  // The lone block on top keeps these from being perfect clears.
  const tetrisReady = (game: Game) =>
    place(game, { board: floor(["I.........", ...Array<string>(4).fill("IIIIIIIII.")]), active: { kind: "I", rot: 1, x: 7, y: 36 } });
  const singleReady = (game: Game) => place(game, { board: floor(["IIIIIIIII."]), active: { kind: "I", rot: 1, x: 7, y: 36 } });

  test("back-to-back Tetrises earn 1.5×, combos add 50 × combo × level, a single breaks back-to-back", () => {
    const first = act(tetrisReady(newGame({ seed: 5 })), "hard");
    expect(first.lastClear).toEqual({ lines: 4, rows: [36, 37, 38, 39], tspin: "none", b2b: false, combo: 0, points: 800 });
    const second = act(tetrisReady(first), "hard");
    expect(second.lastClear).toEqual({ lines: 4, rows: [36, 37, 38, 39], tspin: "none", b2b: true, combo: 1, points: 1250 });
    const single = act(singleReady(second), "hard");
    expect(single.lastClear).toEqual({ lines: 1, rows: [39], tspin: "none", b2b: false, combo: 2, points: 200 });
    const third = act(tetrisReady(single), "hard");
    expect(third.lastClear).toEqual({ lines: 4, rows: [36, 37, 38, 39], tspin: "none", b2b: false, combo: 3, points: 950 });
    expect(third.score).toBe(800 + 1250 + 200 + 950);
    expect(third.lines).toBe(13);
    expect(level(third)).toBe(2);
    expect(act({ ...third, board: floor([]) }, "hard").combo).toBe(-1);
  });

  test("a clear that leaves nothing adds the perfect clear's points, more for a back-to-back Tetris", () => {
    // Each piece fills exactly what its board lacks.
    const last: Record<number, [string[], Piece]> = {
      1: [["IIIIII...."], { kind: "I", rot: 0, x: 6, y: 38 }],
      2: [["IIIIIIII..", "IIIIIIII.."], { kind: "O", rot: 0, x: 8, y: 38 }],
      3: [["IIIIIIII..", "IIIIIIIII.", "IIIIIIIII."], { kind: "L", rot: 3, x: 8, y: 37 }],
      4: [Array(4).fill("IIIIIIIII."), { kind: "I", rot: 1, x: 7, y: 36 }],
    };
    const clear = (rows: number, game: Partial<Game> = {}) => {
      const [board, active] = last[rows]!;
      return act(place({ ...newGame({ seed: 5 }), ...game }, { board: floor(board), active }), "hard").lastClear!.points;
    };
    expect([1, 2, 3, 4].map((rows) => clear(rows))).toEqual([100 + 800, 300 + 1200, 500 + 1800, 800 + 2000]);
    expect(clear(4, { b2b: true })).toBe(1200 + 3200);
    expect(clear(4, { lines: 10 })).toBe(2 * (800 + 2000));
  });

  test("soft drop scores 1 per row and hard drop 2 per row", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "O", rot: 0, x: 4, y: 20 } });
    const soft = act(game, "soft");
    expect(soft.active.y).toBe(21);
    expect(soft.score).toBe(1);
    expect(act(soft, "hard").score).toBe(1 + 2 * 17);
  });
});

describe("timing", () => {
  // Lands by gravity, so the lock delay starts the way it does in play.
  const grounded = () => tick(place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 3, y: 37 } }), 1000);

  test("gravity drops one row per second at level 1", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 3, y: 20 } });
    expect(tick(game, 999).active.y).toBe(20);
    expect(tick(tick(game, 999), 1).active.y).toBe(21);
  });

  test("a grounded piece locks after the lock delay", () => {
    const waiting = tick(grounded(), LOCK_DELAY_MS - 1);
    expect(waiting.board[HEIGHT - 1]).toBe("..........");
    expect(tick(waiting, 1).board[HEIGHT - 1]).toBe("...TTT....");
  });

  test("after landing, moves restart the lock delay, and the 15th locks the piece at once", () => {
    let game = grounded();
    for (let i = 1; i < MAX_LOCK_RESETS; i++) game = tick(act(game, i % 2 ? "right" : "left"), LOCK_DELAY_MS - 100);
    expect(game.stats.pieces).toBe(0);
    expect(act(game, "right").stats.pieces).toBe(1);
  });

  test("moves in the air after landing count too, and with none left the piece locks on the first surface it touches", () => {
    // One step right of the ledge the T hangs in the air, so the last moves are made there.
    const board = floor(["IIIII.....", "IIIII.....", "IIIII.....", "IIIII....."]);
    let game = tick(place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 33 } }), 1000);
    expect(game.lockMs).toBe(0);
    for (let i = 1; i < MAX_LOCK_RESETS - 2; i++) game = act(game, i % 2 ? "left" : "right");
    game = act(act(act(game, "right"), "right"), "right");
    expect(game).toMatchObject({ lockMs: null, resets: MAX_LOCK_RESETS, stats: { pieces: 0 } });
    // A lower row gives the moves back, so this one lands and waits as usual.
    const fallen = tick(game, 1000);
    expect(fallen).toMatchObject({ resets: 0, stats: { pieces: 0 } });
    // Coming down to the row it had already reached does not.
    const back = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 3, y: 37 } });
    expect(tick({ ...back, lowest: HEIGHT - 1, resets: MAX_LOCK_RESETS }, 1000).stats.pieces).toBe(1);
  });

  test("turning a piece on the spot does not count as reaching a lower row", () => {
    // Point down, the T stands on one cell; turned point up it hangs a row higher and comes down to where it was.
    let game = tick(place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 2, x: 3, y: 36 } }), 1000);
    game = tick(act(act(game, "cw"), "cw"), 1000);
    expect(game.active).toMatchObject({ rot: 0 });
    expect(game.resets).toBe(2);
  });

  test("gravity never slows down, however high the level", () => {
    const intervals = Array.from({ length: 400 }, (_, i) => gravityInterval(i + 1));
    expect(intervals[0]).toBe(1000);
    expect(intervals.every((ms, i) => ms > 0 && (i === 0 || ms <= intervals[i - 1]!))).toBe(true);
  });
});

describe("game over", () => {
  test("block out: the next piece cannot spawn", () => {
    const board = floor(Array(19).fill(".IIIIIIIII"));
    const over = act(place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 19 } }), "hard");
    expect(over.over).toBe(true);
    expect(act(over, "left")).toBe(over);
    expect(tick(over, 10_000)).toBe(over);
  });

  test("lock out: a piece locks entirely above the visible field", () => {
    const board = floor(Array(20).fill(".IIIIIIIII"));
    expect(act(place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 18 } }), "hard").over).toBe(true);
  });
});

describe("stats", () => {
  test("count play time, locked pieces, and clears by kind, with a T-spin counted as a T-spin", () => {
    const ready = (game: Game, rows: string[]) => place(game, { board: floor(rows), active: { kind: "I", rot: 1, x: 7, y: 36 } });
    let game = act(ready(newGame({ seed: 5 }), Array(4).fill("IIIIIIIII.")), "hard");
    game = act(ready(game, ["IIIIIIIII."]), "hard");
    game = act(ready(game, ["IIIIIIIII.", "IIIIIIIII."]), "hard");
    game = tick(tick(game, 250), 750);
    expect(game.stats).toEqual({ timeMs: 1000, pieces: 3, single: 1, double: 1, triple: 0, tetris: 1, tspin: 0 });
    expect(pps(game)).toBe("3.00");

    const board = floor([".....I....", "..........", "IIIII.IIII", "IIII..IIII", "IIIII.IIII"]);
    const tspin = act(act(place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 35 } }), "ccw"), "hard");
    expect(tspin.stats).toMatchObject({ triple: 0, tspin: 1, pieces: 1 });
  });

  test("play time reads as m:ss, with hours once there are any", () => {
    expect(clockTime(0)).toBe("0:00");
    expect(clockTime(83_999)).toBe("1:23");
    expect(clockTime(3_723_000)).toBe("1:02:03");
  });
});

/** A session already playing `game`, with key releases on or off. */
function playing(game: Game, releases = false): Session {
  return { ...newSession({ game, best: 0, ghost: true, startLevel: 1 }), phase: { kind: "playing" }, releases };
}
const press = (session: Session, key: string) => input(session, { key, type: "press", seed: 11 });

describe("session", () => {
  test("enter on the title counts down 3, 2, 1, GO, then play starts", () => {
    let session = press(newSession({ game: null, best: 0, ghost: true, startLevel: 1 }), "enter");
    expect(session.phase).toEqual({ kind: "countdown", ms: COUNTDOWN_MS });
    const labels = [0, 500, 1000, 1500].map((elapsed) => countdownLabel(COUNTDOWN_MS - elapsed));
    expect(labels).toEqual(["3", "2", "1", "GO"]);
    session = step(session, COUNTDOWN_MS - 1);
    expect(session.phase.kind).toBe("countdown");
    expect(step(session, 1).phase).toEqual({ kind: "playing" });
  });

  test("the title offers to continue only a started game", () => {
    const fresh = newGame({ seed: 4 });
    expect(resumable(fresh)).toBe(false);
    const started = tick(fresh, 10);
    expect(press(newSession({ game: started, best: 0, ghost: true, startLevel: 1 }), "enter").game).toBe(started);
    expect(press(newSession({ game: started, best: 0, ghost: true, startLevel: 1 }), "n").game).not.toBe(started);
  });

  test("← and → on the title choose the level new games start at, from 1 to 15, and a restart keeps the game's own", () => {
    const title = newSession({ game: null, best: 0, ghost: true, startLevel: 14 });
    const last = press(press(title, "right"), "right");
    expect(last.startLevel).toBe(15);
    expect(level(press(last, "enter").game)).toBe(15);
    expect(press(newSession({ game: null, best: 0, ghost: true, startLevel: 1 }), "left").startLevel).toBe(1);
    const resumed = press(newSession({ game: tick(newGame({ seed: 4, start: 7 }), 10), best: 0, ghost: true, startLevel: 2 }), "enter");
    expect(level(resumed.game)).toBe(7);
    const paused = press(step(resumed, COUNTDOWN_MS), "p");
    expect(level(press(paused, "r").game)).toBe(7);
  });

  test("a game started at level 4 reaches level 5 at 40 lines, as the Guideline's example does", () => {
    const at = (lines: number) => level({ ...newGame({ seed: 1, start: 4 }), lines });
    expect([0, 10, 39, 40, 49, 50].map(at)).toEqual([4, 4, 4, 5, 5, 6]);
  });

  test("a line clear freezes the game for the flash, and its callout fades, then goes", () => {
    const ready = place(newGame({ seed: 5 }), { board: floor(Array(4).fill("IIIIIIIII.")), active: { kind: "I", rot: 1, x: 7, y: 36 } });
    const cleared = press(playing(ready), "space");
    expect(cleared.flash).toEqual({ rows: [36, 37, 38, 39], born: 0 });
    expect(cleared.callouts).toEqual([{ kind: "clear", clear: cleared.game.lastClear!, perfect: true, born: 0 }]);

    const frozen = step(press(cleared, "left"), FLASH_MS - 1);
    expect(frozen.game).toBe(cleared.game);
    const resumed = step(frozen, 1);
    expect(resumed.flash).toBeNull();

    expect([0, CALLOUT_MS * 0.5, CALLOUT_MS * 0.75, CALLOUT_MS].map(calloutStage)).toEqual(["fresh", "steady", "fading", null]);
    expect(step(resumed, CALLOUT_MS - FLASH_MS - 1).callouts).toHaveLength(1);
    expect(step(resumed, CALLOUT_MS - FLASH_MS).callouts).toEqual([]);
  });

  test("the flash shows the board as it was before the clear collapsed it", () => {
    const board = floor(["..T.......", "IIIIIIIII.", ".L........", "IIIIIIIII."]);
    const cleared = act(place(newGame({ seed: 5 }), { board, active: { kind: "I", rot: 1, x: 7, y: 36 } }), "hard");
    const { board: before, flashing } = beforeClear(cleared.board, cleared.lastClear!.rows);
    expect(before.slice(-4)).toEqual(["..T......I", "##########", ".L.......I", "##########"]);
    expect([...flashing]).toEqual([37, 39]);
    expect([0, 0.3, 0.65, 1].map((p) => Array.from({ length: 10 }, (_, x) => (wiped({ x, progress: p }) ? "." : "#")).join(""))).toEqual([
      "##########",
      "##########",
      "##......##",
      "..........",
    ]);
  });

  test("reaching ten lines calls out the new level", () => {
    const ready = place({ ...newGame({ seed: 5 }), lines: 9 }, { board: floor(["IIIIIIIII."]), active: { kind: "I", rot: 1, x: 7, y: 36 } });
    const session = press(playing(ready), "space");
    expect(session.callouts.map((callout) => callout.kind)).toEqual(["level", "clear"]);
    expect(session.callouts[0]).toMatchObject({ level: 2 });
  });

  test("with key releases, a held shift waits DAS, repeats every ARR, and stops on release", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 6, y: 20 } });
    let session = press(playing(game, true), "left");
    expect(session.game.active.x).toBe(5);
    session = step(session, DAS_MS - 1);
    expect(session.game.active.x).toBe(5);
    session = step(session, 1);
    expect(session.game.active.x).toBe(4);
    session = step(session, ARR_MS * 2);
    expect(session.game.active.x).toBe(2);
    session = step(input(session, { key: "left", type: "release", seed: 0 }), 500);
    expect(session.game.active.x).toBe(2);
    expect(input(session, { key: "left", type: "repeat", seed: 0 })).toBe(session);
  });

  test("with both directions held, letting the later one go moves the piece back the other way after the delay", () => {
    const release = (session: Session, key: string) => input(session, { key, type: "release", seed: 0 });
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 4, y: 20 } });
    const both = press(press(playing(game, true), "left"), "right");
    expect(both.game.active.x).toBe(4);
    const still = release(both, "right");
    expect(step(still, DAS_MS - 1).game.active.x).toBe(4);
    expect(step(still, DAS_MS).game.active.x).toBe(3);
    expect(step(release(still, "left"), 400).game.active.x).toBe(4);
    // Letting go of the earlier one changes nothing for the later one.
    expect(step(release(both, "left"), DAS_MS).game.active.x).toBe(5);
    expect(step(release(release(both, "left"), "right"), 400).game.active.x).toBe(4);
  });

  test("a held ↓ falls 20 times as fast as the level", () => {
    const fall = (lines: number, ms: number) => {
      const game = place({ ...newGame({ seed: 1 }), lines }, { board: floor([]), active: { kind: "T", rot: 0, x: 4, y: 20 } });
      const pressed = press(playing(game, true), "down");
      let session = pressed;
      for (let t = 0; t < ms; t += 10) session = step(session, 10);
      return session.game.active.y - pressed.game.active.y;
    };
    expect(fall(0, 500)).toBe(10); // 1000 ms a row at level 1
    expect(fall(40, 100)).toBe(5); // 355 ms at level 5
  });

  test("with key releases, ← or ↓ pressed during the flash or the countdown repeats once it ends while held", () => {
    const ready = place(newGame({ seed: 5 }), { board: floor(Array(4).fill("IIIIIIIII.")), active: { kind: "I", rot: 1, x: 7, y: 36 } });
    const cleared = press(playing(ready, true), "space");
    const frozen = step(press(cleared, "left"), FLASH_MS);
    expect(frozen.game).toBe(cleared.game);
    const x = frozen.game.active.x;
    expect(step(frozen, DAS_MS).game.active.x).toBe(x - 1);

    const counting = { ...playing(place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 6, y: 20 } }), true), phase: { kind: "countdown", ms: COUNTDOWN_MS } } as const;
    const waiting = step(press(press(counting, "right"), "down"), COUNTDOWN_MS);
    expect(waiting.game.active).toMatchObject({ x: 6, y: 20 });
    expect(step(waiting, DAS_MS).game.active).toMatchObject({ x: 7 });
    expect(step(waiting, DAS_MS).game.active.y).toBeGreaterThan(20);
  });

  test("without key releases, only the terminal's own presses and repeats move", () => {
    const game = place(newGame({ seed: 1 }), { board: floor([]), active: { kind: "T", rot: 0, x: 6, y: 20 } });
    const held = step(press(playing(game), "left"), 500);
    expect(held.game.active.x).toBe(5);
    expect(input(held, { key: "left", type: "repeat", seed: 0 }).game.active.x).toBe(4);
  });

  test("pause stops the game; resuming counts down again", () => {
    const paused = press(playing(newGame({ seed: 2 })), "p");
    expect(paused.phase).toEqual({ kind: "paused" });
    expect(needsClock(paused)).toBe(false);
    expect(step(paused, 5000).game).toBe(paused.game);
    expect(press(paused, "g").ghost).toBe(false);
    expect(press(paused, "p").phase).toEqual({ kind: "countdown", ms: COUNTDOWN_MS });
  });

  test("restarting from pause keeps the abandoned game's score as the best", () => {
    const paused = press({ ...playing({ ...newGame({ seed: 2 }), score: 9000 }), best: 100 }, "p");
    expect(press(paused, "r")).toMatchObject({ best: 9000, newBest: false });
  });

  test("topping out records a new best, and r waits for the curtain before a new game", () => {
    const board = floor(Array(19).fill(".IIIIIIIII"));
    const doomed = { ...place(newGame({ seed: 1 }), { board, active: { kind: "T", rot: 0, x: 3, y: 19 } }), score: 500 };
    const over = press({ ...playing(doomed), best: 400 }, "space");
    expect(over.phase).toEqual({ kind: "over", at: 0 });
    expect(over).toMatchObject({ best: 500, newBest: true });
    expect(press(over, "r")).toBe(over);
    const settled = step(over, CURTAIN_MS);
    expect(needsClock(settled)).toBe(false);
    expect(press(settled, "space")).toBe(settled);
    const again = press(settled, "r");
    expect(again.phase.kind).toBe("countdown");
    expect(again.game.score).toBe(0);
  });
});

describe("palette", () => {
  // Guideline hues in OKLCH, as palette.ts aims for them.
  const TARGET: Record<Kind, number> = { Z: 25, L: 55, O: 95, S: 145, I: 200, J: 260, T: 305 };
  const themes = join(import.meta.dir, "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme");

  test.each(["dark", "light"])("pi's own %s theme gives seven distinct colors near the Guideline's", (name) => {
    const json = JSON.parse(readFileSync(join(themes, `${name}.json`), "utf8")) as { vars: Record<string, string>; colors: Record<string, string> };
    const colors = Object.fromEntries(Object.entries(json.colors).map(([token, value]) => [token, parseColor(json.vars[value] ?? value)]));
    const palette = piecePalette(colors);
    const colorOf = (kind: Kind) => colors[palette[kind]]!;
    expect(new Set(KINDS.map((kind) => colorToHex(colorOf(kind))))).toHaveProperty("size", 7);
    for (const kind of KINDS) {
      const d = Math.abs(colorToOklch(colorOf(kind)).h - TARGET[kind]) % 360;
      expect(Math.min(d, 360 - d)).toBeLessThan(40);
    }
  });

  test("a theme without hues draws every piece in its text color", () => {
    const gray = parseColor("#888888");
    expect(new Set(Object.values(piecePalette({ text: parseColor("#eeeeee"), accent: gray, error: gray })))).toEqual(new Set(["text"]));
  });
});

describe("render", () => {
  const theme = ansi;
  const palette = Object.fromEntries(KINDS.map((kind) => [kind, "accent"])) as Palette;
  const plain = (lines: string[]) => lines.map((line) => Bun.stripANSI(line));

  const ready = place(newGame({ seed: 5 }), { board: floor(Array(4).fill("IIIIIIIII.")), active: { kind: "I", rot: 1, x: 7, y: 36 } });
  const stats = { ...ready.stats, timeMs: 36_000_000, pieces: 99_999 };
  // A Tetris that starts the flash, with every panel at its widest.
  const busy = press({ ...playing({ ...ready, hold: "T", holdUsed: true, score: 99_999_000, combo: 5, stats }), best: 12_345_678 }, "space");
  const screens = {
    title: newSession({ game: null, best: 120, ghost: true, startLevel: 1 }),
    "title with a saved game": newSession({ game: busy.game, best: 120, ghost: false, startLevel: 1 }),
    countdown: { ...busy, phase: { kind: "countdown", ms: 300 } },
    flash: step(busy, FLASH_MS / 2),
    "callouts and level up": {
      ...step(busy, FLASH_MS),
      callouts: [...busy.callouts, { kind: "level", level: 12, born: 0 }, { kind: "clear", clear: { lines: 2, rows: [38, 39], tspin: "mini", b2b: true, combo: 5, points: 123_456 }, perfect: false, born: 0 }],
    },
    paused: press(step(busy, FLASH_MS), "p"),
    curtain: { ...busy, phase: { kind: "over", at: 0 }, clock: CURTAIN_MS / 2 },
    "game over": { ...busy, phase: { kind: "over", at: 0 }, clock: CURTAIN_MS, newBest: true },
  } satisfies Record<string, Session>;

  for (const [name, session] of Object.entries(screens)) {
    test(`${name}: exactly ${ROWS} lines within every width, in both languages`, () => {
      for (const text of Object.values(TEXT)) {
        for (const width of [MIN_WIDTH, 60, WIDE_WIDTH - 1, WIDE_WIDTH, 120, 200]) {
          const lines = renderTetris({ session, theme, palette, text, width });
          expect(lines).toHaveLength(ROWS);
          for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        }
      }
    });
  }

  test("each screen shows what the player needs", () => {
    const show = (session: Session, width = WIDE_WIDTH) => plain(renderTetris({ session, theme, palette, text: TEXT.en, width })).join("\n");
    expect(show(screens.title)).toContain("start");
    expect(show(screens.title)).not.toContain("continue");
    expect(show(screens["title with a saved game"])).toContain(`saved: ${busy.game.score.toLocaleString("en-US")} · level 1`);
    expect(show(screens.paused)).toContain("PAUSED");
    expect(show(screens.paused)).not.toContain("██████████"); // the board is hidden while paused
    expect(show(screens["game over"])).toContain("NEW BEST!");
    expect(show(screens["callouts and level up"])).toContain("T-SPIN MINI");
    expect(show(screens["callouts and level up"])).toContain("LEVEL UP");
    expect(show(screens["callouts and level up"])).toContain("10:00:00");
    expect(show(busy)).toContain("█".repeat(WIDTH * 2)); // a cleared row, before the wipe
    // The README's 80 columns.
    expect([44, 79, 80, 200].map((width) => show(screens.flash, width).includes("STATS"))).toEqual([false, false, true, true]);
  });

  test("callouts are readable whole in the narrow column too", () => {
    const shown = (text: (typeof TEXT)["en"], callout: Callout) =>
      plain(renderTetris({ session: { ...step(busy, FLASH_MS), callouts: [callout] }, theme, palette, text, width: MIN_WIDTH })).map((line) => line.slice(0, 10)).join("\n");
    const clear: Callout = { kind: "clear", clear: { lines: 2, rows: [38, 39], tspin: "mini", b2b: true, combo: 0, points: 1600 }, perfect: true, born: 0 };
    for (const text of Object.values(TEXT)) {
      for (const word of [text.perfect, text.tspin, text.mini, text.clears[2], text.b2b, "+1,600"]) expect(shown(text, clear)).toContain(word);
      expect(shown(text, { kind: "level", level: 12, born: 0 })).toContain(text.levelUp);
    }
  });

  test("a terminal below the minimum says what it needs", () => {
    const lines = renderTooSmall({ width: 30, rows: 10, theme, text: TEXT.en });
    expect(plain(lines).join(" ")).toContain("44×24");
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
  });
});

/** Opens /tetris over these session entries, renders once, presses `keys`, then quits with q; returns the screen and what was saved. */
async function openTetris(data: unknown[], keys: string[] = [], branch = data): Promise<{ text: string; written: unknown[] }> {
  const handlers = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const written: unknown[] = [];
  const appendEntry = (_type: string, entry: unknown) => written.push(entry);
  const pi = { on: () => {}, registerCommand: (name: string, { handler }: { handler: never }) => handlers.set(name, handler), appendEntry };
  createTetris(pi as never, silentBooth()).register();
  const entries = (saves: unknown[]) => saves.map((entry) => ({ type: "custom", customType: "@dayjobdoor/pi-tetris", data: entry }));
  let lines: string[] = [];
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, colors: { text: parseColor("#eeeeee") } };
  const tui = { terminal: { rows: ROWS }, requestRender: () => {} };
  await handlers.get("tetris")!("", {
    mode: "tui",
    sessionManager: { getEntries: () => entries(data), getBranch: () => entries(branch) },
    ui: {
      custom: async (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void }) => {
        const view = factory(tui, theme, {}, () => {});
        lines = view.render(MIN_WIDTH);
        for (const key of [...keys, "q"]) view.handleInput(key);
      },
    },
  });
  return { text: lines.join("\n"), written };
}

describe("what the DJ hears", () => {
  const well = floor(["IIIIIIIII.", "IIIIIIIII.", "IIIIIIIII.", "IIIIIIIII."]);
  const upright: Piece = { kind: "I", rot: 1, x: 7, y: 20 };
  const drop = (game: Game) => {
    const before = playing(game);
    return soundOf(before, input(before, { key: "space", type: "press", seed: 0 }));
  };

  test("each kind of landing has its own sound, and moving none", () => {
    const start = newGame({ seed: 1 });
    expect(drop(place(start, { board: floor([]), active: upright }))).toBe("lock");
    expect(drop(place(start, { board: floor(["IIIIIIIII."]), active: upright }))).toBe("clear");
    expect(drop(place(start, { board: well, active: upright }))).toBe("tetris");
    expect(drop({ ...place(start, { board: floor(["IIIIIIIII."]), active: upright }), lines: 9 })).toBe("level");
    const before = playing(start);
    expect(soundOf(before, input(before, { key: "left", type: "press", seed: 0 }))).toBeUndefined();
  });

  test("the music follows the level while one plays, is turned down in a pause and let go at the end", async () => {
    const booth = silentBooth();
    const scenes: unknown[] = [];
    booth.scene = (scene) => scenes.push(scene);
    const { promise: closed, resolve: close } = Promise.withResolvers<void>();
    const pi = { on: () => {}, registerCommand: () => {}, appendEntry: () => {} };
    await createTetris(pi as never, booth).open({
      mode: "tui",
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      ui: {
        custom: async (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void }) => {
          const theme = { ...ansi, colors: { text: parseColor("#eeeeee") } };
          const view = factory({ terminal: { rows: ROWS }, requestRender: () => {} }, theme, {}, close);
          view.render(MIN_WIDTH);
          for (const key of [...Array(10).fill("\x1b[C"), "\r"]) view.handleInput(key);
          await waitFor("the countdown to end", () => Bun.deepEquals(scenes.at(-1), { tempo: tempo(11), hush: false }), 15_000);
          view.handleInput("p");
          expect(scenes.at(-1)).toEqual({ tempo: 1, hush: true });
          view.handleInput("q");
          expect(scenes.at(-1)).toBeUndefined();
        },
      },
    } as never);
    await closed;
  });

  test("the music is as recorded at level 1 and never more than a third faster", () => {
    expect([1, 2, 11, 17, 40].map(tempo)).toEqual([1, 1.02, 1.2, 1.32, 1.32]);
  });
});

describe("saves", () => {
  const game = { ...tick(newGame({ seed: 4 }), 10), score: 4321 };

  test("a save written by version 1 is still resumed", async () => {
    // What /tetris itself wrote after a short game; never regenerate it to match a changed GameSchema.
    const save: unknown = JSON.parse(readFileSync(join(import.meta.dir, "tetris-save-v1.json"), "utf8"));
    const { text, written } = await openTetris([save], ["\r"]);
    expect(text).toContain("continue");
    expect(text).toContain("saved: 320");
    // Continued, not started anew: quitting right away has nothing new to save.
    expect(written).toEqual([]);
  });

  test("/tetris takes the best score from every valid save and the game from the latest valid one, skipping a malformed entry", async () => {
    const { text } = await openTetris([
      { version: 2, best: 7000, game, ghost: false, startLevel: 1 },
      { version: 2, best: 9999, game: null, ghost: "yes", startLevel: 1 },
    ]);
    expect(text).toContain("continue");
    expect(text).toContain("saved: 4,321");
    expect(text).toMatch(/BEST\s+7,000/);
  });

  test("an entry of another version or none is not resumed, but a later version's best score still counts", async () => {
    const { text, written } = await openTetris([
      { version: 2, best: 5000, game, ghost: false, startLevel: 1 },
      { version: 3, best: 8000, board: "new shape" },
      { best: 9000, game, ghost: false },
    ]);
    expect(text).toContain("continue");
    expect(text).toMatch(/BEST\s+8,000/);
    expect(written).toEqual([]);
    const { text: fresh, written: next } = await openTetris([{ version: 3, best: 8000, game, ghost: false, startLevel: 1 }]);
    expect(fresh).not.toContain("continue");
    expect(fresh).toMatch(/BEST\s+8,000/);
    expect(next).toEqual([]);
  });

  test("quitting saves what changed, and the next /tetris goes on from it", async () => {
    const { written } = await openTetris([{ version: 2, best: 7000, game, ghost: false, startLevel: 1 }], ["g"]);
    expect(written).toEqual([{ version: 2, best: 7000, game, ghost: true, startLevel: 1 }]);
    const { text, written: again } = await openTetris(JSON.parse(JSON.stringify(written)));
    expect(text).toContain("saved: 4,321");
    expect(again).toEqual([]);
  });

  test("the chosen starting level is there again next time", async () => {
    const { written } = await openTetris([], ["\x1b[C", "\x1b[C"]);
    expect(written).toEqual([{ version: 2, best: 0, game: null, ghost: true, startLevel: 3 }]);
    expect((await openTetris(written)).text).toMatch(/start level\s+3/);
  });

  test("the best score is the session's, the game the branch's", async () => {
    const here = { version: 2, best: 100, game, ghost: false, startLevel: 1 };
    const { text } = await openTetris([here, { version: 2, best: 9000, game: null, ghost: false, startLevel: 1 }], [], [here]);
    expect(text).toContain("saved: 4,321");
    expect(text).toMatch(/BEST\s+9,000/);
  });

  test("quitting without a change writes nothing", async () => {
    expect((await openTetris([{ version: 2, best: 7000, game, ghost: false, startLevel: 1 }])).written).toEqual([]);
    expect((await openTetris([])).written).toEqual([]);
  });
});
