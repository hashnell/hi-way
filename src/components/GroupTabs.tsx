// Browser-style tabs, one per group, over a dialog's list (snippets, SFTP bookmarks).

import { type KeyboardEvent, type RefObject, useEffect } from "react";
import { cls } from "../lib/util";

export interface GroupTab {
  /** group name; empty = the entries without a group */
  group: string;
  count: number;
}

/** The group to show: the wanted one, or the first if it is gone (renamed, last entry deleted…). */
export function activeGroup(tabs: { group: string }[], wanted: string): string {
  return (tabs.find((t) => t.group === wanted) ?? tabs[0])?.group ?? "";
}

/** The group `dir` tabs away from `active`, going round at the ends. */
export function stepGroup(tabs: { group: string }[], active: string, dir: -1 | 1): string {
  if (!tabs.length) return "";
  const i = tabs.findIndex((t) => t.group === active);
  return tabs[(i + dir + tabs.length) % tabs.length].group;
}

/** Ctrl+Tab / Ctrl+Shift+Tab: which way to go, or 0 for any other key. */
export function ctrlTabDir(e: KeyboardEvent): -1 | 0 | 1 {
  if (e.key !== "Tab" || !e.ctrlKey || e.altKey || e.metaKey) return 0;
  return e.shiftKey ? -1 : 1;
}

/** Plain ← / →: which way to go, or 0 for any other key. */
export function arrowDir(e: KeyboardEvent): -1 | 0 | 1 {
  if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return 0;
  return e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
}

/** `active` null = no tab is open (a filter is showing entries of every group). */
export function GroupTabs({ ref, tabs, active, onOpen }: { ref: RefObject<HTMLDivElement | null>; tabs: GroupTab[]; active: string | null; onOpen: (group: string) => void }) {
  useEffect(() => {
    ref.current?.querySelector(".tab--active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [ref, active]);
  return (
    <div ref={ref} className="tabbar group-tabs" role="tablist">
      {tabs.map(({ group, count }) => (
        <button
          key={group}
          type="button"
          role="tab"
          aria-selected={group === active}
          className={cls("tab", group === active && "tab--active")}
          title={group || "Entries without a group"}
          onClick={() => onOpen(group)}
        >
          <span className="tab__title">{group || "Ungrouped"}</span>
          <span className="tab__count">{count}</span>
        </button>
      ))}
    </div>
  );
}
