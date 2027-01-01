#!/usr/bin/env bun
// Types vhs commands (stdin) into a real pi that has only this checkout's opi loaded, in a throwaway home, and keeps what it saw.
// opi.ts <run> [--lang en|ja] [--cols 110] [--rows 40] [--extra <extension path>] < steps
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repo = resolve(import.meta.dir, "../../../..");
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: { lang: { type: "string", default: "en" }, cols: { type: "string", default: "110" }, rows: { type: "string", default: "40" }, extra: { type: "string" } },
});
const [run] = positionals;
const steps = await Bun.stdin.text();
if (!run || !/^[a-z0-9-]+$/.test(run) || !/^Wait\+Screen/m.test(steps)) {
  console.error("opi.ts <run-name> [--lang en] [--cols 110] [--rows 40] [--extra path] < steps, with at least one Wait+Screen: without one nothing is proved");
  process.exit(2);
}
const out = join("/tmp/opi-verify", `${run}-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}`);
mkdirSync(out, { recursive: true });
const home = realpathSync(mkdtempSync(join(tmpdir(), "opi-home-")));
for (const dir of ["agent", "work", "mpv"]) mkdirSync(join(home, dir));
writeFileSync(join(home, "agent/settings.json"), JSON.stringify({ quietStartup: true }));
// The music plays into nothing: a check should not make noise.
writeFileSync(join(home, "mpv/mpv.conf"), "ao=null\n");
// Quoted for the shell inside vhs's own double quotes: a checkout may lie in a folder with a space in its name.
const extra = flags.extra ? ` -e '${resolve(flags.extra)}'` : "";
const tape = [
  "Output screens.txt",
  "Set Shell bash",
  "Set FontSize 14",
  "Set Padding 10",
  `Set Width ${Math.ceil(Number(flags.cols) * 9.3) + 25}`,
  `Set Height ${Math.ceil(Number(flags.rows) * 17) + 20}`,
  `Type "cd '${join(home, "work")}'; clear; pi -e '${repo}'${extra}"`,
  "Enter",
  // pi drops what is typed before its extensions are up; its footer names the folder once it is ready.
  "Wait+Screen@120s /~\\/work/",
  "Sleep 2s",
  steps.trim(),
  "Screenshot end.png",
  "Sleep 500ms",
].join("\n");
writeFileSync(join(out, "steps.tape"), tape);
try {
  const vhs = Bun.spawnSync(["vhs", "steps.tape"], {
    cwd: out,
    env: {
      PATH: process.env.PATH!,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: "en_US.UTF-8",
      ANTHROPIC_API_KEY: "unused",
      PI_SKIP_VERSION_CHECK: "1",
      OPI_LANG: flags.lang,
      HOME: home,
      PI_CODING_AGENT_DIR: join(home, "agent"),
      MPV_HOME: join(home, "mpv"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const frames = (await Bun.file(join(out, "screens.txt")).text().catch(() => "")).split(/^─{80}\n/m).map((frame) => frame.trimEnd());
  const seen = frames.filter((frame, i) => frame.trim() && frame !== frames[i - 1]);
  const [, failure, last] = vhs.stderr.toString().match(/failed to execute command: (.*?)(?:; last value was: ([\s\S]*))?$/) ?? [];
  if (last) seen.push(last.trimEnd());
  writeFileSync(join(out, "screens.txt"), seen.join(`\n${"═".repeat(80)}\n`));
  console.log(seen.at(-1) ?? "(nothing was drawn)");
  if (vhs.exitCode !== 0) console.log(`FAILED: ${failure ?? vhs.stderr.toString().trim()}`);
  console.log(`evidence: ${out}`);
  process.exitCode = vhs.exitCode === 0 ? 0 : 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
