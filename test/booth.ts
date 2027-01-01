import { Booth } from "../extensions/dj/booth.ts";
import { Mpv } from "../extensions/dj/mpv.ts";

/** A booth whose player was never started: what a game has when nobody asked for music. */
export const silentBooth = (press: (key: string) => void = () => {}): Booth => new Booth({ mpv: new Mpv(), press });
