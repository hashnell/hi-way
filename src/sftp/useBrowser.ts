import { useCallback, useRef, useState } from "react";
import type { FileEntry } from "../api";
import { errMsg } from "../lib/util";

export interface Browser {
  path: string;
  entries: FileEntry[];
  loading: boolean;
  /** opening another folder: the list is blanked until it arrives (refreshes keep the list) */
  switching: boolean;
  error: string | null;
  /** opens a folder, or `fallback` if that cannot be opened */
  navigate: (path: string, fallback?: string) => Promise<boolean>;
  refresh: () => Promise<boolean>;
  /** folder history, like a browser's (Alt+Left / Alt+Right) */
  back: () => Promise<boolean>;
  forward: () => Promise<boolean>;
  setError: (e: string | null) => void;
  reset: () => void;
}

/** folders kept in the back / forward history */
const HISTORY_MAX = 100;

export function useBrowser(lister: ((path: string) => Promise<FileEntry[]>) | null): Browser {
  const [path, setPath] = useState("");
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const req = useRef(0);
  const pathRef = useRef("");
  /** the list of the folder shown (pathRef), to put back if opening another one fails */
  const shownRef = useRef<FileEntry[]>([]);
  /**
   * Folders visited, oldest first; `index` is the one shown. `pending` is the index a back /
   * forward still loading is heading for, so pressing Alt+Left twice quickly goes back two.
   */
  const hist = useRef({ list: [] as string[], index: -1, pending: null as number | null });

  /** Opens `p`. `to` is the history index for a back / forward; without it a new folder is
   * added to the history (dropping the forward part, as in a browser). */
  const go = useCallback(
    async (p: string, to?: number, fallback?: string): Promise<boolean> => {
      if (!lister) return false;
      const my = ++req.current;
      const h = hist.current;
      h.pending = to ?? null;
      // another folder: blank the list right away, so a double-click visibly took
      const changing = p !== pathRef.current;
      if (changing) setEntries([]);
      setSwitching(changing);
      setLoading(true);
      setError(null);
      try {
        const list = await lister(p);
        if (my !== req.current) return false;
        pathRef.current = p;
        shownRef.current = list;
        h.pending = null;
        if (to != null) h.index = to;
        else if (h.list[h.index] !== p) {
          h.list = [...h.list.slice(0, h.index + 1), p].slice(-HISTORY_MAX);
          h.index = h.list.length - 1;
        }
        setPath(p);
        setEntries(list);
        setLoading(false);
        setSwitching(false);
        return true;
      } catch (e) {
        if (my !== req.current) return false;
        h.pending = null;
        if (fallback != null && fallback !== p) return go(fallback);
        // a folder in the history that can't be opened (deleted, no access…) is dropped,
        // so the next Alt+Left / Alt+Right moves on past it
        if (to != null) {
          h.list.splice(to, 1);
          if (to < h.index) h.index--;
        }
        setLoading(false);
        setSwitching(false);
        setError(errMsg(e));
        // back to the folder still shown — also when a newer request had blanked the list
        // (open B, then refresh A before B arrives: the refresh is not "changing")
        setEntries(shownRef.current);
        if (!pathRef.current) {
          pathRef.current = p;
          setPath(p);
        }
        return false;
      }
    },
    [lister],
  );

  const navigate = useCallback((p: string, fallback?: string) => go(p, undefined, fallback), [go]);
  const refresh = useCallback(() => go(pathRef.current), [go]);

  const step = useCallback(
    (by: -1 | 1) => {
      const h = hist.current;
      const to = (h.pending ?? h.index) + by;
      if (to < 0 || to >= h.list.length) return Promise.resolve(false);
      return go(h.list[to], to);
    },
    [go],
  );
  const back = useCallback(() => step(-1), [step]);
  const forward = useCallback(() => step(1), [step]);

  // The history is kept: after a reconnect, Alt+Left goes back to the folder you were in.
  const reset = useCallback(() => {
    req.current++;
    hist.current.pending = null;
    pathRef.current = "";
    shownRef.current = [];
    setPath("");
    setEntries([]);
    setError(null);
    setLoading(false);
    setSwitching(false);
  }, []);

  return { path, entries, loading, switching, error, navigate, refresh, back, forward, setError, reset };
}
