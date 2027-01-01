import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { arr, bool, int, num, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-schema";
import { type AutocompleteItem, truncateToWidth } from "@earendil-works/pi-tui";
import { Booth, type BoothKey } from "./booth.ts";
import { MAX_VOLUME, Mpv, type NowPlaying, Superseded } from "./mpv.ts";
import { DjPanel, type PanelAction, type PanelPrompt, SEEK_SECONDS } from "./panel.ts";
import { describeEntry, resolveTarget, searchStations, type Target } from "./sources.ts";
import { t } from "../i18n.ts";

const PlayParams = obj({
  query: opt(str({ description: "Search words, URL or local path. Leave out for the default track." })),
  queue: opt(bool({ description: "Add at the end of the queue instead of playing now" })),
});
const RadioParams = obj({ query: str({ minLength: 1, description: "Genre or station name" }) });
const ControlParams = obj({ action: oneOf(["pause", "resume", "toggle", "stop", "next", "previous"]) });
const VolumeParams = obj({ level: int({ minimum: 0, maximum: MAX_VOLUME, description: "100 is unchanged" }) });
const StatusOutput = obj({
  status: oneOf(["idle", "loading", "playing", "paused"]),
  entry: opt(str({ description: "What is being opened while loading" })),
  title: opt(str()),
  artist: opt(str()),
  station: opt(str({ description: "Internet radio station" })),
  position: opt(num({ description: "Seconds played" })),
  duration: opt(num({ description: "Seconds; absent for live streams" })),
  volume: int({ minimum: 0, maximum: MAX_VOLUME }),
  queue: arr(obj({ entry: str(), current: bool() })),
});

type Action = Static<typeof ControlParams>["action"];

const VOLUME_STEP = 5;

const MUSIC: ToolNamespace = { name: "opi", aliases: ["music", "dj"], description: "Background music while the user works: songs, URLs, local files and internet radio, played with mpv." };

/** The player as the rest of opi uses it; `register` adds /dj and the tools. */
export interface Dj {
  booth: Booth;
  open: (ctx: ExtensionContext) => Promise<void>;
  register: () => void;
}

/** What plays in one line, for pi's footer. */
export function statusLine(now: NowPlaying): string | undefined {
  if (now.status === "idle") return undefined;
  if (now.status === "loading") return "♪ …";
  const text = [now.title, now.artist ?? now.station].filter(Boolean).join(" · ");
  return `${now.status === "paused" ? "❚❚" : "♪"} ${truncateToWidth(text, 48, "…")}`;
}

const NOTHING_PLAYING = () => t({ en: "Nothing is playing.", ja: "何も再生していません。" });

const SUBCOMMANDS: AutocompleteItem[] = [
  { value: "add ", label: "add", description: t({ en: "Add a song, URL or file at the end of the queue", ja: "曲・URL・ファイルをキューの最後に追加" }) },
  { value: "radio ", label: "radio", description: t({ en: "Tune in to a station by genre or name", ja: "ジャンルか局名でラジオを再生" }) },
  { value: "pause", label: "pause", description: t({ en: "Pause or resume", ja: "一時停止・再開" }) },
  { value: "stop", label: "stop", description: t({ en: "Stop and clear the queue", ja: "停止してキューを空にする" }) },
  { value: "next", label: "next", description: t({ en: "Skip to the next track", ja: "次の曲へ" }) },
  { value: "prev", label: "prev", description: t({ en: "Back to the previous track", ja: "前の曲へ" }) },
  { value: "vol ", label: "vol", description: t({ en: `Set the volume, 0 to ${MAX_VOLUME}`, ja: `音量 0〜${MAX_VOLUME}` }) },
  { value: "np", label: "np", description: t({ en: "Now playing and the queue", ja: "再生中の曲とキュー" }) },
];

export function createDj(pi: ExtensionAPI): Dj {
  let ui: ExtensionUIContext | undefined;
  let panel: DjPanel | undefined;
  let published: string | undefined;
  /** pi is closing the session: a play cut short by that is no failure to report. */
  let leaving = false;
  const mpv = new Mpv({
    onChange: (now) => {
      const line = statusLine(now);
      if (line !== published) ui?.setStatus("dj", (published = line));
      panel?.refresh();
      booth.changed();
    },
    onSkipped: failed,
  });
  const booth = new Booth({ mpv, press: (key) => void boothKey(key).catch((error: Error) => failed(error.message)) });
  let cwd = process.cwd();

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.ui;
    cwd = ctx.cwd;
    leaving = false;
  });
  pi.on("session_shutdown", async () => {
    leaving = true;
    panel?.dispose();
    await Promise.all([mpv.quit(), booth.quit()]);
    ui = undefined;
  });

  async function openTarget(target: Target): Promise<string | undefined> {
    try {
      return await mpv.play(target);
    } catch (error) {
      if (error instanceof Superseded) throw new Error(t({ en: "Stopped or replaced before it opened.", ja: "開く前に停止されたか、別の曲に替わりました。" }));
      throw error;
    }
  }

  async function play({ input, cwd, queue }: { input: string; cwd: string; queue: boolean }): Promise<string> {
    const target = resolveTarget({ input, cwd });
    if (queue) {
      await mpv.enqueue(target);
      return t({ en: `Queued: ${describeEntry(target)}`, ja: `キューに追加: ${describeEntry(target)}` });
    }
    const title = (await openTarget(target)) ?? input;
    return t({ en: `Playing: ${title}`, ja: `再生中: ${title}` });
  }

  async function radio(words: string): Promise<string> {
    const query = words.trim();
    // An empty search matches every station, so the world's most popular one would play.
    if (!query) throw new Error(t({ en: "Give a genre or a station name.", ja: "ジャンルか局名を指定してください。" }));
    const [station, ...others] = await searchStations({ query });
    if (!station) throw new Error(t({ en: `No working station matches "${query}".`, ja: `「${query}」に合う局が見つかりません。` }));
    await openTarget(station.url);
    const detail = [station.country, station.codec && (station.bitrate ? `${station.codec} ${station.bitrate} kbps` : station.codec)]
      .filter(Boolean)
      .join(", ");
    const more = others.length ? `\n${t({ en: "Other matches", ja: "ほかの候補" })}: ${others.map((s) => s.name).join(", ")}` : "";
    return `${t({ en: "Radio", ja: "ラジオ" })}: ${station.name}${detail ? ` (${detail})` : ""}${more}`;
  }

  /** False at the end of the queue; mpv refuses to go past it. An mpv that went away is an error, not the end. */
  const skip = (action: "next" | "previous"): Promise<boolean> =>
    mpv.command(action === "next" ? "playlist-next" : "playlist-prev").then(
      () => true,
      (error: unknown) => {
        if (!mpv.running) throw error;
        return false;
      },
    );
  const noTrack = (action: "next" | "previous"): string =>
    action === "next" ? t({ en: "This is the last track.", ja: "最後の曲です。" }) : t({ en: "This is the first track.", ja: "最初の曲です。" });

  async function control(action: Action): Promise<string> {
    if (action === "stop") return (await mpv.stop()) ? t({ en: "Stopped.", ja: "停止しました。" }) : NOTHING_PLAYING();
    if (!mpv.running) return mpv.now.status === "loading" ? t({ en: "mpv is still starting.", ja: "mpv を起動しています。" }) : NOTHING_PLAYING();
    // pause outlives the file in mpv: set while idle, it would silence the next queued track.
    if (["pause", "resume", "toggle"].includes(action) && mpv.now.status === "idle") return NOTHING_PLAYING();
    switch (action) {
      case "pause":
      case "resume":
        await mpv.command("set_property", "pause", action === "pause");
        return action === "pause" ? t({ en: "Paused.", ja: "一時停止しました。" }) : t({ en: "Resumed.", ja: "再開しました。" });
      case "toggle":
        await mpv.command("cycle", "pause");
        return (await mpv.command("get_property", "pause")) ? t({ en: "Paused.", ja: "一時停止しました。" }) : t({ en: "Resumed.", ja: "再開しました。" });
      case "next":
      case "previous":
        if (!(await skip(action))) return noTrack(action);
        return action === "next" ? t({ en: "Skipped.", ja: "次の曲へ進みました。" }) : t({ en: "Back one track.", ja: "前の曲へ戻りました。" });
    }
  }

  async function setVolume(level: number): Promise<string> {
    if (!Number.isFinite(level)) throw new Error(t({ en: `Give a volume from 0 to ${MAX_VOLUME}.`, ja: `音量は 0〜${MAX_VOLUME} で指定してください。` }));
    if (!mpv.running) return NOTHING_PLAYING();
    const clamped = Math.min(MAX_VOLUME, Math.max(0, Math.round(level)));
    await mpv.command("set_property", "volume", clamped);
    return t({ en: `Volume ${clamped}.`, ja: `音量 ${clamped}` });
  }

  async function status(): Promise<Static<typeof StatusOutput>> {
    const now = mpv.now;
    const queue = mpv.running && now.status !== "idle" ? await mpv.playlist() : [];
    const view = { ...now, volume: mpv.volume, queue: queue.map((entry) => ({ entry: entry.title ?? describeEntry(entry.filename), current: entry.current === true })) };
    // Drops the absent optional fields, which JSON cannot carry.
    return JSON.parse(JSON.stringify(view));
  }

  function describe(view: Static<typeof StatusOutput>): string {
    if (view.status === "idle") return NOTHING_PLAYING();
    const lines = view.queue.map(({ entry, current }, i) => {
      if (!current) return `  ${i + 1}. ${entry}`;
      return view.status === "loading" ? `… ${i + 1}. ${entry}` : `${view.status === "paused" ? "❚❚" : "▶"} ${i + 1}. ${view.title}`;
    });
    // mpv has no queue to show until it is up and has taken the file.
    if (!lines.length && view.entry) lines.push(`… ${view.entry}`);
    return `${lines.join("\n")}\n${t({ en: "Volume", ja: "音量" })} ${view.volume}`;
  }

  function failed(text: string): void {
    if (leaving) return;
    if (panel) panel.notify({ kind: "error", text });
    else if (booth.onStage) booth.trouble(text);
    else ui?.notify(text, "error");
  }

  /** Runs without blocking the caller. The panel shows by itself what now plays, so it is told only of a failure. */
  function background(work: Promise<string>): void {
    work.then(
      (message) => !panel && ui?.notify(message, "info"),
      (error: Error) => failed(error.message),
    );
  }

  async function panelAction({ action, cwd }: { action: PanelAction; cwd: string }): Promise<string | undefined> {
    switch (action) {
      case "toggle":
        if (mpv.now.status === "idle") background(play({ input: "", cwd, queue: false }));
        else await control("toggle");
        return undefined;
      case "next":
      case "previous":
        if (!mpv.running) return NOTHING_PLAYING();
        return (await skip(action)) ? undefined : noTrack(action);
      case "louder":
      case "quieter":
        // mpv adds and clamps (0 to volume-max, MAX_VOLUME), so quick presses do not race on the observed volume.
        if (mpv.running) await mpv.command("add", "volume", action === "louder" ? VOLUME_STEP : -VOLUME_STEP);
        return undefined;
      case "back":
      case "forward": {
        const now = mpv.now;
        if (now.status !== "playing" && now.status !== "paused") return NOTHING_PLAYING();
        if (now.duration === undefined) return t({ en: "A live stream cannot seek.", ja: "ライブ配信はシークできません。" });
        await mpv.command("seek", action === "forward" ? SEEK_SECONDS : -SEEK_SECONDS, "relative");
        return undefined;
      }
    }
  }

  /** A key pressed inside a game: the game shows what plays, so only a failure is said aloud. */
  async function boothKey(key: BoothKey): Promise<void> {
    if (key === "toggle" && mpv.now.status === "idle") await booth.start(() => play({ input: "", cwd, queue: false }));
    else await panelAction({ action: key, cwd });
  }

  async function openPanel(ctx: ExtensionContext): Promise<void> {
    if (mpv.now.status === "idle") background(play({ input: "", cwd: ctx.cwd, queue: false }));
    for (;;) {
      const next = await ctx.ui.custom<PanelPrompt | undefined>((tui, theme, _keybindings, done) => {
        panel = new DjPanel({
          tui,
          theme,
          read: () => ({ now: mpv.now, volume: mpv.volume, queue: mpv.queue }),
          act: (action) => panelAction({ action, cwd: ctx.cwd }),
          close: (choice) => {
            panel = undefined;
            done(choice);
          },
        });
        return panel;
      });
      if (!next) return;
      const words = await ctx.ui.input(
        next === "radio" ? t({ en: "Radio: a genre or station name", ja: "ラジオ: ジャンルか局名" }) : t({ en: "Play: a song or artist, a URL or a file", ja: "再生: 曲名・アーティスト、URL、ファイル" }),
        next === "radio" ? "lofi" : "daft punk",
      );
      if (words?.trim()) background(next === "radio" ? radio(words) : play({ input: words, cwd: ctx.cwd, queue: false }));
    }
  }

  const register = () => {
    pi.registerCommand("dj", {
      description: t({
        en: "Music while you work: /dj (player), /dj <song, URL or path>, add <song>, radio <genre>, pause|stop|next|prev|vol <n>|np",
        ja: "作業中の音楽: /dj (プレイヤー), /dj <曲名・URL・パス>, add <曲名>, radio <ジャンル>, pause|stop|next|prev|vol <n>|np",
      }),
      getArgumentCompletions: (prefix) => {
        // Nothing typed yet, or a word typed in full: no list, so Enter runs it instead of accepting a suggestion.
        if (!prefix || prefix.includes(" ") || SUBCOMMANDS.some((item) => item.label === prefix)) return null;
        const matches = SUBCOMMANDS.filter((item) => item.label.startsWith(prefix));
        return matches.length ? matches : null;
      },
      handler: async (args, ctx) => {
        const line = args.trim();
        const [word = "", ...rest] = line.split(/\s+/);
        const tail = rest.join(" ");
        if (word === "" && ctx.mode === "tui") return openPanel(ctx);
        try {
          const message = await (() => {
            // `/dj stop in the name of love` is a song to play, not a stop.
            switch (tail && ["np", "pause", "stop", "next", "prev"].includes(word) ? undefined : word) {
              case "":
                return mpv.now.status === "idle" ? play({ input: "", cwd: ctx.cwd, queue: false }) : status().then(describe);
              case "np":
                return status().then(describe);
              case "add":
                // Unlike a bare /dj, it names no track: opi's own would land in the queue unasked.
                if (!tail) throw new Error(t({ en: "Give a song, a URL or a file.", ja: "曲名・URL・ファイルのどれかを指定してください。" }));
                return play({ input: tail, cwd: ctx.cwd, queue: true });
              case "radio":
                return radio(tail);
              case "pause":
                return control("toggle");
              case "stop":
                return control("stop");
              case "next":
                return control("next");
              case "prev":
                return control("previous");
              case "vol":
                // Number("") is 0: a bare `/dj vol` must not mute.
                return setVolume(tail ? Number(tail) : Number.NaN);
              default:
                return play({ input: line, cwd: ctx.cwd, queue: false });
            }
          })();
          ctx.ui.notify(message, "info");
        } catch (error) {
          ctx.ui.notify((error as Error).message, "error");
        }
      },
    });

    // Deferred: the music tools stay out of every prompt; tool search finds them when the user asks the agent for music.
    // pi types execute()'s params from TypeBox's Static, so they are typed here from pi-schema's.
    pi.registerTool({
      name: "dj_play",
      label: "DJ: play",
      namespace: MUSIC,
      exposure: "deferred",
      promptSnippet: "Play a song, artist, URL or local file in the background (mpv)",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Put on music in the background with mpv: a song or artist to search on YouTube, a URL (YouTube, SoundCloud, Bandcamp, a stream) or a local file or folder. Set queue to add it at the end of the queue instead of replacing it.",
      parameters: PlayParams,
      async execute(_id, params: Static<typeof PlayParams>, _signal, _onUpdate, ctx) {
        return text(await play({ input: params.query ?? "", cwd: ctx.cwd, queue: params.queue === true }));
      },
    });

    pi.registerTool({
      name: "dj_radio",
      label: "DJ: radio",
      namespace: MUSIC,
      exposure: "deferred",
      promptSnippet: "Tune in to internet radio by genre or station name (radio-browser.info)",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description: "Tune in to an internet radio station from radio-browser.info, by genre (lofi, jazz, classical) or station name.",
      parameters: RadioParams,
      async execute(_id, params: Static<typeof RadioParams>) {
        return text(await radio(params.query));
      },
    });

    pi.registerTool({
      name: "dj_control",
      label: "DJ: control",
      namespace: MUSIC,
      exposure: "deferred",
      promptSnippet: "Pause, resume, stop or skip the background music",
      // stop discards the queue.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      description: "Pause, resume, stop or skip the music playing in the background. stop also clears the queue.",
      parameters: ControlParams,
      async execute(_id, params: Static<typeof ControlParams>) {
        return text(await control(params.action));
      },
    });

    pi.registerTool({
      name: "dj_volume",
      label: "DJ: volume",
      namespace: MUSIC,
      exposure: "deferred",
      promptSnippet: `Set the background music volume (0-${MAX_VOLUME})`,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description: "Turn the music playing in the background up or down, by setting its volume.",
      parameters: VolumeParams,
      async execute(_id, params: Static<typeof VolumeParams>) {
        return text(await setVolume(params.level));
      },
    });

    pi.registerTool({
      name: "dj_status",
      label: "DJ: now playing",
      namespace: MUSIC,
      exposure: "deferred",
      promptSnippet: "What the background music player is playing, its progress, queue and volume",
      annotations: { readOnlyHint: true, openWorldHint: false },
      description: "What song is playing now (title, artist, station, seconds played and duration), the queue and the volume.",
      parameters: obj({}),
      outputSchema: StatusOutput as never,
      async execute() {
        const view = await status();
        return { ...text(describe(view)), structuredContent: view };
      },
    });
  };
  return { booth, open: openPanel, register };
}

function text(message: string) {
  return { content: [{ type: "text" as const, text: message }], details: undefined };
}
