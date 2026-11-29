// Client-side listeners for backend events not covered by api.ts helpers.
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface ForwardErrorEvent {
  connId: string;
  forwardId: string;
  error: string;
}

/** Fired when an autoStart forward fails at connect time. */
export const onForwardError = (cb: (p: ForwardErrorEvent) => void): Promise<UnlistenFn> =>
  listen<ForwardErrorEvent>("forward-error", (e) => cb(e.payload));
