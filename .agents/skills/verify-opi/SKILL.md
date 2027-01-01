---
name: verify-opi
description: "Play this checkout's opi in a real pi, in a throwaway home with the sound going nowhere, and keep the screens. Use after changing a screen, a key, a save or the music, or when something looks wrong in the terminal. Not for rules and logic: bun run check proves those."
---

# Verify opi

```bash
.agents/skills/verify-opi/scripts/opi.ts <run> [--lang en|ja] [--cols 110] [--rows 40] [--extra <extension path>] <<'E2'
Type "/opi shogi"
Sleep 500ms
Enter
Wait+Screen@20s /opponent/
Enter
Wait+Screen@10s /your move/
E2
```

- Needs the `pi` of `.mise.toml`, `vhs`, `ttyd` and `ffmpeg` on the PATH. The steps are vhs commands.
- `Wait+Screen@<s>s /<regex>/` is the check: the script exits 0 only when each text was seen. Wait for words only the new screen has.
- Keep `Sleep 500ms` between a command and `Enter`, or pi's completion takes the key.
- `--extra` loads another extension too, to see opi beside one with a footer or commands of its own.
- The player (it starts the default track by itself), then stopped:

  ```bash
  .agents/skills/verify-opi/scripts/opi.ts dj --cols 112 --rows 18 <<'E2'
  Type "/dj"
  Sleep 500ms
  Enter
  Wait+Screen@60s /▶ playing/
  Sleep 3s
  Screenshot dj.png
  Type "q"
  Sleep 1s
  Type "/dj stop"
  Sleep 500ms
  Enter
  Wait+Screen@20s /Stopped\./
  E2
  ```

- Songs by name come from YouTube, which often refuses with "confirm you're not a bot". Use the default track or a station.
- Evidence is in `/tmp/opi-verify/<run>-<time>/`: `screens.txt` has every screen in order, `end.png` the last, and `Screenshot name.png` any other.
- mpv plays to nothing here, so what is heard is not proved; the tempo, the hush and the loudness are, in `test/opi.test.ts`.
- On a busy machine starting mpv alone can take many seconds: give the first wait after `m` a minute.
