import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Booth } from "../extensions/dj/booth.ts";
import { createDj, statusLine } from "../extensions/dj/dj.ts";
import { Mpv, type NowPlaying, parseIpcLine } from "../extensions/dj/mpv.ts";
import { formatTime, type PanelView, progress, renderPanel } from "../extensions/dj/panel.ts";
import { describeEntry, plain, resolveTarget, searchStations, type Target } from "../extensions/dj/sources.ts";
import { ansi, plain as plainTheme } from "./theme.ts";
import { waitFor } from "./wait.ts";

const dir = mkdtempSync(join(tmpdir(), "opi-dj-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const target = (input: string) => resolveTarget({ input, cwd: dir });
const text = (input: string): string => target(input);

test("mpv IPC lines that are not JSON or not a known shape are skipped, not thrown", () => {
  expect(parseIpcLine('{"request_id":3,"error":"success","data":2}')).toEqual({ request_id: 3, error: "success", data: 2 });
  expect(parseIpcLine('{"event":"end-file","reason":"eof"}')).toEqual({ event: "end-file", reason: "eof" });
  expect(parseIpcLine('{"event":"property-change"')).toBeUndefined();
  expect(parseIpcLine('{"request_id":"3","error":"success"}')).toBeUndefined();
  expect(parseIpcLine("[]")).toBeUndefined();
});

describe("resolveTarget", () => {
  test("keeps URLs, finds local paths and searches YouTube for anything else", () => {
    expect(text("https://soundcloud.com/a/b")).toBe("https://soundcloud.com/a/b");
    expect(text(".")).toBe(dir);
    expect(text("  daft punk  ")).toBe("ytdl://ytsearch1:daft punk");
    expect(describeEntry(target("daft punk"))).toBe("daft punk");
    // The words can be a model's: they are searched for as they are, but shown without what could drive the terminal.
    expect(describeEntry(target("lofi \x1b]52;c;aGk=\x07beats"))).toBe("lofi  ]52;c;aGk= beats");
    // A file is listed as a player names it; a URL, and a name that is only an extension, stay whole.
    expect(["/music/a.b.FLAC", "https://s.example/x.mp3", "/music/.mp3"].map(describeEntry)).toEqual(["a.b", "https://s.example/x.mp3", ".mp3"]);
    expect(text("   ")).toEndWith("/extensions/dj/123.mp3");
    expect(Bun.file(text("")).size).toBeGreaterThan(0);
  });
});

describe("progress", () => {
  test("formats elapsed and remaining time like a player", () => {
    expect([0, 9.9, 83, 600, 3723].map(formatTime)).toEqual(["0:00", "0:09", "1:23", "10:00", "1:02:03"]);
    expect(progress({ position: 83, duration: 200 })).toEqual({ elapsed: "1:23", remaining: "-1:57", ratio: 83 / 200 });
    // mpv can report a position a little past the end, or before the first frame.
    expect(progress({ position: 205, duration: 200 })).toMatchObject({ elapsed: "3:20", remaining: "-0:00", ratio: 1 });
    expect(progress({ duration: 200 })).toMatchObject({ elapsed: "0:00", ratio: 0 });
    expect(progress({ position: 754 })).toEqual({ elapsed: "12:34", remaining: undefined, ratio: undefined });
  });

  test("the status line names the track and stays short", () => {
    expect(statusLine({ status: "idle" })).toBeUndefined();
    expect(statusLine({ status: "paused", title: "123", artist: "dayjobdoor" })).toBe("❚❚ 123 · dayjobdoor");
    expect(visibleWidth(statusLine({ status: "playing", title: "x".repeat(80) }) ?? "")).toBe(2 + 48);
    // Cut by columns, never inside a surrogate pair.
    const wide = statusLine({ status: "playing", title: "😀".repeat(40) }) ?? "";
    expect(visibleWidth(wide)).toBeLessThanOrEqual(2 + 48);
    expect(wide).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("renderPanel", () => {
  const queue = [
    { filename: join(dir, "intro.mp3") },
    { filename: "https://example.com/a", title: "Wave", current: true },
    { filename: "ytdl://ytsearch1:daft punk" },
  ];
  const playing: PanelView = {
    now: { status: "playing", title: "Wave", artist: "Ripple", position: 83, duration: 200 },
    volume: 80,
    queue,
    frame: 0,
  };
  const states: Record<string, PanelView> = {
    playing,
    paused: { ...playing, now: { ...playing.now, status: "paused" } as PanelView["now"] },
    loading: { now: { status: "loading", entry: "daft punk" }, volume: 100, queue: [], frame: 3 },
    live: { now: { status: "playing", title: "Chill - Song", station: "Lofi FM", position: 754 }, volume: 120, queue: [], frame: 0 },
    idle: { now: { status: "idle" }, volume: 100, queue: [], frame: 0, notice: { kind: "error", text: "mpv is not installed" } },
  };
  const render = (view: PanelView, width: number, theme = plainTheme) => renderPanel({ view, width, theme });

  test.each([30, 60, 80, 120, 160])("never draws past %i columns", (width) => {
    for (const view of Object.values(states)) {
      // Escapes must not count as columns.
      for (const theme of [plainTheme, ansi]) {
        for (const line of render(view, width, theme)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test.each([60, 80, 100, 120])("frames the player in a closed box at %i columns", (width) => {
    const lines = render(playing, width);
    expect(lines[0]).toStartWith("╭─ ♪ dj ");
    expect(lines[0]).toEndWith(" ▶ playing ╮");
    expect(lines.at(-1)).toBe(`╰${"─".repeat(width - 2)}╯`);
    for (const line of lines) expect(visibleWidth(line)).toBe(width);
    const text = lines.join("\n");
    expect(text).toContain("Wave");
    expect(text).toContain("Ripple");
    expect(text).toMatch(/1:23 ━+●─+ -1:57/);
    expect(text).toContain("vol ▮▮▮▮▮▮▮▮▯▯▯▯▯ 80");
    expect(text).toContain("Queue 2/3");
    expect(text).toContain("▶ 2  Wave");
    expect(text).toContain("  1  intro");
    expect(text).toContain("  3  daft punk");
    for (const key of ["space pause", "n/p skip", "←/→ seek", "+/- vol", "s song", "r radio", "q close"]) expect(text).toContain(key);
  });

  test.each(["en", "ja"])("the keys fit on one line at 80 columns (%s)", (lang) => {
    // The language is chosen once per process.
    const script = `import { renderPanel } from ${JSON.stringify(join(import.meta.dir, "../extensions/dj/panel.ts"))};
const theme = { fg: (_, text) => text, bold: (text) => text };
console.log(JSON.stringify(${JSON.stringify(Object.values(states))}.map((view) => renderPanel({ view, width: 80, theme }))));`;
    const { stdout } = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, OPI_LANG: lang }, stderr: "inherit" });
    const panels = JSON.parse(stdout.toString()) as string[][];
    expect(panels).toHaveLength(Object.keys(states).length);
    for (const lines of panels) expect(lines.length - lines.findIndex((line) => line.startsWith("├"))).toBe(3);
    expect(panels.flat().join("\n")).toContain(lang === "ja" ? "閉じる" : "q close");
  });

  test("puts the queue beside the track on wide terminals and below it on small ones", () => {
    const titleRow = (lines: string[]) => lines.find((line) => line.includes("Wave") && !line.includes("▶")) ?? "";
    expect(titleRow(render(playing, 120))).toMatch(/│ Wave +│ Queue 2\/3 +│$/);
    expect(titleRow(render(playing, 80))).toMatch(/│ Wave +│$/);
    const small = render(playing, 80);
    expect(small.findIndex((line) => line.includes("Queue"))).toBeGreaterThan(small.findIndex((line) => line.includes("vol ")));
  });

  test("shows paused, loading, live, stopped and error states", () => {
    expect(render(states.paused!, 80)[0]).toContain("❚❚ paused");
    expect(render(states.paused!, 80).join("\n")).toContain("▶ 2  Wave");
    expect(render(states.paused!, 80).join("\n")).toContain("space resume");
    const loading = render(states.loading!, 80).join("\n");
    expect(loading).toContain("⠸ loading");
    expect(loading).toContain("daft punk");
    const live = render(states.live!, 80).join("\n");
    expect(live).toContain("Lofi FM");
    expect(live).toContain("● LIVE  12:34");
    expect(live).toContain("vol ▮▮▮▮▮▮▮▮▮▮▮▮▯ 120");
    const idle = render(states.idle!, 60).join("\n");
    expect(idle).toContain("■ stopped");
    expect(idle).toContain("✗ mpv is not installed");
  });

  test("marks nothing and gives no position when idle after the last track", () => {
    const ended = queue.map(({ filename }) => ({ filename }));
    const text = render({ now: { status: "idle" }, volume: 100, queue: ended, frame: 0 }, 120).join("\n");
    expect(text).toContain("Queue");
    expect(text).not.toMatch(/Queue \d/);
    expect(text).not.toContain("▶ 1");
    expect(text).toContain("  1  intro");
  });

  test("keeps a long queue to a window around the current track", () => {
    const long = Array.from({ length: 20 }, (_, i) => ({ filename: `/music/${i + 1}.mp3`, current: i === 9 }));
    const text = render({ ...playing, queue: long }, 80).join("\n");
    expect(text).toContain("Queue 10/20");
    expect(text).toContain("   9  9");
    expect(text).toContain("▶ 10  Wave");
    expect(text).toMatch(/\+\d+ more/);
    expect(text).not.toMatch(/ 1 +1 /);
  });
});

describe("searchStations", () => {
  const station = { name: " Lofi ", url_resolved: "https://s/1", country: "JP", tags: "lofi", codec: "MP3", bitrate: 128, lastcheckok: 1 };
  const answering = (byField: (field: "tag" | "name") => unknown, asked: string[] = []) =>
    (async (url: URL) => {
      const field = url.searchParams.has("tag") ? "tag" : "name";
      asked.push(field);
      return new Response(JSON.stringify(byField(field)));
    }) as unknown as typeof fetch;

  test("falls back from tag to name and drops stations that failed their last check", async () => {
    const asked: string[] = [];
    const fetcher = answering((field) => (field === "tag" ? [] : [{ ...station, lastcheckok: 0 }, station]), asked);

    const found = await searchStations({ query: "LoFi", fetcher });
    expect(asked).toEqual(["tag", "name"]);
    expect(found).toEqual([{ name: "Lofi", url: "https://s/1" as Target, country: "JP", codec: "MP3", bitrate: 128 }]);
  });

  test("a station whose address is not on the web is dropped, so none can name a local file", async () => {
    const urls = ["file:///etc/passwd", "/etc/passwd", "av://lavfi:sine", "HTTP://s/2"];
    const found = await searchStations({ query: "lofi", fetcher: answering(() => urls.map((url_resolved) => ({ ...station, url_resolved }))) });
    expect(found.map(({ url }) => String(url))).toEqual(["HTTP://s/2"]);
  });

  test("rejects an answer of the wrong shape instead of playing from it", async () => {
    const fetcher = answering(() => [{ ...station, bitrate: "128" }]);
    await expect(searchStations({ query: "lofi", fetcher })).rejects.toThrow("unexpected answer");
  });

  test("reports a failing API instead of an empty result", async () => {
    const fetcher = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(searchStations({ query: "jazz", fetcher })).rejects.toThrow("503");
  });
});

/** For what includes starting mpv, which a busy machine makes slow. */
const PAST_START = 20_000;

/** Puts `script` on PATH as mpv for the tests in the enclosing describe. */
function fakeMpv(name: string, script: string) {
  const bin = join(dir, name);
  const path = process.env.PATH;
  beforeAll(() => {
    mkdirSync(bin);
    if (script) writeFileSync(join(bin, "mpv"), script, { mode: 0o755 });
    process.env.PATH = script ? `${bin}:${path}` : bin;
  });
  afterAll(() => {
    process.env.PATH = path;
  });
}

test("a station's own words lose what could drive the terminal", () => {
  expect(plain(" Song\x1b]0;PWNED\x07\x1b[2J \u202eend\r\n")).toBe("Song ]0;PWNED  [2J end");
  expect(plain("ロックの夜\u2028\u200d\u061c\u{e0041}♪")).toBe("ロックの夜 ♪");
});

describe("Mpv with a fake mpv that exits at once", () => {
  fakeMpv("exits", "#!/bin/sh\nexit 3\n");

  test("play rejects without leaving an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      await expect(new Mpv().play(target("av://lavfi:sine"))).rejects.toThrow("exited with code 3");
      await Bun.sleep(20);
    } finally {
      process.off("unhandledRejection", record);
    }
    expect(unhandled).toEqual([]);
  });
});

describe("Mpv with a fake mpv that never opens its socket", () => {
  const pidFile = join(dir, "stuck-pid");
  fakeMpv("stuck", `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 60\n`);

  test("the track shows as loading, and quitting neither waits for the start nor leaves mpv behind", async () => {
    const states: string[] = [];
    const mpv = new Mpv({ onChange: (now) => states.push(now.status) });
    const played = mpv.play(target("http://fake.example/song")).catch((error: unknown) => String(error));
    expect(mpv.now).toEqual({ status: "loading", entry: "http://fake.example/song" });
    await waitFor("the fake to start", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), 10_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const asked = Date.now();
    await mpv.quit();
    expect(Date.now() - asked).toBeLessThan(5000);
    expect(await played).toContain("exited on SIGTERM");
    expect(mpv.now).toEqual({ status: "idle" });
    expect(states.at(-1)).toBe("idle");
    await waitFor("mpv to be gone", () => Bun.spawnSync(["kill", "-0", String(pid)], { stderr: "ignore" }).exitCode !== 0, 5000);
  });
});

describe("Mpv with a fake mpv killed by a signal", () => {
  fakeMpv("killed", "#!/bin/sh\nkill -9 $$\n");

  test("fails at once instead of waiting for the socket", async () => {
    const started = Date.now();
    await expect(new Mpv().command("get_property", "pid")).rejects.toThrow("exited on SIGKILL");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("Mpv with a fake mpv that exits after opening its socket", () => {
  fakeMpv(
    "late",
    `#!${process.execPath}
const path = process.argv.find((arg) => arg.startsWith("--input-ipc-server=")).slice("--input-ipc-server=".length);
require("node:net").createServer(() => {}).listen(path);
setTimeout(() => process.exit(0), 200);
`,
  );

  test("play rejects instead of hanging", async () => {
    // Bun's own test timeout does not fire here: with mpv gone, a pending play() leaves no timer or socket to wake it.
    const outcome = await Promise.race([
      new Mpv().play(target("av://lavfi:sine")).catch((error: unknown) => String(error)),
      Bun.sleep(PAST_START).then(() => "still pending"),
    ]);
    expect(outcome).toContain("exited");
  });
});

describe("Mpv with a fake mpv that stays", () => {
  // Answers every command; its playlist entry carries a terminal escape in the file name.
  fakeMpv(
    "stays",
    `#!${process.execPath}
const path = process.argv.find((arg) => arg.startsWith("--input-ipc-server=")).slice("--input-ipc-server=".length);
const playlist = [{ filename: "http://radio.example/\\u001b]0;PWNED\\u0007\\u001b[2J", current: true }];
require("node:net").createServer((socket) => {
  const send = (message) => socket.write(JSON.stringify(message) + "\\n");
  let buffer = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    const lines = (buffer + chunk).split("\\n");
    buffer = lines.pop();
    for (const { command, request_id } of lines.map((line) => JSON.parse(line))) {
      if (command[0] === "observe_property" && command[2] === "playlist") send({ event: "property-change", name: "playlist", data: playlist });
      if (command[0] === "observe_property" && command[2] === "media-title") {
        send({ event: "start-file", playlist_entry_id: 1 });
        send({ event: "property-change", name: "media-title", data: "radio.example" });
      }
      if (request_id !== undefined) send({ request_id, error: "success", data: command[1] === "pid" ? process.pid : command[1] === "playlist" ? playlist : null });
    }
  });
}).listen(path);
`,
  );
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("a playlist entry's file name cannot drive the terminal", async () => {
    const mpv = new Mpv();
    const entry = "http://radio.example/ ]0;PWNED  [2J";
    try {
      expect((await mpv.playlist()).map((e) => e.filename)).toEqual([entry]);
      await waitFor("the entry to load", () => mpv.queue.length > 0 && mpv.now.status === "loading", 5000);
      expect(mpv.queue.map((e) => e.filename)).toEqual([entry]);
      expect(mpv.now).toEqual({ status: "loading", entry });
    } finally {
      await mpv.quit();
    }
  });

  test.each([
    ["process.exit", "process.exit(1)"],
    ["an uncaught exception", 'setTimeout(() => { throw new Error("crash"); })'],
  ])("%s in the parent takes mpv and its socket along", async (name, ending) => {
    const tmp = mkdtempSync(join(dir, "s-"));
    const script = join(tmp, "parent.ts");
    writeFileSync(
      script,
      `import { Mpv } from ${JSON.stringify(join(import.meta.dir, "../extensions/dj/mpv.ts"))};
console.log(await new Mpv().command("get_property", "pid"));
${ending};
`,
    );
    const parent = Bun.spawn([process.execPath, script], { env: { ...process.env, TMPDIR: tmp }, stdout: "pipe", stderr: "ignore" });
    const pid = Number(await new Response(parent.stdout).text());
    try {
      expect([name, await parent.exited]).toEqual([name, 1]);
      expect(pid).toBeGreaterThan(0);
      await waitFor("mpv to exit", () => !alive(pid), 2000);
      expect(alive(pid)).toBe(false);
      expect(readdirSync(tmp)).toEqual(["parent.ts"]);
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 20_000);

  test("restarts leave no exit listeners behind", async () => {
    const before = process.listenerCount("exit");
    const mpv = new Mpv();
    try {
      for (let i = 0; i < 2; i++) {
        await mpv.command("get_property", "pid");
        expect(process.listenerCount("exit")).toBe(before + 1);
        await mpv.quit();
        expect(process.listenerCount("exit")).toBe(before);
      }
    } finally {
      await mpv.quit();
    }
  }, 20_000);
});

describe("Mpv with a fake mpv that opens files on cue", () => {
  // The last word of a URL says how its file behaves; an "opening-" one waits until it is replaced, removed or stopped.
  fakeMpv(
    "cued",
    `#!${process.execPath}
const path = process.argv.find((arg) => arg.startsWith("--input-ipc-server=")).slice("--input-ipc-server=".length);
require("node:net").createServer((socket) => {
  const send = (message) => socket.write(JSON.stringify(message) + "\\n");
  let buffer = "", lastId = 0, title = null, opening, queued, entries = [];
  const start = (id, name) => {
    title = name;
    send({ event: "start-file", playlist_entry_id: id });
    send({ event: "property-change", name: "media-title", data: name });
  };
  const end = (id, reason, more) => send({ event: "end-file", reason, playlist_entry_id: id, ...more });
  const load = (id, name) => {
    start(id, name);
    if (name.startsWith("opening-")) opening = { id, name };
    else if (name === "list") {
      lastId += 2;
      end(id, "redirect", { playlist_insert_id: id + 1, playlist_insert_num_entries: 2 });
      start(id + 1, "list entry");
      send({ event: "file-loaded" });
    } else if (name.endsWith("broken-list")) {
      // A folder whose first entry is not audio; mpv goes on to the next one.
      lastId += 2;
      end(id, "redirect", { playlist_insert_id: id + 1, playlist_insert_num_entries: 2 });
      start(id + 1, "cover.png");
      end(id + 1, "error", { file_error: "unrecognized file format" });
      start(id + 2, "song.wav");
      if (name === "broken-list") send({ event: "file-loaded" });
      else end(id + 2, "error", { file_error: "no audio" });
    } else if (name === "ytdl-fails") {
      const stderr = "ERROR: HTTP Error 403: No\\u001b]0;PWNED\\u0007way\\n";
      send({ event: "property-change", name: "user-data/mpv/ytdl/json-subprocess-result", data: { status: 1, stderr } });
      end(id, "error", { file_error: "unrecognized file format" });
    } else if (name === "ytdl-missing") {
      send({ event: "property-change", name: "user-data/mpv/ytdl/json-subprocess-result", data: { status: -3, error_string: "init", stderr: "" } });
      end(id, "error", { file_error: "loading failed" });
    } else if (name === "empty-list") end(id, "redirect");
    else send({ event: "file-loaded" });
  };
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    const lines = (buffer + chunk).split("\\n");
    buffer = lines.pop();
    for (const { command, request_id } of lines.map((line) => JSON.parse(line))) {
      const [name, arg] = command;
      const id = name === "loadfile" ? ++lastId : undefined;
      const word = id && arg.split("/").pop();
      const appended = command[2] === "append-play";
      if (id) entries = appended ? [...entries, { id, filename: arg }] : [{ id, filename: arg, current: true }];
      if (name === "playlist-remove") entries.splice(arg, 1);
      if (name === "observe_property" && command[2] === "volume") send({ event: "property-change", name: "volume", data: 100 });
      if (name === "playlist-next" && queued) {
        const [next, word] = queued;
        queued = undefined;
        load(next, word);
      } else if (name === "playlist-next") process.exit(0);
      if (name === "set_property" && arg === "volume") send({ event: "property-change", name: "volume", data: command[2] });
      if (request_id !== undefined) send({ request_id, error: "success", data: arg === "playlist" ? entries : arg === "pid" ? process.pid : arg === "media-title" ? title : id && word !== "mpv-0.32" ? { playlist_entry_id: id } : null });
      const cut = ((id && !appended) || name === "stop" || name === "playlist-remove") && opening;
      if (cut) {
        opening = undefined;
        if (cut.name === "opening-loads") send({ event: "file-loaded" });
        end(cut.id, cut.name === "opening-fails" ? "error" : "stop", cut.name === "opening-fails" && { file_error: "loading failed" });
      }
      if (cut && name === "playlist-remove" && queued) {
        load(...queued);
        queued = undefined;
      }
      if (appended) queued = [id, word];
      // Later than the events above, so a call that took one of those for its own file shows.
      if (id && !appended) setTimeout(load, cut ? 50 : 0, id, word);
    }
  });
}).listen(path);
`,
  );
  const url = (word: string) => target(`http://fake.example/${word}`);
  const using = async (check: (mpv: Mpv) => Promise<void>) => {
    const mpv = new Mpv();
    try {
      // Started first: on a busy machine starting the fake alone can take longer than outcome() waits.
      await mpv.command("get_property", "pid");
      await check(mpv);
    } finally {
      await mpv.quit();
    }
  };
  /** Until mpv itself is opening the file: before that the player names it from what was asked for, and this fake lists no entries. */
  const loading = async (mpv: Mpv) => {
    await waitFor("loading", () => Bun.deepEquals(mpv.now, { status: "loading", entry: undefined }), 5000);
  };
  /** Settles within the test, so a play() left hanging shows as such. */
  const outcome = (played: Promise<unknown>, ms = 3000) => Promise.race([played.catch(String), Bun.sleep(ms).then(() => "still pending")]);

  test.each(["opening-loads", "opening-fails"])("a play() that replaces a file still opening answers for its own file (%s)", async (word) => {
    await using(async (mpv) => {
      const first = outcome(mpv.play(url(word)));
      await loading(mpv);
      expect(await outcome(mpv.play(url("song")))).toBe("song");
      expect(await first).toContain("replaced");
    });
  });

  test("of two calls that both start mpv, the later one plays", async () => {
    const mpv = new Mpv();
    try {
      const [first, second] = await Promise.all(["first", "second"].map((word) => outcome(mpv.play(url(word)), PAST_START)));
      expect(first).toContain("replaced");
      expect(second).toBe("second");
    } finally {
      await mpv.quit();
    }
  });

  test("stopping a file that is still opening settles its play()", async () => {
    await using(async (mpv) => {
      const played = outcome(mpv.play(url("opening-stops")));
      await loading(mpv);
      await mpv.command("stop");
      expect(await played).toContain("stopped");
    });
  });

  test("a playlist answers with the entry it opened, and an empty one fails", async () => {
    await using(async (mpv) => {
      expect(await outcome(mpv.play(url("list")))).toBe("list entry");
      expect(await outcome(mpv.play(url("empty-list")))).toContain("could not play");
    });
  });

  test("a folder plays from its first playable entry and fails only when none plays", async () => {
    await using(async (mpv) => {
      expect(await outcome(mpv.play(url("broken-list")))).toBe("song");
      expect(await outcome(mpv.play(url("all-broken-list")))).toBe("Error: mpv could not play it: no audio");
    });
  });

  test("yt-dlp's error, which a server words, cannot drive the terminal", async () => {
    await using(async (mpv) => {
      expect(await outcome(mpv.play(url("ytdl-fails")))).toBe("Error: yt-dlp could not open it: HTTP Error 403: No ]0;PWNED way");
    });
  });

  test("a missing yt-dlp is the reason for a search, and only a hint for a URL, which may have failed by itself", async () => {
    await using(async (mpv) => {
      expect(await outcome(mpv.play(target("ytdl://ytdl-missing")))).toMatch(/^Error: yt-dlp, .* is not installed or cannot run/);
      expect(await outcome(mpv.play(url("ytdl-missing")))).toMatch(/^Error: mpv could not play it: loading failed; yt-dlp, .* is not installed or cannot run/);
    });
  });

  test.each(["play", "enqueue"] as const)("after a missing yt-dlp, %s starts another mpv to look for it, at the same volume", async (how) => {
    await using(async (mpv) => {
      const pid = () => mpv.command("get_property", "pid");
      await mpv.command("set_property", "volume", 40);
      await outcome(mpv.play(url("ytdl-missing")));
      const before = await pid();
      await outcome(mpv[how](url("song")), PAST_START);
      expect(await pid()).not.toBe(before);
      expect(mpv.volume).toBe(40);
      // That one has not missed it, so it stays.
      const after = await pid();
      await outcome(mpv.play(url("song")));
      expect(await pid()).toBe(after);
    });
  });

  test("a file given up on is not played after all", async () => {
    const mpv = new Mpv({ openMs: 200 });
    try {
      await mpv.command("get_property", "pid");
      expect(await outcome(mpv.play(url("opening-loads")))).toContain("did not open the stream within 0.2 s");
      // This fake loads it when it is cut short, and says at once that this ended it.
      await waitFor("mpv to be told to drop it", () => mpv.now.status === "idle");
    } finally {
      await mpv.quit();
    }
  });

  test("what was queued behind a file given up on plays", async () => {
    const mpv = new Mpv({ openMs: 200 });
    try {
      await mpv.command("get_property", "pid");
      const played = outcome(mpv.play(url("opening-stops")));
      await mpv.enqueue(url("song"));
      expect(await played).toContain("did not open the stream within 0.2 s");
      await waitFor("the queued song", () => mpv.now.status === "playing" && mpv.now.title === "song");
      expect((await mpv.playlist()).map((entry) => entry.filename)).toEqual([url("song")]);
    } finally {
      await mpv.quit();
    }
  });

  test("a queued entry that cannot play says why, though no play() waits for it", async () => {
    const skipped: string[] = [];
    const mpv = new Mpv({ onSkipped: (reason) => skipped.push(reason) });
    try {
      for (const [word, reason] of [["ytdl-fails", "yt-dlp could not open it: HTTP Error 403: No ]0;PWNED way"], ["all-broken-list", "mpv could not play it: no audio"]] as const) {
        await mpv.play(url("song"));
        expect(skipped).toEqual([]);
        await mpv.enqueue(url(word));
        await mpv.command("playlist-next");
        await waitFor("the reason", () => skipped.at(-1) === reason);
        skipped.length = 0;
      }
      // A failure play() reports is not told twice, nor as the reason of a file queued after it.
      await expect(mpv.play(url("ytdl-fails"))).rejects.toThrow("HTTP Error 403");
      expect(skipped).toEqual([]);
      await mpv.enqueue(url("all-broken-list"));
      await mpv.command("playlist-next");
      await waitFor("both files of the folder to fail", () => skipped.length === 2);
      expect(skipped).toEqual(["mpv could not play it: unrecognized file format", "mpv could not play it: no audio"]);
    } finally {
      await mpv.quit();
    }
  });

  test("a word typed in full is run by Enter, not completed; part of one is completed", () => {
    const complete = loadDj().commands.dj!.getArgumentCompletions;
    expect(["", "stop", "vol", "add x"].map((typed) => complete(typed))).toEqual([null, null, null, null]);
    expect(complete("p")!.map((item) => item.label)).toEqual(["pause", "prev"]);
  });

  test("a command word followed by more words is a song to play", async () => {
    const { commands, handlers } = loadDj();
    const said: string[] = [];
    try {
      await commands.dj!.handler("stop in the name of love", { cwd: dir, mode: "print", ui: { notify: (message: string) => said.push(message) } });
      expect(said).toEqual(["Playing: ytsearch1:stop in the name of love"]);
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("an mpv that goes away on a skip is not called the last track", async () => {
    const { tools, handlers } = loadDj();
    const run = (name: string, params: object) => tools[name]!.execute("id", params, undefined, undefined, { cwd: dir });
    try {
      await run("dj_play", { query: "http://fake.example/song" });
      expect(await outcome(run("dj_control", { action: "next" }))).toMatch(/^Error: mpv (exited|closed its IPC socket)$/);
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("stop while mpv is still starting cancels the play", async () => {
    const { tools, handlers } = loadDj();
    const run = (name: string, params: object) => tools[name]!.execute("id", params, undefined, undefined, { cwd: dir });
    try {
      const played = outcome(run("dj_play", { query: "http://fake.example/song" }), PAST_START);
      expect((await run("dj_control", { action: "stop" })).content[0]!.text).toBe("Stopped.");
      expect(await played).toBe("Error: Stopped or replaced before it opened.");
      expect(nowPlaying()).toEqual({ status: "idle" });
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("/dj np names what is being opened while mpv starts, and /dj add alone adds nothing", async () => {
    const { tools, commands, handlers } = loadDj();
    const said: string[] = [];
    const ctx = { cwd: dir, mode: "print", ui: { notify: (message: string) => said.push(message) } };
    try {
      await commands.dj!.handler("add", ctx);
      expect(nowPlaying()).toEqual({ status: "idle" });
      const played = outcome(tools.dj_play!.execute("id", { query: "http://fake.example/song" }, undefined, undefined, ctx), PAST_START);
      await commands.dj!.handler("np", ctx);
      expect(said).toEqual(["Give a song, a URL or a file.", "… http://fake.example/song\nVolume 100"]);
      await played;
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("/dj vol without a number is refused, and a volume is kept to 0 to 130", async () => {
    const { tools, commands, handlers } = loadDj();
    const said: string[] = [];
    const ctx = { cwd: dir, mode: "print", ui: { notify: (message: string) => said.push(message) } };
    const volume = async () => ((await tools.dj_status!.execute("id", {})) as unknown as { structuredContent: { volume: number } }).structuredContent.volume;
    try {
      await tools.dj_play!.execute("id", { query: "http://fake.example/song" }, undefined, undefined, ctx);
      await commands.dj!.handler("vol", ctx);
      expect(await volume()).toBe(100);
      await commands.dj!.handler("vol 500", ctx);
      expect(await volume()).toBe(130);
      await commands.dj!.handler("vol -5", ctx);
      expect(await volume()).toBe(0);
      expect(said).toEqual(["Give a volume from 0 to 130.", "Volume 130.", "Volume 0."]);
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("dj_status and /dj np show the track and the queue", async () => {
    const { tools, commands, handlers } = loadDj();
    const said: string[] = [];
    const ctx = { cwd: dir, mode: "print", ui: { notify: (message: string) => said.push(message) } };
    try {
      await tools.dj_play!.execute("id", { query: "http://fake.example/song" }, undefined, undefined, ctx);
      await tools.dj_play!.execute("id", { query: "http://fake.example/later", queue: true }, undefined, undefined, ctx);
      const status = (await tools.dj_status!.execute("id", {})) as unknown as { content: { text: string }[]; structuredContent: unknown };
      await commands.dj!.handler("np", ctx);
      const text = "▶ 1. song\n  2. http://fake.example/later\nVolume 100";
      expect(status.content[0]!.text).toBe(text);
      expect(said).toEqual([text]);
      expect(status.structuredContent).toEqual({
        status: "playing",
        title: "song",
        volume: 100,
        queue: [
          { entry: "http://fake.example/song", current: true },
          { entry: "http://fake.example/later", current: false },
        ],
      });
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("seeking a live stream is refused", async () => {
    const { tools, commands, handlers } = loadDj();
    try {
      await tools.dj_play!.execute("id", { query: "http://fake.example/song" }, undefined, undefined, { cwd: dir });
      let panel: { handleInput: (data: string) => void; render: (width: number) => string[] } | undefined;
      const closed = commands.dj!.handler("", {
        cwd: dir,
        mode: "tui",
        ui: {
          custom: (make: (...args: unknown[]) => typeof panel) =>
            new Promise((done) => (panel = make({ requestRender: () => {} }, plainTheme, undefined, done))),
        },
      });
      await waitFor("the panel", () => panel !== undefined);
      panel!.handleInput("\x1b[C");
      await waitFor("the refusal", () => panel!.render(100).join("\n").includes("A live stream cannot seek."));
      panel!.handleInput("q");
      await closed;
    } finally {
      await handlers.session_shutdown?.();
    }
  });

  test("an mpv that does not say which entry it loads is named as too old", async () => {
    await using(async (mpv) => {
      expect(await outcome(mpv.play(url("mpv-0.32")))).toContain("0.33");
    });
  });
});

describe("Mpv with a fake mpv that never answers quit", () => {
  fakeMpv(
    "deaf",
    `#!${process.execPath}
const path = process.argv.find((arg) => arg.startsWith("--input-ipc-server=")).slice("--input-ipc-server=".length);
require("node:net").createServer((socket) => {
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    for (const line of String(chunk).split("\\n").filter(Boolean)) {
      const { command, request_id } = JSON.parse(line);
      if (command[0] !== "quit" && request_id !== undefined) socket.write(JSON.stringify({ request_id, error: "success", data: null }) + "\\n");
    }
  });
}).listen(path);
`,
  );

  test("quit gives up on it and ends it", async () => {
    const mpv = new Mpv();
    await mpv.command("get_property", "pid");
    expect(await Promise.race([mpv.quit().then(() => "quit"), Bun.sleep(3000).then(() => "still pending")])).toBe("quit");
    expect(mpv.running).toBe(false);
  });
});

describe("Mpv without mpv on PATH", () => {
  fakeMpv("empty", "");

  test("says how to install it", async () => {
    await expect(new Mpv().command("get_property", "pid")).rejects.toThrow("mpv is not installed");
    // Not blamed on yt-dlp, which nobody has asked yet.
    await expect(new Mpv().play(target("https://radio.example/live"))).rejects.toThrow(/^mpv is not installed(?!.*cannot run yt-dlp)/);
  });

  test("says it in Japanese to who reads Japanese", () => {
    const script = `import { Mpv } from ${JSON.stringify(join(import.meta.dir, "../extensions/dj/mpv.ts"))};
await new Mpv().command("get_property", "pid").catch((error) => console.log(error.message));`;
    const { stdout } = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, OPI_LANG: "ja" } });
    expect(stdout.toString()).toStartWith("mpv が入っていません");
  });

  test("inside a game the music's line says so", async () => {
    const { booth } = loadDj();
    const leave = booth.onChange(() => {});
    expect(booth.key("m")).toBe(true);
    await waitFor("the reason", () => booth.line({ theme: plainTheme, width: 76 }).includes("mpv is not installed"));
    leave();
  });
});

interface Loaded {
  booth: Booth;
  tools: Record<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }>;
  commands: Record<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions: (typed: string) => { label: string }[] | null }>;
  handlers: Record<string, (...args: unknown[]) => Promise<void>>;
}

/** What the dj loaded last is playing. */
let nowPlaying: () => NowPlaying;
/** dj as pi loads it, with what it registered. */
function loadDj(): Loaded {
  const loaded: Omit<Loaded, "booth"> = { tools: {}, commands: {}, handlers: {} };
  const dj = createDj({
    on: (event: string, handler: Loaded["handlers"][string]) => (loaded.handlers[event] = handler),
    registerCommand: (name: string, command: Loaded["commands"][string]) => (loaded.commands[name] = command),
    registerTool: (tool: { name: string } & Loaded["tools"][string]) => (loaded.tools[tool.name] = tool),
  } as never);
  dj.register();
  nowPlaying = () => dj.booth.now;
  return { ...loaded, booth: dj.booth };
}

test("radio without words asks for a genre or station instead of searching for one", async () => {
  const saved = globalThis.fetch;
  let searches = 0;
  globalThis.fetch = (async () => {
    searches++;
    return new Response("[]");
  }) as unknown as typeof fetch;
  const { tools, commands } = loadDj();
  const said: string[] = [];
  const ctx = { cwd: dir, mode: "print", ui: { notify: (message: string) => said.push(message) } };
  try {
    await commands.dj!.handler("radio ", ctx);
    expect(said).toEqual(["Give a genre or a station name."]);
    await expect(tools.dj_radio!.execute("id", { query: "  " }, undefined, undefined, ctx)).rejects.toThrow("Give a genre or a station name.");
  } finally {
    globalThis.fetch = saved;
  }
  expect(searches).toBe(0);
});

describe.skipIf(Bun.which("mpv") === null)("Mpv", () => {
  test("plays, queues, pauses and reports what is playing over IPC", async () => {
    const mpv = new Mpv({ extraArgs: ["--ao=null", "--no-config"] });
    const broken = join(dir, "broken.mp3");
    writeFileSync(broken, "not audio");
    try {
      expect(await mpv.play(target("av://lavfi:sine=frequency=440:duration=30"))).toContain("sine");
      await mpv.enqueue(target("av://lavfi:sine=frequency=880:duration=30"));
      expect((await mpv.command("get_property", "playlist")) as unknown[]).toHaveLength(2);

      // Observed, not asked: wait until mpv has announced them.
      await waitFor("both tracks to play", () => {
        const seen = mpv.now as { status: string; position?: number; duration?: number };
        return seen.status === "playing" && (seen.position ?? 0) > 0 && (seen.duration ?? 0) > 0 && mpv.queue.length === 2;
      }, 5000);
      // lavfi's duration is an estimate that grows while it plays.
      const now = mpv.now as { status: string; position?: number; duration?: number };
      expect(now.status).toBe("playing");
      expect(now.position).toBeGreaterThan(0);
      expect(now.duration).toBeGreaterThan(0);
      expect(mpv.queue.map((entry) => entry.current === true)).toEqual([true, false]);

      await mpv.command("set_property", "pause", true);
      expect(await mpv.command("get_property", "pause")).toBe(true);
      await mpv.command("playlist-next");
      expect(await mpv.command("get_property", "playlist-pos")).toBe(1);
      await expect(mpv.play(target(broken))).rejects.toThrow("could not play");
    } finally {
      await mpv.quit();
    }
    expect(mpv.running).toBe(false);
    expect(mpv.now).toEqual({ status: "idle" });
  }, 20_000);

  test("an album's cover art is not a track, and a broken file in the queue says so", async () => {
    const album = join(dir, "album");
    mkdirSync(album);
    writeFileSync(join(album, "cover.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    copyFileSync(join(import.meta.dir, "../extensions/dj/123.mp3"), join(album, "track.mp3"));
    const broken = join(dir, "broken-queued.mp3");
    writeFileSync(broken, "not audio");
    const skipped: string[] = [];
    const mpv = new Mpv({ extraArgs: ["--ao=null", "--no-config"], onSkipped: (reason) => skipped.push(reason) });
    try {
      await mpv.play(target(album));
      expect((await mpv.playlist()).map((entry) => describeEntry(entry.filename))).toEqual(["track"]);
      await mpv.enqueue(target(broken));
      await mpv.command("playlist-next");
      await waitFor("the reason", () => skipped.length > 0);
      expect(skipped).toEqual([expect.stringContaining("mpv could not play it")]);
    } finally {
      await mpv.quit();
    }
  });

  test("starts where the folder for temporary files has a name too long for a socket", async () => {
    const long = join(dir, "x".repeat(100));
    mkdirSync(long);
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = long;
    const mpv = new Mpv({ extraArgs: ["--ao=null", "--no-config"] });
    try {
      expect(await mpv.command("get_property", "pid")).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      await mpv.quit();
    }
  }, 60_000);

  test("the player's keys skip and set the volume, and /dj prev goes back", async () => {
    const home = join(dir, "mpv-keys");
    mkdirSync(home);
    writeFileSync(join(home, "mpv.conf"), "ao=null\n");
    const saved = process.env.MPV_HOME;
    process.env.MPV_HOME = home;
    const { commands, tools, handlers } = loadDj();
    const said: string[] = [];
    type Panel = { handleInput: (data: string) => void; render: (width: number) => string[] };
    let panel: Panel | undefined;
    const ctx = {
      cwd: dir,
      mode: "tui",
      ui: {
        notify: (message: string) => said.push(message),
        custom: (make: (...args: unknown[]) => Panel) => new Promise((done) => (panel = make({ requestRender: () => {} }, plainTheme, undefined, done))),
      },
    };
    const shows = (what: string) => waitFor(what, () => panel!.render(120).join("\n").includes(what), 5000);
    try {
      await tools.dj_play!.execute("id", { query: "av://lavfi:sine=duration=30" }, undefined, undefined, ctx);
      await tools.dj_play!.execute("id", { query: "av://lavfi:sine=duration=31", queue: true }, undefined, undefined, ctx);
      const closed = commands.dj!.handler("", ctx);
      await waitFor("the panel", () => panel !== undefined);
      await shows("Queue 1/2");
      panel!.handleInput("n");
      await shows("Queue 2/2");
      panel!.handleInput("n");
      await shows("This is the last track.");
      panel!.handleInput("p");
      await shows("Queue 1/2");
      panel!.handleInput("+");
      await shows(" 105 ");
      panel!.handleInput("-");
      panel!.handleInput("-");
      await shows(" 95 ");
      panel!.handleInput("n");
      await shows("Queue 2/2");
      await commands.dj!.handler("prev", ctx);
      expect(said).toEqual(["Back one track."]);
      await shows("Queue 1/2");
      panel!.handleInput("q");
      await closed;
    } finally {
      await handlers.session_shutdown?.();
      if (saved === undefined) delete process.env.MPV_HOME;
      else process.env.MPV_HOME = saved;
    }
  }, 60_000);

  test("concurrent first commands share one mpv", async () => {
    const mpv = new Mpv({ extraArgs: ["--ao=null", "--no-config"] });
    try {
      const [a, b] = await Promise.all([mpv.command("get_property", "pid"), mpv.command("get_property", "pid")]);
      expect(a).toBe(b);
    } finally {
      await mpv.quit();
    }
  }, 20_000);

  test("pausing while idle answers that nothing is playing and leaves the next track audible", async () => {
    const home = join(dir, "mpv-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "mpv.conf"), "ao=null\n");
    const saved = process.env.MPV_HOME;
    process.env.MPV_HOME = home;
    const { tools, handlers } = loadDj();
    const ctx = { cwd: dir };
    const run = async (name: string, params: object) => (await tools[name]!.execute("id", params, undefined, undefined, ctx)).content[0]!.text;
    try {
      await run("dj_play", { query: "av://lavfi:sine=duration=30" });
      // A pause left from before the stop must not silence the next track either.
      await run("dj_control", { action: "pause" });
      await waitFor("paused", () => nowPlaying().status === "paused", 5000);
      await run("dj_control", { action: "stop" });
      await waitFor("idle", () => nowPlaying().status === "idle", 5000);
      for (const action of ["pause", "resume", "toggle"]) expect(await run("dj_control", { action })).toBe("Nothing is playing.");
      await run("dj_play", { query: "av://lavfi:sine=duration=30", queue: true });
      await waitFor("playing", () => nowPlaying().status === "playing", 5000);
    } finally {
      await handlers.session_shutdown?.();
      if (saved === undefined) delete process.env.MPV_HOME;
      else process.env.MPV_HOME = saved;
    }
  }, 20_000);
});
