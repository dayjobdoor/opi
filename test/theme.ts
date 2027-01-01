import type { Paint } from "../extensions/ui.ts";

/** Text without color, for what a panel says. */
export const plain: Paint = { fg: (_color, text) => text, bold: (text) => text };
/** Escape sequences around each piece, for what a panel measures and cuts. */
export const ansi: Paint = { fg: (_color, text) => `\x1b[38;5;4m${text}\x1b[39m`, bold: (text) => `\x1b[1m${text}\x1b[22m` };
