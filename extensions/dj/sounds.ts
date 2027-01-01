// Sound effects made here from sines and noise, so the package ships no samples: each is written once as a WAV file and
// played by a second mpv, over the music and at its volume.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mpv } from "./mpv.ts";
import type { Target } from "./sources.ts";

/** One tone: when it starts and how long it rings (ms), its pitch (0 is noise), and how loud (0 to 1). */
type Tone = readonly [at: number, ms: number, hz: number, gain: number];

const chord = (at: number, ms: number, ...hz: number[]): Tone[] => hz.map((pitch) => [at, ms, pitch, 0.5 / hz.length]);
/** A wooden piece set down hard: a click with the board's two resonances under it. */
const clack = (at: number): Tone[] => [
  [at, 12, 0, 0.5],
  [at, 70, 820, 0.4],
  [at, 45, 1730, 0.2],
];

const TONES = {
  place: clack(0),
  take: [...clack(0), ...clack(75)],
  check: [...clack(0), ...chord(90, 420, 880, 1318)],
  lock: [[0, 60, 130, 0.45], [0, 10, 0, 0.15]],
  clear: [...chord(0, 120, 523), ...chord(60, 120, 659), ...chord(120, 220, 784)],
  tetris: [...chord(0, 140, 523, 1046), ...chord(70, 140, 659, 1318), ...chord(140, 140, 784, 1568), ...chord(210, 500, 1046, 1318, 1568)],
  level: [...chord(0, 110, 784), ...chord(90, 300, 1174)],
  win: [...chord(0, 160, 523, 659), ...chord(150, 160, 659, 784), ...chord(300, 700, 784, 1046, 1318)],
  lose: [...chord(0, 260, 392, 466), ...chord(240, 260, 349, 415), ...chord(480, 700, 261, 311)],
} satisfies Record<string, readonly Tone[]>;
export type Sound = keyof typeof TONES;
export const SOUNDS = Object.keys(TONES) as Sound[];

const RATE = 44_100;

/** A sound as a 16-bit mono WAV file. */
export function wav(sound: Sound): Uint8Array {
  const tones: readonly Tone[] = TONES[sound];
  const length = Math.ceil((Math.max(...tones.map(([at, ms]) => at + ms)) / 1000) * RATE);
  const samples = new Float64Array(length);
  let noise = 1;
  for (const [at, ms, hz, gain] of tones) {
    const start = Math.floor((at / 1000) * RATE);
    const count = Math.floor((ms / 1000) * RATE);
    for (let i = 0; i < count && start + i < length; i++) {
      noise = (Math.imul(noise, 1103515245) + 12345) & 0x7fffffff;
      const wave = hz ? Math.sin((2 * Math.PI * hz * i) / RATE) : noise / 0x3fffffff - 1;
      // Up within 1 ms, then ringing out: a jump at either end would click.
      const envelope = Math.min(1, i / (RATE / 1000)) * (1 - i / count) ** 2;
      samples[start + i]! += wave * envelope * gain;
    }
  }
  const bytes = new Uint8Array(44 + length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, word: string) => [...word].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true));
  return bytes;
}

export class Speaker {
  readonly #mpv: Mpv;
  #folder: string | undefined;
  #broken = false;

  constructor() {
    // A short buffer: a piece should sound as it lands.
    this.#mpv = new Mpv({ extraArgs: ["--audio-buffer=0.05"] });
  }

  /** Never throws and is never waited for: a game does not stop because a sound could not play. */
  play(sound: Sound, volume: number): void {
    if (this.#broken) return;
    let folder: string;
    try {
      folder = this.#folder ?? this.#write();
    } catch {
      this.#broken = true;
      return;
    }
    const file = join(folder, `${sound}.wav`) as Target;
    void this.#mpv
      .command("set_property", "volume", volume)
      .then(() => this.#mpv.command("loadfile", file, "replace"))
      .catch(() => (this.#broken = true));
  }

  #write(): string {
    // Kept before it is filled, so that quit() removes it even if the disk is full.
    const folder = (this.#folder = mkdtempSync(join(tmpdir(), "opi-sounds-")));
    for (const sound of SOUNDS) writeFileSync(join(folder, `${sound}.wav`), wav(sound));
    return folder;
  }

  async quit(): Promise<void> {
    await this.#mpv.quit();
    if (this.#folder) rmSync(this.#folder, { recursive: true, force: true });
    this.#folder = undefined;
  }
}
