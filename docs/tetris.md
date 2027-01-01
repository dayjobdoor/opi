# Tetris: `/tetris`

Guideline Tetris in your pi theme's colors. `q` saves the game in the session, so you can go back to work and pick it up later.

<img src="../assets/tetris.png" alt="A game with hold, score, the next five pieces and stats" width="600">

## Rules

- SRS rotation with the published wall kicks, including the I piece's own table.
- 7-bag randomizer, hold once per piece, five next pieces, and a ghost piece you can turn off.
- 500 ms lock delay. Once a piece has landed, each move or rotation restarts it, up to 15; after the 15th the piece locks as soon as it touches anything. Reaching a new lowest row gives all 15 back.
- Scoring: singles to Tetrises, T-spins and T-spin minis, back-to-back ×1.5, combos, perfect clears, and soft and hard drop points. The level goes up every 10 lines, and gravity follows the Guideline curve up to level 20.
- Start at any level from 1 to 15. A game started higher stays at its level until it has the lines that reach it from level 1: from level 4, level 5 comes at 40 lines.

## Screens

- **Title**: continue a saved game or start a new one, choose the starting level, turn the ghost on or off, and see your best score.
- **Countdown**: 3, 2, 1, GO before the game starts or resumes.
- **Play**: cleared rows flash and wipe from the middle. Line clears, T-spins, B2B, combos, perfect clears and level-ups appear beside the board and fade out.
- **Pause**: hides the board.
- **Game over**: the stack goes gray, then your score and best score are shown, with NEW BEST! when you beat it.

At 80 columns or wider, a stats panel shows time, pieces, pieces per second, and how many singles, doubles, triples, Tetrises and T-spins you made. The smallest terminal it fits is 44×24; below that, it tells you the size it needs.

## Keys

| Key | Action |
|---|---|
| ← → or h l, a d | move; on the title screen, the starting level |
| ↓ or j, s | soft drop |
| space | hard drop |
| ↑ or x, k, w | rotate clockwise |
| z | rotate counterclockwise |
| c | hold |
| g | ghost on or off |
| p | pause or resume |
| r | restart (paused or game over) |
| enter | start, continue, or retry |
| n | new game (title screen) |
| q or esc | save and quit |
| m, < >, - + | the music: start or pause, skip, volume |

In terminals that report key releases (the Kitty keyboard protocol: Kitty, Ghostty, WezTerm, foot, recent iTerm2), a held ← or → moves again after 167 ms and then every 33 ms, and a held ↓ falls 20 times as fast as the level does. Hold both ← and →, and the later one wins until you let it go. Other terminals move on each press and use the key repeat set in your OS.

## Saving

Saves are custom session entries (`@dayjobdoor/pi-tetris`) with a format version. `/tetris` offers to continue the latest save of this version or an earlier one on the current branch, and the best score is the highest across the whole session, including saves of a later version. Saving happens when you quit, when a game ends, and when pi shuts down, and only if something changed since the last save.

## Colors

For each piece, it uses the theme color closest to that piece's usual color: Z red, L orange, O yellow, S green, I cyan, J blue, and T purple. It skips gray colors and colors that would be too faint on the theme's background. Every color still comes from your theme, so the pieces look right on dark and light themes alike.
