import { useCallback, useRef, useState } from "react";
import type { FileEntry } from "../api";
import { errMsg } from "../lib/util";

export interface Browser {
  path: string;
  entries: FileEntry[];
  loading: boolean;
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
  const [error, setError] = useState<string | null>(null);
  const req = useRef(0);
  const pathRef = useRef("");

  const navigate = useCallback(
    async (p: string) => {
      if (!lister) return false;
      const my = ++req.current;
      setLoading(true);
      setError(null);
      try {
        const list = await lister(p);
        if (my !== req.current) return false;
        pathRef.current = p;
        setPath(p);
        setEntries(list);
        setLoading(false);
        return true;
      } catch (e) {
        if (my !== req.current) return false;
        setLoading(false);
        setError(errMsg(e));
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
    setPath("");
    setEntries([]);
    setError(null);
    setLoading(false);
  }, []);

  return { path, entries, loading, error, navigate, refresh, setError, reset };
}
