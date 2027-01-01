import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** What drawing needs of pi's theme. */
export type Paint = Pick<Theme, "fg" | "bold">;

export const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));
export const center = (text: string, width: number): string => " ".repeat(Math.max(0, Math.floor((width - visibleWidth(text)) / 2))) + text;

/** The whole screen with `lines` in its middle: an overlay shorter than the terminal would leave pi's own text around it. */
export function fill(lines: readonly string[], rows: number): { lines: string[]; top: number } {
  const top = Math.max(0, Math.floor((rows - lines.length) / 2));
  return { top, lines: Array.from({ length: rows }, (_, i) => lines[i - top] ?? "") };
}

/** "key label · key label", broken into as few lines as fit, and those as even as they go. */
export function keyHelp({ items, width, theme }: { items: readonly (readonly [string, string])[]; width: number; theme: Paint }): string[] {
  const parts = items.map(([key, label]) => ({ text: `${theme.fg("accent", key)} ${theme.fg("muted", label)}`, size: visibleWidth(key) + 1 + visibleWidth(label) }));
  const wrap = (limit: number): string[][] => {
    const lines: string[][] = [];
    let used = Number.POSITIVE_INFINITY;
    for (const { text, size } of parts) {
      if (used + 3 + size <= limit) lines.at(-1)!.push(text);
      else {
        lines.push([text]);
        used = -3;
      }
      used += 3 + size;
    }
    return lines;
  };
  let lines = wrap(width);
  for (let limit = width - 1; limit > 0; limit--) {
    const narrower = wrap(limit);
    if (narrower.length > lines.length) break;
    lines = narrower;
  }
  return lines.map((line) => truncateToWidth(line.join(theme.fg("dim", " · ")), width, "…"));
}

/** Every screen opens over all of pi's, so a 24-row terminal fits a whole game. */
export const FULLSCREEN = { overlay: true, overlayOptions: { anchor: "center", width: "100%" } } as const;
