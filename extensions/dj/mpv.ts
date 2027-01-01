import { type ChildProcess, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arr, bool, compile, lit, map, num, obj, opt, type Static, str, union, unknown } from "@earendil-works/pi-schema";
import { t } from "../i18n.ts";
import { describeEntry, plain, type Target, trackTitle } from "./sources.ts";

/** mpv's own limit; 100 is as recorded. */
export const MAX_VOLUME = 130;

/** What is on air. Seconds; `duration` is absent for live streams, `station` only for internet radio. */
interface Track {
  title: string;
  artist?: string;
  station?: string;
  position?: number;
  duration?: number;
}

/** What the player is doing; a title exists only once mpv has opened something, `entry` is what it is opening. */
export type NowPlaying =
  | { status: "idle" }
  | { status: "loading"; entry?: string }
  | ({ status: "playing" | "paused" } & Track);

const PlaylistSchema = arr(obj({ id: opt(num()), filename: str(), title: opt(str()), current: opt(bool()) }, { open: true }));
export type QueueEntry = Static<typeof PlaylistSchema>[number];
const Playlist = compile(PlaylistSchema);
/** An entry as shown: a station's address or a remote playlist wrote these words. mpv plays by position, never by this name. */
const cleanEntry = (entry: QueueEntry): QueueEntry => ({ ...entry, filename: plain(entry.filename), ...(entry.title !== undefined && { title: plain(entry.title) }) });
export const Metadata = compile(map(str()));

interface Pending<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

/** play()'s file was stopped or replaced by another before it opened. */
export class Superseded extends Error {}
class TimedOut extends Error {}

/** A play() waiting for its file: `entries` are the playlist ids that count as its own, unknown until loadfile answers. */
interface Opening extends Pending<void> {
  target: Target;
  entries?: { first: number; last: number };
}

const LoadReply = compile(obj({ playlist_entry_id: num() }, { open: true }));
const YtdlResult = compile(obj({ status: opt(num()), stderr: opt(str()), error_string: opt(str()) }, { open: true }));

/** The lines mpv writes on its IPC socket that this client acts on; any other event parses too, as the last member. */
const IpcMessageSchema = union([
  obj({ request_id: num(), error: str(), data: opt(unknown()) }, { open: true }),
  obj({ event: lit("property-change"), name: str(), data: opt(unknown()) }, { open: true }),
  obj({ event: lit("file-loaded") }, { open: true }),
  obj({ event: lit("start-file"), playlist_entry_id: opt(num()) }, { open: true }),
  obj(
    {
      event: lit("end-file"),
      reason: str(),
      file_error: opt(str()),
      playlist_entry_id: opt(num()),
      playlist_insert_id: opt(num()),
      playlist_insert_num_entries: opt(num()),
    },
    { open: true },
  ),
  obj({ event: str() }, { open: true }),
]);
type IpcMessage = Static<typeof IpcMessageSchema>;
const IpcMessage = compile(IpcMessageSchema);

// ytdl_hook sets the result of each yt-dlp run here and deletes it right after, so it can only be observed, not read.
const YTDL_RESULT = "user-data/mpv/ytdl/json-subprocess-result";
const NO_YTDLP = t({
  en: "yt-dlp, which searches and sites like YouTube need, is not installed or cannot run (macOS: brew install yt-dlp, Debian: apt install yt-dlp)",
  ja: "検索や YouTube などのサイトに必要な yt-dlp が、入っていないか動きません (macOS: brew install yt-dlp, Debian: apt install yt-dlp)",
});
const EXITED_EARLY = t({ en: "mpv exited while starting", ja: "mpv が起動中に終了しました" });
const notPlayed = (why = t({ en: "unknown error", ja: "原因不明" })): string => t({ en: `mpv could not play it: ${why}`, ja: `mpv で再生できませんでした: ${why}` });
const OBSERVED = ["media-title", "pause", "volume", "time-pos", "duration", "metadata", "playlist", YTDL_RESULT] as const;

