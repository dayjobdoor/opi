import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createDj } from "./dj/dj.ts";
import { currentLang, t } from "./i18n.ts";
import { Lobby, ROOMS, type Room } from "./lobby.ts";
import { createShogi } from "./shogi/shogi.ts";
import { TEXT } from "./shogi/text.ts";
import { level } from "./tetris/engine.ts";
import { createTetris } from "./tetris/tetris.ts";
import { FULLSCREEN } from "./ui.ts";

export default function opi(pi: ExtensionAPI) {
  const dj = createDj(pi);
  const { booth } = dj;
  const rooms = { shogi: createShogi(pi, booth), tetris: createTetris(pi, booth), dj };
  let started = false;

  const register = () => {
    pi.registerCommand("opi", {
      description: t({ en: "The arcade: shogi, Tetris and a DJ. /opi shogi|tetris|dj goes straight in", ja: "ゲームセンター: 将棋・テトリス・DJ。/opi shogi|tetris|dj で直接入る" }),
      getArgumentCompletions: (prefix) => {
        const matches = ROOMS.filter((room) => room.startsWith(prefix) && room !== prefix).map((room) => ({ value: room, label: room }));
        return prefix && matches.length ? matches : null;
      },
      handler: async (args, ctx) => {
        if (ctx.mode !== "tui") return ctx.ui.notify(t({ en: "/opi needs the interactive terminal.", ja: "/opi は対話モードの端末でのみ使えます。" }), "error");
        const word = args.trim().toLowerCase();
        if (!word) return lobby(ctx);
        const room = ROOMS.find((name) => name === word);
        if (room) return rooms[room].open(ctx);
        ctx.ui.notify(t({ en: `No room "${word}". Try shogi, tetris or dj.`, ja: `「${word}」はありません。shogi / tetris / dj を指定してください。` }), "error");
      },
    });
  };

  pi.on("session_start", async () => {
    if (started) return;
    started = true;
    // Another package may bring its own /dj or /tetris. pi would rename both to /dj:1 and /dj:2, so the other keeps the name,
    // and its tools, and here the room is /opi dj.
    const taken = new Set(pi.getCommands().map((command) => command.name));
    // Another copy of opi is loaded: the opi command, with the package installed in pi as well.
    if (taken.has("opi")) return;
    register();
    for (const room of ROOMS) if (!taken.has(room)) rooms[room].register();
  });

  function notes(ctx: ExtensionContext): Record<Room, string> {
    const shogi = rooms.shogi.load(ctx.sessionManager);
    const tetris = rooms.tetris.load(ctx.sessionManager);
    const { wins, losses, draws } = shogi.tally;
    const { now } = booth;
    return {
      shogi: shogi.moves
        ? t({ en: `saved at move ${shogi.moves.length}`, ja: `${shogi.moves.length}手目まで保存` })
        : wins + losses + draws
          ? TEXT[currentLang()].tally(shogi.tally)
          : t({ en: "5 levels or a friend", ja: "CPU 5段階・二人対局" }),
      tetris: tetris.game
        ? t({ en: `saved at level ${level(tetris.game)}`, ja: `レベル${level(tetris.game)}で保存` })
        : tetris.best
          ? t({ en: `best ${tetris.best}`, ja: `ベスト ${tetris.best}` })
          : t({ en: "Guideline rules", ja: "ガイドライン準拠" }),
      dj: now.status === "playing" || now.status === "paused" ? now.title : t({ en: "songs, URLs, radio", ja: "曲・URL・ラジオ" }),
    };
  }

  async function lobby(ctx: ExtensionContext): Promise<void> {
    let last: Room | undefined;
    for (;;) {
      const room = await ctx.ui.custom<Room | undefined>((tui, theme, _keybindings, close) => new Lobby({ tui, theme, booth, notes: notes(ctx), last, close }), FULLSCREEN);
      if (!room) return;
      last = room;
      await rooms[room].open(ctx);
    }
  }
}
