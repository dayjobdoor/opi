# Music: `/dj`

Music while you work: a player panel over [mpv](https://mpv.io), songs and URLs through [yt-dlp](https://github.com/yt-dlp/yt-dlp), internet radio from [radio-browser.info](https://www.radio-browser.info), and `dj_*` tools the agent can use when you ask it for music.

Needs `mpv` 0.33 or newer on the PATH pi runs with, and `yt-dlp` for searches and URLs (macOS: `brew install mpv yt-dlp`; Debian: `apt install mpv yt-dlp`). An mpv built without Lua (conda's) plays files and radio but not URLs or searches; the error says so.

## The player

`/dj` opens the player. When nothing is playing it starts opi's own track (`extensions/dj/123.mp3`).

<img src="../assets/dj.png" alt="The player: the track, its progress and volume, the queue and the keys" width="720">

| Key | Does |
|---|---|
| space | Pause or resume; plays the default track when stopped |
| n / p | Next or previous track |
| + / - | Volume up or down by 5 (0 to 130) |
| ← / → | Seek back or forward 10 s (not on live radio) |
| s | Ask for a song, URL or file and play it |
| r | Ask for a genre or station and tune in |
| q / esc | Close the panel; the music keeps playing |

The panel shows loading and error states, a LIVE badge for radio, and puts the queue beside the track from 100 columns up. Music keeps playing after the panel closes; pi's footer shows it as `♪ title · artist`. It stops with the pi session: when pi quits, and on `/new`, `/resume`, `/fork` and `/reload`.

## Inside the games

The player keeps going while you play, and follows the game: [The DJ follows the game](../README.md#the-dj-follows-the-game).

## Commands and tools

- `/dj <song, URL or path>` plays now; `/dj add …` queues; `/dj radio <genre or station>`; `/dj pause|stop|next|prev|vol <0-130>|np`. `pause` resumes too, and `np` says what is playing.
- Words are searched on YouTube; URLs go to yt-dlp (YouTube, SoundCloud, Bandcamp, ...); local files and folders play directly. Radio is searched by genre, then by name, most listened first.
- Tools: `dj_play`, `dj_radio`, `dj_control`, `dj_volume`, `dj_status` (returns `structuredContent`). They are `deferred`, so they take no room in the prompt; the model finds them through codemode or tool search.
- A failure shows yt-dlp's own reason. A yt-dlp installed while pi runs is found at the next play. When YouTube asks to confirm you are not a bot, pass cookies in yt-dlp's config (`~/.config/yt-dlp/config`, e.g. `--cookies-from-browser <browser>`).

Text you read is English or Japanese: `OPI_LANG=en|ja`, else the locale (`LC_ALL`, `LC_MESSAGES`, `LANG`).

## Network

`HTTP_PROXY` and `HTTPS_PROXY` are used for the radio directory and passed on to mpv and yt-dlp. Radio is looked up at `all.api.radio-browser.info` ([API](https://docs.radio-browser.info)); mpv is driven over its [JSON IPC](https://mpv.io/manual/stable/#json-ipc) socket.

## From another extension

The player publishes what is playing with `ctx.ui.setStatus("dj", "♪ title · artist")` (`❚❚` when paused, cleared when idle), so any custom footer can read it from `footerData.getExtensionStatuses().get("dj")`.
