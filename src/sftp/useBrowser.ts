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
  navigate: (path: string) => Promise<boolean>;
  refresh: () => Promise<boolean>;
  setError: (e: string | null) => void;
  reset: () => void;
}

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

  const navigate = useCallback(
    async (p: string) => {
      if (!lister) return false;
      const my = ++req.current;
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
        setPath(p);
        setEntries(list);
        setLoading(false);
        setSwitching(false);
        return true;
      } catch (e) {
        if (my !== req.current) return false;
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

  const refresh = useCallback(() => navigate(pathRef.current), [navigate]);
  const reset = useCallback(() => {
    req.current++;
    pathRef.current = "";
    shownRef.current = [];
    setPath("");
    setEntries([]);
    setError(null);
    setLoading(false);
    setSwitching(false);
  }, []);

  return { path, entries, loading, switching, error, navigate, refresh, setError, reset };
}
