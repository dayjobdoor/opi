// Text on screen is English or Japanese: OPI_LANG (en | ja) wins, otherwise the locale (LC_ALL, LC_MESSAGES, LANG) decides.
// That goes for what the dj tools answer too: they share their words with /dj. What the model reads to choose a tool is English.
export type Lang = "en" | "ja";

function detectLang(env: Record<string, string | undefined>): Lang {
  const chosen = env.OPI_LANG?.toLowerCase();
  if (chosen === "en" || chosen === "ja") return chosen;
  return (env.LC_ALL || env.LC_MESSAGES || env.LANG || "").toLowerCase().startsWith("ja") ? "ja" : "en";
}

const lang = detectLang(process.env);

/** The variant for the user's language: `t({ en: "Paused.", ja: "一時停止しました。" })`. */
export const t = <T>(text: Record<Lang, T>): T => text[lang];
export const currentLang = (): Lang => lang;
