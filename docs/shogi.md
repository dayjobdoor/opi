# The shogi computer

The computer is part of opi: plain TypeScript, with no engine, network or data file behind it. The rules are in `extensions/shogi/position.ts` and `game.ts`, the thinking in `search.ts`. Playing, keys and rules: [Shogi in the README](../README.md#shogi).

## Levels

| Level | Looks ahead | Thinks for at most | Misjudges a move by up to |
|---|---|---|---|
| 1 beginner | 1 move | 0.5 s | 1.9 pawns |
| 2 casual | 2 moves | 1 s | 0.9 pawns |
| 3 club | 8 moves | 1.5 s, usually far less | nothing |
| 4 strong | as far as time allows | 2.5 s | nothing |
| 5 strongest | as far as time allows | 8 s | nothing |

A move here is one side's. Lines with checks and captures are followed further, others less far. When the best move turns out bad just as time runs out, the computer takes up to twice as long to find another. The hint (`t`) thinks as level 4 does.

The steps are uneven. In self-play level 4 won 20 of 20 games against level 3, so expect a jump there.

## How it chooses

It is an alpha-beta search that goes one move deeper at a time and answers with the best move so far.

- **Remembering**: a table of a million positions, kept from one move of a game to the next, so a position reached by another order of moves is not searched again.
- **What to try first**: the table's move, captures and promotions, then quiet moves that did well before, by themselves or as an answer to the move just played.
- **What to skip**: positions good enough even after passing the turn, late quiet moves at low depth, and exchanges that lose material. Late moves are looked at less deeply first, and again in full when they surprise.
- **Where to stop**: never in the middle of an exchange. Captures and promotions are played out before a position is judged.
- **Repetition**: a position that comes back even once counts as a draw, or as a loss for the side that forced it with checks. The game itself ends at the fourth.

## How it judges a position

The score is in hundredths of a pawn and adds up:

- the pieces, all but the pawn worth more in hand than on the board;
- where they stand, how freely bishops and rooks move, and how near the pieces are to either king;
- the danger to each king: squares around it attacked more than once, or attacked and left unguarded, pieces the enemy could drop there, an enemy rook or bishop close by, no square left to run to;
- pieces that could be taken for nothing or for something cheaper.

The weights for danger and loose pieces were fitted to the results of about 5,000 games it played against itself. For the first 23 moves it has a small random taste for each piece on each square, so that games do not repeat.

## Why it runs inside pi

pi can be a compiled binary or run on Node, where a worker thread cannot load a TypeScript file from a package. So the search pauses every few milliseconds and lets keys, music and the screen go on.

## What it lacks

No opening book, no endgame solver for long mates (one was tried and won no more games), no neural evaluation, no thinking on your time. It does not aim to match engines built for strength: with 100,000 positions a move each, it scored 10 of 24 against Fairy-Stockfish using its hand-written evaluation.

## Checked by

`test/shogi.test.ts` counts every line of play from known positions and compares with the published numbers, 719,731 for four moves from the opening.