/** One mpv process driven over its JSON IPC socket; the playlist lives in mpv, so queueing and skipping are mpv's. */
export class Mpv {
  /** As mpv last said, kept for the next mpv: a restart must not change what the listener set. */
  #volume: number | undefined;
  /** Driven by mpv's events, not its properties: media-title is set as soon as a file starts opening. */
  #state: "idle" | "loading" | "loaded" = "idle";
  #title: string | undefined;
  /** mpv's own pause, which outlives the file and so stays apart from #state. */
  #paused = false;
  #position: number | undefined;
  #duration: number | undefined;
  #metadata: Record<string, string> = {};
  #queue: QueueEntry[] = [];
  #process: ChildProcess | undefined;
  #socket: Socket | undefined;
  #nextId = 1;
  #pending = new Map<number, Pending<unknown>>();
  #opening: Opening | undefined;
  /** The playlist entry mpv started last; file-loaded does not say which file it is about. */
  #entry: number | undefined;
  #buffer = "";
  #ytdlFailure: string | undefined;
  /** This mpv found no yt-dlp. It looks once and never again, so only a new one sees a yt-dlp installed since. */
  #ytdlMissing = false;
  #starting: Promise<Socket> | undefined;
  #release: (() => void) | undefined;
  #ytdl = false;

  readonly #onChange: (now: NowPlaying) => void;
  /** Told why a queued entry could not play; a file play() waits for rejects that call instead. */
  readonly #onSkipped: (reason: string) => void;
  readonly #extraArgs: readonly string[];
  readonly #openMs: number;

  constructor({
    onChange = () => {},
    onSkipped = () => {},
    extraArgs = [],
    openMs = 45_000,
  }: { onChange?: (now: NowPlaying) => void; onSkipped?: (reason: string) => void; extraArgs?: readonly string[]; openMs?: number } = {}) {
    this.#onChange = onChange;
    this.#onSkipped = onSkipped;
    this.#extraArgs = extraArgs;
    this.#openMs = openMs;
  }

  get running(): boolean {
    return this.#socket !== undefined;
  }

  get volume(): number {
    return this.#volume ?? 100;
  }

  /** The playlist as last observed, for display; `playlist()` asks mpv when the answer must be current. */
  get queue(): readonly QueueEntry[] {
    return this.#queue;
  }

