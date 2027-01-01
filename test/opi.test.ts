import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Booth } from "../extensions/dj/booth.ts";
import { Mpv, type NowPlaying } from "../extensions/dj/mpv.ts";
import { type Sound, SOUNDS, Speaker, wav } from "../extensions/dj/sounds.ts";
import { resolveTarget } from "../extensions/dj/sources.ts";
import { type LobbyView, renderLobby } from "../extensions/lobby.ts";
import opi from "../extensions/opi.ts";
import { silentBooth } from "./booth.ts";
import { ansi, plain } from "./theme.ts";
import { waitFor } from "./wait.ts";

const dir = mkdtempSync(join(tmpdir(), "opi-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the music's keys never reach the game, and the game's never the music", () => {
  const pressed: string[] = [];
  const booth = silentBooth((key) => pressed.push(key));
  expect(["m", ">", "<", "-", "+"].map((key) => booth.key(key))).toEqual([true, true, true, true, true]);
  expect(pressed).toEqual(["toggle", "next", "previous", "quieter", "louder"]);
  // The keys the games use themselves.
  for (const key of "abcdfghjklnprstuvwxyz".split("").concat("left", "right", "up", "down", "space", "enter", "tab", "escape")) expect([key, booth.key(key)]).toEqual([key, false]);
});

test("the music's line says at once that it is coming", async () => {
  const booth = silentBooth();
  const line = () => booth.line({ theme: plain, width: 76 });
  let redraws = 0;
  const unhook = booth.onChange(() => redraws++);
  expect(line()).toBe("m music");
  const { promise, reject } = Promise.withResolvers<void>();
  const started = booth.start(() => promise);
  expect([line(), redraws]).toEqual(["♪ opening…", 1]);
  reject(new Error("mpv is not installed"));
  await expect(started).rejects.toThrow("not installed");
  expect(line()).toBe("m music");
  unhook();
  expect(booth.onStage).toBe(false);
});

test("a game is silent while no music plays", () => {
  const played: string[] = [];
  class Recorder extends Speaker {
    override play(sound: Sound): void {
      played.push(sound);
    }
  }
  const mpv = { now: { status: "idle" }, volume: 100 } as { now: NowPlaying; volume: number };
  const booth = new Booth({ mpv: mpv as Mpv, press: () => {}, speaker: new Recorder() });
  booth.sound("lock");
  mpv.now = { status: "paused", title: "123" };
  booth.sound("lock");
  expect(played).toEqual([]);
  mpv.now = { status: "playing", title: "123" };
  booth.sound("lock");
  expect(played).toEqual(["lock"]);
});

test("a sound that cannot be written does not stop the game", async () => {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = join(dir, "missing");
  const speaker = new Speaker();
  try {
    expect(tmpdir()).toBe(join(dir, "missing"));
    speaker.play("place", 100);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await speaker.quit();
  }
});

test("a track plays at the game's tempo, live radio at its own; both are turned down when it is paused", () => {
  const told: unknown[][] = [];
  const mpv = { running: true, now: { status: "playing", title: "123", duration: 168 }, command: async (...args: unknown[]) => void told.push(args) };
  const booth = new Booth({ mpv: mpv as unknown as Mpv, press: () => {} });
  booth.scene({ tempo: 1.2, hush: false });
  expect(told.splice(0)).toEqual([["set_property", "speed", 1.2]]);
  mpv.now = { status: "playing", title: "Lofi FM" } as typeof mpv.now;
  booth.changed();
  expect(told.splice(0)).toEqual([["set_property", "speed", 1]]);
  booth.scene({ tempo: 1.3, hush: true });
  expect(told.splice(0)).toEqual([["set_property", "volume-gain", -14]]);
});

test.each([
  [{ OPI_LANG: "en", LANG: "ja_JP.UTF-8" }, "en"],
  [{ OPI_LANG: "ja", LANG: "en_US.UTF-8" }, "ja"],
  [{ LANG: "ja_JP.UTF-8" }, "ja"],
  [{ LC_MESSAGES: "ja_JP.UTF-8", LANG: "en_US.UTF-8" }, "ja"],
  [{ LC_ALL: "C", LC_MESSAGES: "ja_JP.UTF-8", LANG: "ja_JP.UTF-8" }, "en"],
  [{}, "en"],
])("with %j the text is in %s", (env, lang) => {
  const script = `import { currentLang } from ${JSON.stringify(join(import.meta.dir, "../extensions/i18n.ts"))}; console.log(currentLang());`;
  // Away from the repository, whose bunfig would load the tests' own setup.
  const { stdout } = Bun.spawnSync([process.execPath, "-e", script], { cwd: dir, env });
  expect(stdout.toString().trim()).toBe(lang);
});

test.each(SOUNDS)("the %s sound is a WAV file that starts and ends in silence", (sound) => {
  const bytes = wav(sound);
  const view = new DataView(bytes.buffer);
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("RIFF");
  expect(view.getUint32(40, true)).toBe(bytes.length - 44);
  const samples = Array.from({ length: (bytes.length - 44) / 2 }, (_, i) => view.getInt16(44 + i * 2, true));
  // Loud enough to hear, never at the limit, no click at either end.
  const peak = samples.reduce((top, sample) => Math.max(top, Math.abs(sample)), 0);
  expect(peak).toBeGreaterThan(5000);
  expect(peak).toBeLessThan(32767);
  expect(Math.abs(samples[0]!)).toBeLessThan(200);
  expect(Math.abs(samples.at(-1)!)).toBeLessThan(200);
});

describe.skipIf(Bun.which("mpv") === null)("the booth on a real mpv", () => {
  test("a game's tempo and hush reach the player, and leaving the game undoes both", async () => {
    const mpv: Mpv = new Mpv({ extraArgs: ["--ao=null", "--no-config"], onChange: () => booth.changed() });
    const booth = new Booth({ mpv, press: () => {} });
    const get = (name: string) => mpv.command("get_property", name);
    try {
      await mpv.play(resolveTarget({ input: "", cwd: dir }));
      await waitFor("the length", () => mpv.now.status === "playing" && mpv.now.duration !== undefined, 5000);
      booth.scene({ tempo: 1.2, hush: true });
      expect(await get("speed")).toBeCloseTo(1.2);
      expect(await get("volume-gain")).toBe(-14);
      // The listener's own volume is left alone.
      expect(await get("volume")).toBe(100);
      expect(booth.line({ theme: plain, width: 76 })).toContain("×1.20");
      booth.scene();
      expect(await get("speed")).toBe(1);
      expect(await get("volume-gain")).toBe(0);
      const heard = async () => {
        for (let i = 0; i < 40; i++) {
          if ((await booth.loudness()) > 0) return true;
          await Bun.sleep(100);
        }
        return false;
      };
      expect(await heard()).toBe(true);
      // A player started anew is measured anew.
      await mpv.quit();
      await mpv.play(resolveTarget({ input: "", cwd: dir }));
      expect(await heard()).toBe(true);
    } finally {
      await booth.quit();
      await mpv.quit();
    }
  });
});

describe("the lobby", () => {
  const view: LobbyView = { theme: ansi, width: 80, rows: 24, chosen: 1, notes: { shogi: "saved at move 32", tetris: "best 12000", dj: "x".repeat(60) }, loudness: [0, 0.5, 1], music: "m music" };

  test.each([[20, 5], [80, 6], [80, 8], [44, 14], [76, 24], [80, 24], [160, 50]])("fits %i×%i with every room in it", (width, rows) => {
    const { lines, card } = renderLobby({ ...view, width, rows });
    expect(lines.length).toBeLessThanOrEqual(rows);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    const text = lines.map((line) => Bun.stripANSI(line));
    for (const [i, title] of ["SHOGI", "TETRIS", "DJ"].entries()) {
      const entry = new RegExp(`${i + 1} +${title}`);
      const y = text.findIndex((line) => entry.test(line));
      expect(card(visibleWidth(text[y]!.slice(0, text[y]!.search(entry))), y)).toBe(i);
    }
  });
});

describe("as pi loads it", () => {
  const load = (others: string[]) => {
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const tools: string[] = [];
    const starts: (() => Promise<void>)[] = [];
    opi({
      on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => event === "session_start" && starts.push(() => handler({}, { cwd: dir, ui: {} })),
      registerCommand: (name: string, command: never) => commands.set(name, command),
      registerTool: ({ name }: { name: string }) => tools.push(name),
      getCommands: () => [...others, ...commands.keys()].map((name) => ({ name })),
    } as never);
    return { commands, tools, start: async () => { for (const run of starts) await run(); } };
  };

  test("each room has a command of its own, and a second session does not add them twice", async () => {
    const { commands, tools, start } = load([]);
    await start();
    await start();
    expect([...commands.keys()].sort()).toEqual(["dj", "opi", "shogi", "tetris"]);
    expect(tools).toEqual(["dj_play", "dj_radio", "dj_control", "dj_volume", "dj_status"]);
  });

  test("a /dj and /tetris that are already there are left alone, with the dj tools", async () => {
    const { commands, tools, start } = load(["dj", "tetris"]);
    await start();
    expect([...commands.keys()].sort()).toEqual(["opi", "shogi"]);
    expect(tools).toEqual([]);
  });

  test("a second copy, as when the opi command meets the installed package, adds nothing", async () => {
    const { commands, tools, start } = load(["opi", "shogi", "tetris", "dj"]);
    await start();
    expect([[...commands.keys()], tools]).toEqual([[], []]);
  });

  test("the lobby shows a shogi tally of draws alone", async () => {
    const { commands, start } = load([]);
    await start();
    const save = { version: 1, setup: { level: 2, you: 0, handicap: "even" }, moves: null, letters: false, tally: { wins: 0, losses: 0, draws: 1 } };
    const saves = () => [{ type: "custom", customType: "@dayjobdoor/opi-shogi", data: save }];
    let text = "";
    await commands.get("opi")!.handler("", {
      mode: "tui",
      sessionManager: { getEntries: saves, getBranch: saves },
      ui: {
        custom: async (make: (...args: unknown[]) => { render(width: number): string[]; dispose?(): void }) => {
          const lobby = make({ terminal: { rows: 24 }, requestRender: () => {} }, plain, {}, () => {});
          text = Bun.stripANSI(lobby.render(80).join("\n"));
          lobby.dispose?.();
        },
      },
    });
    expect(text).toContain("0W 0L 1D");
  });

  test("the lobby's keys open a room, and leaving the game comes back to the lobby with that room chosen", async () => {
    const { commands, start } = load([]);
    await start();
    // What each screen opened after the last is, and the keys pressed in it.
    const script: [screen: string, keys: string[]][] = [
      ["SHOGI", ["\x1b[C", "\r"]],
      ["Guideline rules · SRS", ["q"]],
      ["SHOGI", ["\r"]],
      ["Guideline rules · SRS", ["q"]],
      ["SHOGI", ["1"]],
      ["opponent", ["q"]],
      ["SHOGI", ["q"]],
    ];
    const seen: string[] = [];
    await commands.get("opi")!.handler("", {
      mode: "tui",
      sessionManager: { getEntries: () => [], getBranch: () => [] },
      ui: {
        custom: (make: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void }) =>
          new Promise((done) => {
            const [screen, keys] = script[seen.length]!;
            const view = make({ terminal: { rows: 24 }, requestRender: () => {} }, { ...plain, getColorMode: () => "truecolor", colors: {} }, {}, done);
            seen.push(Bun.stripANSI(view.render(80).join("\n")).includes(screen) ? screen : "something else");
            for (const key of keys) view.handleInput(key);
          }),
      },
    });
    expect(seen).toEqual(script.map(([screen]) => screen));
  });

  test("/opi with a word that is no room says which there are", async () => {
    const said: string[] = [];
    const { commands, start } = load([]);
    await start();
    await commands.get("opi")!.handler("chess", { mode: "tui", ui: { notify: (message: string) => said.push(message) } });
    expect(said).toEqual(['No room "chess". Try shogi, tetris or dj.']);
  });
});

describe("bin/opi, reached through a link", () => {
  const root = join(import.meta.dir, "..");
  const link = join(dir, "opi");
  const run = (...args: string[]) => {
    const { stdout } = Bun.spawnSync([link, ...args], { env: { PATH: `${dir}:${process.env.PATH}` } });
    return stdout.toString().split("\n").slice(0, -1);
  };
  beforeAll(() => {
    symlinkSync(join(root, "bin/opi"), link);
    writeFileSync(join(dir, "pi"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  });

  test("starts pi with opi in it and passes the arguments on as they are", () => {
    expect(run()).toEqual(["-e", root]);
    expect(run("-c", "two words", "")).toEqual(["-e", root, "-c", "two words", ""]);
  });

  test("leaves each of pi's subcommands to pi", () => {
    const help = Bun.spawnSync([process.execPath, join(root, "node_modules/.bin/pi"), "--help"], { env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent") } }).stdout.toString();
    const commands = [...new Set([...help.matchAll(/^ {2}pi ([a-z]+) .* {2,}\S/gm)].map((match) => match[1]!))];
    expect(commands).toContain("install");
    expect(commands.map((command) => run(command, "x"))).toEqual(commands.map((command) => [command, "x"]));
  });
});
