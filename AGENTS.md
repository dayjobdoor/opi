# opi

A pi package: shogi, Tetris and a DJ. What each does: [README.md](README.md).

Run `bun run check` before committing. After changing a screen, look at it in a real pi: [verify-opi](.agents/skills/verify-opi/SKILL.md).

- The games know nothing of mpv. They tell the booth (`extensions/dj/booth.ts`) their scene and sounds, and pass it every key but `q` and escape first.
- Never change `ENTRY` in `extensions/tetris/tetris.ts` or `extensions/shogi/shogi.ts`: saved games are found by it. A changed save shape needs a new `version`.
- Shogi's rules are checked by published move counts. A change that alters one is wrong.
- Do not copy code from GPL shogi engines; opi is MIT.
- On-screen text exists in English and Japanese, both in the same change.
- Pushing a new `version` in `package.json` to `main` releases it: [release.yml](.github/workflows/release.yml) checks it, publishes it to npm and tags it. A published version can never be replaced.
