# opi

An arcade for [pi](https://pi.dev) with a DJ in it: shogi against a real opponent, Tetris, and music that follows the game. Three rooms, one package, no engine to install.

<img src="https://unpkg.com/@dayjobdoor/opi@1/assets/demo.gif" alt="From pi's prompt /opi opens the lobby and the music starts; a shogi game against the computer ends in checkmate, then a Tetris clears four lines" width="800">

## Install

```bash
pi install npm:@dayjobdoor/opi
```

pi stays as it is: opi adds the commands below and five music tools, and changes no setting, key or prompt of pi's; its footer gains a line while music plays.

To have the arcade only when you ask for it, use the `opi` command instead of installing the package into pi. It starts the `pi` on your PATH with opi in it and passes every argument on, with your usual pi login, settings and sessions:

```bash
npm install -g @dayjobdoor/opi
opi          # as pi
opi -c       # as pi -c
```

Music needs [mpv](https://mpv.io) 0.33 or newer on the PATH pi runs with, and [yt-dlp](https://github.com/yt-dlp/yt-dlp) for songs by name and URLs (macOS: `brew install mpv yt-dlp`, Debian: `apt install mpv yt-dlp`). The games play without either.

## Rooms

| Command | Opens |
|---|---|
| `/opi` | The lobby. Leaving a game brings you back to it |
| `/shogi` or `/opi shogi` | Shogi |
| `/tetris` or `/opi tetris` | Tetris |
| `/dj` or `/opi dj` | The player |

When another package already brings a `/shogi`, `/tetris` or `/dj`, it keeps the name and opi's is `/opi shogi`, `/opi tetris` or `/opi dj`. When `/dj` is taken, opi's music tools stay out too.

Unfinished games are saved in the pi session with `q` and offered again next time: `enter` goes on with one, `n` starts a new one in its place.

### The DJ follows the game

These keys work the music inside every game: `m` starts and pauses it, `<` `>` skip, `-` `+` set the volume.

- Tetris speeds the track up by 2% a level, 32% at most, at its own pitch. Live radio keeps its speed.
- Pausing Tetris turns the music down (mpv 0.38 or newer). Your volume setting is not touched.
- Pieces, captures, checks, line clears, wins and losses have sounds, made by opi itself. They play only while music does, at its volume, so opi never makes a noise you did not ask for.
- The wave in the lobby is the track's real loudness, measured by mpv.

### Shogi

<img src="https://unpkg.com/@dayjobdoor/opi@1/assets/shogi.png" alt="A game in progress on the large board" width="720">

- **The computer** has five levels. It is part of opi: alpha-beta search in TypeScript, with an evaluation fitted to its own games. Levels 1 and 2 misjudge on purpose, 3 looks eight moves ahead, 4 thinks for 2.5 seconds and 5 for 8. pi stays responsive meanwhile. How it thinks: [docs/shogi.md](https://unpkg.com/@dayjobdoor/opi@1/docs/shogi.md).
- **A friend** can play at the same keyboard, and there are six handicaps from lance to six pieces.
- **Rules**: all of them, including no mate by a dropped pawn, a draw at the fourth repetition, a loss for repeating by checks, winning by declaration with an entered king (27-point rule; the computer declares too), and a draw after 500 moves.
- **Beside the board**, from 76×23: the score sheet, both hands, and who stands better by the computer's last look.

| Key | Does |
|---|---|
| arrows, enter | Move the cursor; pick up a piece and put it down |
| tab | Next piece that can move, or next square it can go to |
| `p l n s g b r` | Take a pawn, lance, knight, silver, gold, bishop or rook from your hand |
| `y` / `n` | Promote or not, when it is yours to choose |
| `u` | Take back your last move and the reply |
| `t` | Hint |
| `f` / `k` | Turn the board; letters instead of kanji |
| `w` | Declare the win, when offered |
| `x` | Resign (asks first) |
| arrows, after the game | Look back: left and right a move at a time, up and down to the first and last |
| `enter`, after the game | Back to the menu |
| `esc` | Let go of a piece or a question; otherwise as `q` |
| `q` | Save and quit |

In pi's fullscreen mode you can click instead, on the menu and the questions too. The board grows with the terminal: 94×43 for large pieces on a ruled board, 86×33 for large pieces, 76×23 for the printed-diagram board, 42×19 at the least.

### Tetris

<img src="https://unpkg.com/@dayjobdoor/opi@1/assets/tetris.png" alt="Tetris with hold, next pieces, statistics and the music under it" width="720">

Guideline rules: SRS with wall kicks, 7-bag, hold, ghost, lock delay, T-spins, back-to-back and combos, from any level up to 15. Pieces take the colors of your pi theme. `←→` move, `↓` soft drop, `space` hard drop, `↑` or `x` and `z` rotate, `c` hold, `g` ghost, `p` pause. Needs 44×24. Every key, scoring and saving: [docs/tetris.md](https://unpkg.com/@dayjobdoor/opi@1/docs/tetris.md).

### Music

`/dj` opens the player. `/dj <song, URL or path>` plays, `/dj add …` queues, `/dj radio <genre or station>` tunes in, and `/dj pause|stop|next|prev|vol <0-130>|np` do what they say. You can also ask pi for music: the `dj_*` tools are found when needed and take no room in the prompt. The player's keys, and what to do when YouTube refuses: [docs/dj.md](https://unpkg.com/@dayjobdoor/opi@1/docs/dj.md).

## Language

English or Japanese, by your locale or `OPI_LANG=en|ja`.

## Development

In a checkout: `bun install` once, then `bun run check`. To see a change in a real pi: [verify-opi](https://github.com/dayjobdoor/opi/blob/main/.agents/skills/verify-opi/SKILL.md).

[MIT](https://github.com/dayjobdoor/opi/blob/main/LICENSE). The default track, `extensions/dj/123.mp3`, is dayjobdoor's own work (a sampled beat).
