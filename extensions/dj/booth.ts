// The DJ booth: what a game may do with the music. A game says what is going on (its scene) and the booth mixes to it; the
// keys m, < >, - + work the player from inside any game.
import { truncateToWidth } from "@earendil-works/pi-tui";
import { t } from "../i18n.ts";
import type { Paint } from "../ui.ts";
import { Metadata, Mpv, type NowPlaying } from "./mpv.ts";
import { type Sound, Speaker } from "./sounds.ts";

/** What a game wants of the music now. `tempo` 1 is as recorded; `hush` turns it down, as when the game is paused. */
export interface Scene {
  tempo: number;
  hush: boolean;
}
const OFFSTAGE: Scene = { tempo: 1, hush: false };
const HUSH_DB = -14;
const METER = "@opi:lavfi=[astats=metadata=1:reset=1:length=0.05]";

export type BoothKey = "toggle" | "next" | "previous" | "louder" | "quieter";
const KEYS: Record<string, BoothKey> = { m: "toggle", ">": "next", "<": "previous", "+": "louder", "=": "louder", "-": "quieter", _: "quieter" };

export class Booth {
  readonly #mpv: Mpv;
  readonly #speaker: Speaker;
  readonly #press: (key: BoothKey) => void;
  #scene = OFFSTAGE;
  /** What mpv was last told, so a scene sent on every frame costs nothing. */
  #mixed = OFFSTAGE;
  #metered = false;
  /** The player is on its way, before mpv is there to say so. */
  #starting = false;
  #trouble: string | undefined;
  readonly #listeners = new Set<() => void>();

  constructor({ mpv, press, speaker = new Speaker() }: { mpv: Mpv; press: (key: BoothKey) => void; speaker?: Speaker }) {
    this.#mpv = mpv;
    this.#press = press;
    this.#speaker = speaker;
  }

  get now(): NowPlaying {
    return this.#mpv.now;
  }

  /** A screen with the music's line in it, a game or the lobby, covers anything pi could say itself. */
  get onStage(): boolean {
    return this.#listeners.size > 0;
  }

  /** Starts the music with `play`, showing at once that it is coming. */
  async start(play: () => Promise<unknown>): Promise<void> {
    this.#starting = true;
    this.#trouble = undefined;
    this.#tell();
    try {
      await play();
    } finally {
      this.#starting = false;
      this.#tell();
    }
  }

  /** Why the music would not play, in the music's line until something does. */
  trouble(reason: string): void {
    this.#trouble = reason;
    this.#tell();
  }

  /** Takes a key that works the music; false leaves it to the game. */
  key(key: string): boolean {
    const action = KEYS[key];
    if (!action) return false;
    this.#press(action);
    return true;
  }

  /** The music follows the game until the game leaves the stage with no scene. */
  scene(scene: Scene = OFFSTAGE): void {
    this.#scene = scene;
    this.#mix();
  }

  /** Sounds belong to the music: silent when it is, so nobody's terminal makes noise they did not ask for. */
  sound(sound: Sound): void {
    if (this.now.status === "playing") this.#speaker.play(sound, this.#mpv.volume);
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The player changed: a new track may take a tempo the last one could not. */
  changed(): void {
    if (this.now.status === "playing") this.#trouble = undefined;
    this.#mix();
    this.#tell();
  }

  #tell(): void {
    for (const listener of this.#listeners) listener();
  }

  #mix(): void {
    if (!this.#mpv.running) {
      this.#mixed = OFFSTAGE;
      this.#metered = false;
      return;
    }
    const { now } = this;
    if (now.status === "idle" || now.status === "loading") return;
    // A live stream comes in at its own speed; played faster it would run dry.
    const want: Scene = { tempo: now.duration === undefined ? 1 : this.#scene.tempo, hush: this.#scene.hush };
    if (want.tempo !== this.#mixed.tempo) void this.#mpv.command("set_property", "speed", want.tempo).catch(() => {});
    // The gain, not the volume: that one is the listener's own setting. mpv before 0.38 has no gain and just stays loud.
    if (want.hush !== this.#mixed.hush) void this.#mpv.command("set_property", "volume-gain", want.hush ? HUSH_DB : 0).catch(() => {});
    this.#mixed = want;
  }

  /** How loud the music is right now, 0 to 1, measured by mpv; 0 when nothing plays or this mpv cannot measure. */
  async loudness(): Promise<number> {
    if (this.now.status !== "playing") return 0;
    try {
      if (!this.#metered) {
        this.#metered = true;
        await this.#mpv.command("af", "add", METER);
      }
      const data = Metadata.validate(await this.#mpv.command("get_property", "af-metadata/opi"));
      const db = data.ok ? Number(data.value["lavfi.astats.Overall.RMS_level"]) : Number.NaN;
      // Music as mastered lives between about -40 and -8 dB.
      return Number.isFinite(db) ? Math.min(1, Math.max(0, (db + 40) / 32)) : 0;
    } catch {
      return 0;
    }
  }

  /** One line under a game: what is on, how fast, and the keys. */
  line({ theme, width }: { theme: Paint; width: number }): string {
    const { now } = this;
    const keys = (text: string) => theme.fg("dim", text);
    if (this.#trouble) return truncateToWidth(theme.fg("error", `♪ ${this.#trouble}`), width, "…");
    if (now.status === "idle" && !this.#starting) return truncateToWidth(`${theme.fg("accent", "m")} ${theme.fg("muted", t({ en: "music", ja: "音楽をかける" }))}`, width, "…");
    if (now.status === "idle" || now.status === "loading") return truncateToWidth(theme.fg("muted", `♪ ${t({ en: "opening…", ja: "開いています…" })}`), width, "…");
    const { tempo } = this.#mixed;
    const title = truncateToWidth([now.title, now.artist ?? now.station].filter(Boolean).join(" · "), Math.max(8, width - 39), "…");
    const parts = [
      theme.fg(now.status === "paused" ? "warning" : "accent", `${now.status === "paused" ? "❚❚" : "♪"} ${title}`),
      ...(tempo !== 1 ? [theme.fg("success", `×${tempo.toFixed(2)}`)] : []),
      keys(t({ en: "m pause  <> skip  -+ vol", ja: "m 一時停止  <> 前後  -+ 音量" })),
    ];
    return truncateToWidth(parts.join("  "), width, "…");
  }

  quit(): Promise<void> {
    return this.#speaker.quit();
  }
}
