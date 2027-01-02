// "A new version is out": asks GitHub once a day (Settings → Updates). It only tells; the user
// downloads and installs it from the release page.
import { openUrl } from "@tauri-apps/plugin-opener";
import { type UpdateInfo, updateCheck } from "../api";
import { getSettings } from "./settings";
import { toast, useUi } from "./ui";

const KEY = "hiway.updates.v1";
const DAY = 24 * 3600_000;

interface Memory {
  /** when GitHub last answered */
  checked: number;
  /** a version the user does not want to hear about again */
  skip: string | null;
}

function load(): Memory {
  try {
    const m = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Memory>;
    return { checked: Number(m.checked) || 0, skip: typeof m.skip === "string" ? m.skip : null };
  } catch {
    return { checked: 0, skip: null };
  }
}

function remember(patch: Partial<Memory>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...load(), ...patch }));
  } catch {
    /* ignore */
  }
}

/** The release's page. `latest` is digits and dots (checked by the backend), not text from the answer. */
const openRelease = (latest: string) =>
  void openUrl(`https://github.com/hashnell/hi-way/releases/tag/v${latest}`).catch((e) => toast.error("Could not open the browser", e));

function tell(u: UpdateInfo) {
  useUi.getState().pushToast({
    id: "update",
    kind: "info",
    text: `Hi-Way ${u.latest} is out`,
    detail: `You have ${u.current}.`,
    actions: [
      { label: "Download…", onClick: () => openRelease(u.latest) },
      { label: "Later", onClick: () => {} },
      { label: "Skip this version", onClick: () => remember({ skip: u.latest }) },
    ],
  });
}

/** "Check for updates" in the Tools menu and the About box: always says something. */
export async function checkForUpdates(): Promise<void> {
  const id = toast.progress("Looking for a new version…");
  try {
    const u = await updateCheck();
    remember({ checked: Date.now(), skip: null });
    if (u.newer) tell(u);
    else toast.success("You have the latest version", `Hi-Way ${u.current}`);
  } catch (e) {
    toast.error("Could not look for a new version", e);
  } finally {
    toast.dismiss(id);
  }
}

async function dailyCheck() {
  const m = load();
  const age = Date.now() - m.checked;
  if (!getSettings().checkUpdates || (age >= 0 && age < DAY)) return;
  try {
    const u = await updateCheck();
    remember({ checked: Date.now() });
    if (u.newer && u.latest !== m.skip) tell(u);
  } catch {
    /* offline, or GitHub is busy: the next look is in an hour */
  }
}

let wired = false;
export function wireUpdateCheck() {
  if (wired) return;
  wired = true;
  window.setTimeout(() => void dailyCheck(), 5000); // after the start has settled
  window.setInterval(() => void dailyCheck(), 3600_000);
}
