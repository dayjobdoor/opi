import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { type Color, colorToHex, colorToOklch } from "@earendil-works/pi-tui";
import { KINDS, type Kind } from "./engine.ts";

export type Palette = Record<Kind, ThemeColor>;

// Guideline colors as OKLCH hues, in hue order: red Z, orange L, yellow O, green S, cyan I, blue J, purple T.
const TARGETS: [Kind, number][] = [
  ["Z", 25],
  ["L", 55],
  ["O", 95],
  ["S", 145],
  ["I", 200],
  ["J", 260],
  ["T", 305],
];

// Foreground tokens themes usually give a hue; the first token wins when several share a color.
const CANDIDATES: ThemeColor[] = [
  "error",
  "warning",
  "success",
  "accent",
  "mdLink",
  "customMessageLabel",
  "syntaxString",
  "syntaxNumber",
  "syntaxType",
  "syntaxKeyword",
  "syntaxFunction",
  "syntaxVariable",
  "mdHeading",
  "mdCode",
  "bashMode",
  "border",
  "borderAccent",
  "thinkingLow",
  "thinkingMedium",
  "thinkingHigh",
  "thinkingXhigh",
  "thinkingMax",
];

/** Below this OKLCH chroma a token reads as gray. */
const MIN_CHROMA = 0.07;
/** Tokens further than this in OKLCH lightness from the theme's text color are too faint or too dark on its background. */
const MAX_LIGHTNESS_GAP = 0.3;
/** Neighboring pieces closer than this in hue are hard to tell apart; each degree short costs double. */
const MIN_HUE_GAP = 30;

/**
 * Picks, for each tetromino, the theme token closest to its Guideline hue, so pieces keep their familiar colors on
 * any theme while every color still comes from the theme. Seven distinct colors when the theme has them.
 */
export function piecePalette(colors: Readonly<Partial<Record<ThemeColor, Color>>>): Palette {
  const text = colors.text ? colorToOklch(colors.text).l : 0.5;
  const seen = new Set<string>();
  const hues: { token: ThemeColor; h: number }[] = [];
  for (const token of CANDIDATES) {
    const color = colors[token];
    if (!color) continue;
    const { l, c, h } = colorToOklch(color);
    const hex = colorToHex(color);
    if (c < MIN_CHROMA || Math.abs(l - text) > MAX_LIGHTNESS_GAP || seen.has(hex)) continue;
    seen.add(hex);
    hues.push({ token, h });
  }
  hues.sort((a, b) => a.h - b.h);
  const fallback = Object.fromEntries(KINDS.map((kind) => [kind, "text"])) as Palette;
  if (hues.length === 0) return fallback;
  if (hues.length < TARGETS.length) {
    for (const [kind, target] of TARGETS) fallback[kind] = nearest(hues, target).token;
    return fallback;
  }

  // Both lists are in hue order, so the best match keeps that order up to a rotation: try every subset and rotation.
  // ponytail: C(n, 7) × 7 steps, 24,024 for pi's dark theme; a DP over the circle if themes grow huge.
  let best = { cost: Infinity, picks: [] as ThemeColor[] };
  for (const subset of combinations(hues, TARGETS.length)) {
    for (let shift = 0; shift < subset.length; shift++) {
      let cost = 0;
      for (const [i, [, target]] of TARGETS.entries()) {
        const { h } = subset[(i + shift) % subset.length]!;
        cost += distance(h, target) + 2 * Math.max(0, MIN_HUE_GAP - distance(h, subset[(i + shift + 1) % subset.length]!.h));
      }
      if (cost < best.cost) best = { cost, picks: TARGETS.map((_, i) => subset[(i + shift) % subset.length]!.token) };
    }
  }
  return Object.fromEntries(TARGETS.map(([kind], i) => [kind, best.picks[i]])) as Palette;
}

function nearest<T extends { h: number }>(hues: T[], target: number): T {
  return hues.reduce((a, b) => (distance(b.h, target) < distance(a.h, target) ? b : a));
}

function distance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

function* combinations<T>(items: T[], size: number, start = 0, picked: T[] = []): Generator<T[]> {
  if (picked.length === size) {
    yield picked;
    return;
  }
  for (let i = start; i <= items.length - (size - picked.length); i++) yield* combinations(items, size, i + 1, [...picked, items[i]!]);
}
