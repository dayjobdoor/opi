import { arr, compile, int, obj, type Static, str } from "@earendil-works/pi-schema";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../i18n.ts";

/** What a stream or a public list calls itself reaches the terminal and the model: no control, bidi or zero-width characters. */
export const plain = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\p{Cf}/gu, "").trim();

/** Something mpv can open: made only by resolveTarget() or streamTarget(). */
export type Target = string & { readonly __brand: "Target" };

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SEARCH_PREFIX = "ytdl://ytsearch1:";

/** The track the package ships, played when nothing is named. Resolved from this file, so PI_PACKAGE_DIR installs work. */
const DEFAULT_TRACK = fileURLToPath(new URL("./123.mp3", import.meta.url)) as Target;

/** Nothing: the default track. A URL as is (yt-dlp covers YouTube, SoundCloud, Bandcamp...), a local file or folder, else a YouTube search. */
export function resolveTarget({ input, cwd }: { input: string; cwd: string }): Target {
  const text = input.trim();
  if (!text) return DEFAULT_TRACK;
  if (URL_SCHEME.test(text)) return text as Target;
  const path = resolve(cwd, text.replace(/^~(?=$|\/)/, homedir()));
  if (existsSync(path)) return path as Target;
  return `${SEARCH_PREFIX}${text}` as Target;
}

const streamTarget = (url: string): Target | undefined => (/^https?:\/\//i.test(url) ? (url as Target) : undefined);

/** A file without a title tag is named by its file name, which mpv gives with the extension. */
export const trackTitle = (name: string): string => name.replace(/(?<=.)\.(?:aac|aiff?|flac|m4a|mkv|mp3|mp4|oga|ogg|opus|wav|webm|wma)$/i, "");

/** A playlist entry for listing: the words of a YouTube search, a local file's name, else the URL itself. */
export function describeEntry(filename: string): string {
  if (filename.startsWith(SEARCH_PREFIX)) return plain(filename.slice(SEARCH_PREFIX.length));
  return plain(URL_SCHEME.test(filename) ? filename : trackTitle(basename(filename)));
}

const ApiStation = obj(
  {
    name: str(),
    url_resolved: str(),
    country: str(),
    codec: str(),
    bitrate: int(),
    lastcheckok: int(),
  },
  { open: true },
);
const ApiStations = compile(arr(ApiStation));

export type Station = Pick<Static<typeof ApiStation>, "country" | "codec" | "bitrate"> & { name: string; url: Target };

const RADIO_API = "https://all.api.radio-browser.info/json/stations/search";

/** Stations from radio-browser.info, most listened first: by tag (genre) when any match, else by name. */
export async function searchStations({
  query,
  limit = 5,
  fetcher = fetch,
}: {
  query: string;
  limit?: number;
  fetcher?: typeof fetch;
}): Promise<Station[]> {
  for (const field of ["tag", "name"] as const) {
    const url = new URL(RADIO_API);
    url.search = new URLSearchParams({
      [field]: query.trim().toLowerCase(),
      order: "clickcount",
      reverse: "true",
      hidebroken: "true",
      limit: String(limit),
    }).toString();
    const response = await fetcher(url, { headers: { "User-Agent": "opi/1.0 (dayjobdoor)" }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(t({ en: `radio-browser.info answered ${response.status}`, ja: `radio-browser.info がエラー ${response.status} を返しました` }));
    const result = ApiStations.validate(await response.json());
    if (!result.ok) {
      const detail = `${result.errors[0]?.path} ${result.errors[0]?.message}`;
      throw new Error(t({ en: `radio-browser.info sent an unexpected answer: ${detail}`, ja: `radio-browser.info から想定外の形の応答が届きました: ${detail}` }));
    }
    const stations = result.value.flatMap((s) => {
      const url = streamTarget(s.url_resolved);
      return s.lastcheckok === 1 && url ? [{ name: plain(s.name), url, country: plain(s.country), codec: plain(s.codec), bitrate: s.bitrate }] : [];
    });
    if (stations.length) return stations;
  }
  return [];
}