  get now(): NowPlaying {
    // mpv says nothing until it is up, which on a busy machine takes seconds.
    if (this.#state === "idle") return this.#opening ? { status: "loading", entry: describeEntry(this.#opening.target) } : { status: "idle" };
    if (this.#state === "loading" || this.#title === undefined) {
      const current = this.#queue.find((entry) => entry.current);
      return { status: "loading", entry: current && (current.title ?? describeEntry(current.filename)) };
    }
    const station = this.#tag("icy-name");
    return {
      status: this.#paused ? "paused" : "playing",
      title: this.#title,
      artist: this.#tag("artist", "album_artist", "uploader", "channel"),
      station,
      position: this.#position,
      // An internet radio stream reports the length of what it has buffered as its duration.
      duration: station ? undefined : this.#duration,
    };
  }

  async playlist(): Promise<QueueEntry[]> {
    const answer = Playlist.validate(await this.command("get_property", "playlist"));
    if (!answer.ok) throw new Error(t({ en: "mpv sent a playlist of an unexpected shape.", ja: "mpv から想定外の形のキューが届きました。" }));
    return answer.value.map(cleanEntry);
  }

  /** Metadata keys differ in case by container (ID3 "artist", Vorbis "ARTIST"). */
  #tag(...keys: string[]): string | undefined {
    for (const [key, value] of Object.entries(this.#metadata)) {
      if (keys.includes(key.toLowerCase()) && value) return value;
    }
    return undefined;
  }

  async command(...args: unknown[]): Promise<unknown> {
    // Concurrent first calls share one start, so they cannot spawn two players.
    const socket = this.#socket ?? (await (this.#starting ??= this.#start().finally(() => (this.#starting = undefined))));
    return new Promise((resolve, reject) => this.#send(socket, args, { resolve, reject }));
  }

  #send(socket: Socket, command: unknown[], pending: Pending<unknown>): void {
    const request_id = this.#nextId++;
    this.#pending.set(request_id, pending);
    socket.write(`${JSON.stringify({ command, request_id })}\n`);
  }

  /** Adds to the end of the playlist; plays at once when nothing is playing. */
  async enqueue(target: Target): Promise<void> {
    if (this.#state === "idle") {
      this.#lookForYtdlpAgain();
      // A pause left over from before a stop would keep the new track silent.
      await this.command("set_property", "pause", false);
    }
    await this.command("loadfile", target, "append-play");
  }

  /** Replaces the playlist and resolves with the title once mpv has opened the file; rejects with Superseded when something else took its place. */
  async play(target: Target): Promise<string | undefined> {
    const { promise: loaded, resolve, reject } = Promise.withResolvers<void>();
    // Teardown rejects it even when a command below throws first and it is never awaited.
    loaded.catch(() => {});
    this.#opening?.reject(new Superseded("replaced before it opened"));
    this.#lookForYtdlpAgain();
    const opening: Opening = { target, resolve, reject };
    this.#opening = opening;
    this.#ytdlFailure = undefined;
    this.#onChange(this.now);
    try {
      // pause outlives the file in mpv; asking for something new means hearing it.
      await this.command("set_property", "pause", false);
      // While mpv starts, a later play() can overtake this one; loading now would replace its file.
      if (this.#opening === opening && this.#socket) this.#load(this.#socket, target, opening);
      await this.#opened(loaded, opening);
      // Asked, not taken from #title: mpv sends property changes after the events, so that one can still be the last file's.
      const title = await this.command("get_property", "media-title").catch(() => undefined);
      if (this.#opening !== opening) throw new Superseded("replaced as it opened");
      return typeof title === "string" ? trackTitle(plain(title)) : undefined;
    } finally {
      if (this.#opening === opening) this.#opening = undefined;
      this.#onChange(this.now);
    }
  }

  /** Ends an mpv that found no yt-dlp, when nothing it plays is wanted any more; the next command starts another. */
  #lookForYtdlpAgain(): void {
    if (this.#ytdlMissing) this.#teardown(new Error("mpv was started again"));
  }

  async #opened(loaded: Promise<void>, opening: Opening): Promise<void> {
    try {
      const seconds = this.#openMs / 1000;
      await withTimeout(loaded, this.#openMs, t({ en: `mpv did not open the stream within ${seconds} s`, ja: `mpv が ${seconds} 秒以内に開けませんでした` }));
    } catch (error) {
      if (error instanceof Superseded) throw error;
      const reason = this.#because((error as Error).message, opening.target);
      // Told now: a queued file that fails later fails for a reason of its own.
      this.#ytdlFailure = undefined;
      const noYtdl = !this.#ytdl && /^(ytdl|https?):/.test(opening.target);
      // Out of time, mpv is still at it, and would start playing what was just said to have failed.
      if (error instanceof TimedOut) await this.#giveUp(opening);
      const noLua = t({
        en: "(this mpv cannot run yt-dlp: it was built without Lua; use one that can, such as Homebrew's)",
        ja: "(この mpv は Lua なしで作られていて yt-dlp を動かせません。Homebrew 版などを使ってください)",
      });
      throw new Error(noYtdl ? `${reason} ${noLua}` : reason);
    }
  }

  /** Takes a play()'s own entries off the playlist, so that mpv goes on to what was queued after them. */
  async #giveUp(opening: Opening): Promise<void> {
    // An mpv that no longer answers must not keep play() from failing.
    const playlist = await withTimeout(this.playlist(), 1000, "mpv did not answer").catch(() => []);
    // A later play() has replaced the playlist these places are in.
    if (this.#opening !== opening) return;
    // From the end: the places before stay, and mpv does not start the next of them when the current one goes.
    for (let i = playlist.length - 1; i >= 0; i--) {
      if (this.#openingOf(playlist[i]!.id)) void this.command("playlist-remove", i).catch(() => {});
    }
  }

  /** Why a file did not open: mpv itself only says "unrecognized file format" when yt-dlp failed. */
  #because(reason: string, target = ""): string {
    // mpv tries yt-dlp on any URL it cannot open, a dead radio station's too, so there its absence need not be the cause.
    if (this.#ytdlFailure === NO_YTDLP && !target.startsWith("ytdl:")) return `${reason}; ${NO_YTDLP}`;
    return this.#ytdlFailure ?? reason;
  }

  /** Learns the entry id as the reply is read, not a microtask later: the entry's own events can sit in the same chunk. */
  #load(socket: Socket, target: Target, opening: Opening): void {
    this.#send(socket, ["loadfile", target, "replace"], {
      resolve: (data) => {
        const reply = LoadReply.validate(data);
        if (reply.ok) opening.entries = { first: reply.value.playlist_entry_id, last: reply.value.playlist_entry_id };
        else opening.reject(new Error(t({ en: "this mpv is too old: dj needs 0.33 or newer", ja: "mpv が古すぎます。0.33 以降が必要です" })));
      },
      reject: opening.reject,
    });
  }

  /** Stops and clears the playlist, including a play() still waiting for mpv to start; false when there was nothing to stop. */
  async stop(): Promise<boolean> {
    const opening = this.#opening;
    if (opening) {
      // Cleared first, so the play() waiting for mpv's start does not load its file afterwards.
      this.#opening = undefined;
      opening.reject(new Superseded("stopped before it opened"));
    }
    if (!this.running) return opening !== undefined;
    await this.command("stop");
    return true;
  }

  async quit(): Promise<void> {
    if (!this.#socket) {
      // One still starting is stopped, not waited for: that can take as long as start() allows.
      this.#teardown(new Error("mpv quit"));
      await this.#starting?.catch(() => {});
      return;
    }
    // An mpv that no longer answers (stopped, hung) must not hold up its host's exit; teardown kills it.
    await withTimeout(this.command("quit"), 1000, "mpv did not quit").catch(() => {});
    this.#teardown(new Error("mpv quit"));
  }

  async #start(): Promise<Socket> {
    // Taken now: the new mpv's own volume is announced before it can be told this one.
    const volume = this.#volume;
    // Per start, not per process: a reload can start a new player before the old one has finished quitting.
    const name = `opi-dj-${crypto.randomUUID().slice(0, 8)}`;
    // A Unix socket's whole path must fit in about 100 bytes, or mpv opens none.
    const folder = Buffer.byteLength(tmpdir()) > 80 ? "/tmp" : tmpdir();
    const path = process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(folder, `${name}.sock`);
    const child = spawn(
      "mpv",
      ["--idle=yes", "--no-video", "--no-terminal", `--input-ipc-server=${path}`, ...this.#extraArgs],
      { stdio: "ignore" },
    );
    this.#process = child;
    const release = () => {
      process.off("exit", release);
      if (child.exitCode === null) child.kill();
      if (process.platform !== "win32") rmSync(path, { force: true });
    };
    this.#release = release;
    // A parent that ends without quit() (a crash, process.exit) would leave mpv playing with nobody to stop it.
    process.on("exit", release);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) =>
        reject(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? new Error(
                t({
                  en: "mpv is not installed (macOS: brew install mpv, Debian: apt install mpv; YouTube also needs yt-dlp)",
                  ja: "mpv が入っていません (macOS: brew install mpv, Debian: apt install mpv。YouTube には yt-dlp も必要です)",
                }),
              )
            : error,
        ),
      );
    });
    // A stale event from a player that already went away must not tear down its successor.
    child.once("exit", () => this.#process === child && this.#teardown(new Error(t({ en: "mpv exited", ja: "mpv が終了しました" }))));

    // Normally well under a second; on a very busy machine, or at the first launch after installing mpv, many.
    let socket: Socket;
    try {
      await spawned;
      socket = await connectWithRetry(path, 45_000, () =>
        child.exitCode !== null
          ? t({ en: `with code ${child.exitCode}`, ja: `終了コード ${child.exitCode}` })
          : child.signalCode && t({ en: `on ${child.signalCode}`, ja: `シグナル ${child.signalCode}` }),
      );
    } catch (error) {
      if (this.#process === child) this.#teardown(error as Error);
      throw error;
    }
    if (this.#process !== child) {
      socket.destroy();
      throw new Error(EXITED_EARLY);
    }
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.#receive(chunk));
    socket.on("close", () => this.#socket === socket && this.#teardown(new Error(t({ en: "mpv closed its IPC socket", ja: "mpv との接続が切れました" }))));
    this.#socket = socket;
    for (const [i, name] of OBSERVED.entries()) socket.write(`${JSON.stringify({ command: ["observe_property", i + 1, name] })}\n`);
    // An album's cover art is no track, and mpv would report it as one that cannot play. Older mpv lack the option.
    // Not awaited: were mpv to exit on it, the next command would wait on a dead socket for good.
    void this.command("set_property", "directory-filter-types", "video,audio,playlist").catch(() => {});
    if (volume !== undefined) void this.command("set_property", "volume", volume).catch(() => {});
    // ytdl-format exists only when mpv has its Lua yt-dlp hook (some builds, e.g. conda's, do not); on the command line
    // a missing option is fatal, so it is set here, where its absence just means URLs and searches cannot play.
    this.#ytdl = await this.command("set_property", "ytdl-format", "bestaudio/best").then(
      () => true,
      () => false,
    );
    // An exit during the request above tore this socket down; handing it out would leave every command unanswered.
    if (this.#socket !== socket) throw new Error(EXITED_EARLY);
    return socket;
  }

  #receive(chunk: string): void {
    this.#buffer += chunk;
    let newline = this.#buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      const message = parseIpcLine(line);
      if (message) this.#handle(message);
      newline = this.#buffer.indexOf("\n");
    }
  }

  #handle(message: IpcMessage): void {
    if ("request_id" in message) {
      const pending = this.#pending.get(message.request_id);
      this.#pending.delete(message.request_id);
      if (message.error === "success") pending?.resolve(message.data);
      else pending?.reject(new Error(`mpv: ${message.error}`));
      return;
    }
    if (isEvent(message, "property-change")) return this.#applyProperty(message.name, message.data);
    if (isEvent(message, "start-file")) {
      this.#entry = message.playlist_entry_id;
      this.#state = "loading";
    } else if (isEvent(message, "file-loaded")) {
      this.#state = "loaded";
      this.#ytdlFailure = undefined;
      this.#openingOf(this.#entry)?.resolve();
    } else if (isEvent(message, "end-file")) {
      // The next entry's start-file follows at once when there is one.
      this.#state = "idle";
      this.#fileEnded(message);
    } else return;
    this.#onChange(this.now);
  }

  #fileEnded({ reason, file_error, playlist_entry_id, playlist_insert_id: first, playlist_insert_num_entries: count = 1 }: Extract<IpcMessage, { event: "end-file" }>): void {
    const opening = this.#openingOf(playlist_entry_id);
    if (reason === "error" && !opening) {
      const entry = this.#queue.find(({ id }) => id !== undefined && id === playlist_entry_id);
      this.#onSkipped(this.#because(notPlayed(file_error), entry?.filename));
      this.#ytdlFailure = undefined;
    }
    if (!opening?.entries || playlist_entry_id === undefined) return;
    // mpv goes on to a folder's or playlist's next entry; only the last one failing leaves nothing to play.
    if (reason === "error") {
      if (playlist_entry_id === opening.entries.last) opening.reject(new Error(notPlayed(file_error)));
    } else if (reason !== "redirect") opening.reject(new Superseded("stopped before it opened"));
    // A folder, playlist or yt-dlp search: mpv puts its entries in this one's place and may start at any of them.
    else if (first !== undefined) opening.entries = { first, last: first + count - 1 };
    else opening.reject(new Error(notPlayed(t({ en: "the playlist is empty", ja: "プレイリストが空です" }))));
  }

  /** The play() that waits for this playlist entry, if any. */
  #openingOf(entry: number | undefined): Opening | undefined {
    const entries = this.#opening?.entries;
    return entries && entry !== undefined && entries.first <= entry && entry <= entries.last ? this.#opening : undefined;
  }

  #applyProperty(name: string, data: unknown): void {
    if (name === YTDL_RESULT) {
      const result = YtdlResult.validate(data);
      // Also when ytdl_hook deletes it again.
      if (!result.ok) return;
      const { status, stderr, error_string } = result.value;
      // mpv's word for a program it could not start.
      if (error_string === "init") {
        this.#ytdlFailure = NO_YTDLP;
        this.#ytdlMissing = true;
      }
      const line = status ? stderr?.split("\n").find((text) => text.startsWith("ERROR:")) : undefined;
      if (!line) return;
      const reason = plain(line.slice("ERROR:".length).trim());
      this.#ytdlFailure = t({ en: `yt-dlp could not open it: ${reason}`, ja: `yt-dlp で開けませんでした: ${reason}` });
      return;
    }
    // time-pos changes many times a second: it is kept for whoever renders progress, not announced.
    if (name === "time-pos") {
      this.#position = typeof data === "number" ? data : undefined;
      return;
    }
    if (name === "duration") this.#duration = typeof data === "number" && data > 0 ? data : undefined;
    else if (name === "metadata") {
      const metadata = Metadata.validate(data ?? {});
      this.#metadata = metadata.ok ? Object.fromEntries(Object.entries(metadata.value).map(([key, value]) => [key, plain(value)])) : {};
    } else if (name === "playlist") {
      const playlist = Playlist.validate(data ?? []);
      this.#queue = playlist.ok ? playlist.value.map(cleanEntry) : [];
    } else if (name === "media-title") this.#title = typeof data === "string" ? trackTitle(plain(data)) : undefined;
    else if (name === "pause") this.#paused = data === true;
    else if (name === "volume" && typeof data === "number") this.#volume = Math.round(data);
    this.#onChange(this.now);
  }

  #teardown(error: Error): void {
    if (!this.#socket && !this.#process) return;
    this.#socket?.destroy();
    this.#socket = undefined;
    this.#process = undefined;
    this.#release?.();
    this.#release = undefined;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.#opening?.reject(error);
    this.#entry = undefined;
    this.#ytdlMissing = false;
    this.#title = undefined;
    this.#paused = false;
    this.#state = "idle";
    this.#position = undefined;
    this.#duration = undefined;
    this.#metadata = {};
    this.#queue = [];
    this.#onChange(this.now);
  }
}

/** One IPC line as a message; undefined for a line that is not JSON or not of a known shape, never a throw in the socket handler. */
export function parseIpcLine(line: string): IpcMessage | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  return IpcMessage.check(message) ? message : undefined;
}

function isEvent<E extends string>(message: IpcMessage, event: E): message is Extract<IpcMessage, { event: E }> {
  return "event" in message && message.event === event;
}

async function connectWithRetry(path: string, timeoutMs: number, exited: () => string | null): Promise<Socket> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = connect(path);
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      });
    } catch (error) {
      const how = exited();
      if (how)
        throw new Error(
          t({
            en: `mpv exited ${how} before opening its IPC socket (try running mpv in a terminal)`,
            ja: `mpv が IPC ソケットを開く前に終了しました (${how})。端末で mpv を実行して確かめてください`,
          }),
        );
      const seconds = timeoutMs / 1000;
      if (Date.now() > deadline) throw new Error(t({ en: `mpv did not start within ${seconds} s`, ja: `mpv が ${seconds} 秒以内に起動しませんでした` }));
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
