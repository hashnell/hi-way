import { getTauriVersion, getVersion } from "@tauri-apps/api/app";
import { useEffect, useState } from "react";
import { Logo } from "../components/Icon";
import { copyText } from "../lib/util";
import { openModal, toast } from "../state/ui";
import { checkForUpdates } from "../state/updates";
import { Modal } from "./Modal";

interface AboutInfo {
  version: string;
  tauri: string;
  webview: string;
  os: string;
}

type UAData = {
  getHighEntropyValues(hints: string[]): Promise<{
    platform?: string;
    platformVersion?: string;
    fullVersionList?: { brand: string; version: string }[];
  }>;
};

/**
 * OS name and WebView2 version. The user-agent string can't tell these apart reliably:
 * it says "Windows NT 10.0" on both Windows 10 and 11, and freezes the browser version
 * to "158.0.0.0", so ask the client-hints API for the real values.
 */
async function platformInfo(): Promise<{ os: string; webview: string }> {
  let os = navigator.platform || "—";
  let webview = navigator.userAgent.match(/Edg\/([\d.]+)/)?.[1] ?? "—";
  try {
    const uad = (navigator as Navigator & { userAgentData?: UAData }).userAgentData;
    const v = await uad?.getHighEntropyValues(["platformVersion", "fullVersionList"]);
    if (v?.platform === "Windows" && v.platformVersion) {
      const major = parseInt(v.platformVersion, 10);
      os = major >= 13 ? "Windows 11" : major >= 1 ? "Windows 10" : "Windows";
    } else if (v?.platform) {
      os = v.platform;
    }
    const wv = v?.fullVersionList?.find((b) => b.brand.includes("WebView2")) ?? v?.fullVersionList?.find((b) => b.brand === "Microsoft Edge");
    if (wv) webview = wv.version;
  } catch {
    /* not available */
  }
  return { os, webview };
}

async function loadInfo(): Promise<AboutInfo> {
  const [version, tauri, { os, webview }] = await Promise.all([
    getVersion().catch(() => "dev"), // the running binary's version (tauri.conf.json)
    getTauriVersion().catch(() => "—"),
    platformInfo(),
  ]);
  return { version, tauri, webview, os };
}

function AboutBody({ close }: { close: () => void }) {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  useEffect(() => {
    void loadInfo().then(setInfo);
  }, []);

  // one line for bug reports (the issue template asks for the Hi-Way and Windows versions)
  const copyInfo = async () => {
    if (!info) return;
    const line = `Hi-Way ${info.version} · ${info.os} · WebView2 ${info.webview} · Tauri ${info.tauri}`;
    if (await copyText(line)) toast.success("Version info copied");
    else toast.error("Clipboard is not available");
  };

  return (
    <Modal
      title="About Hi-Way"
      onClose={close}
      width={440}
      footer={
        <>
          <button className="btn btn--ghost" onClick={() => void copyInfo()} disabled={!info}>
            Copy version info
          </button>
          <button className="btn btn--ghost" onClick={() => void checkForUpdates()}>
            Check for updates
          </button>
          <button className="btn btn--primary" onClick={close} data-autofocus>
            Close
          </button>
        </>
      }
    >
      <div className="about">
        <Logo size={56} />
        <div className="about__name">
          Hi<span className="brand__dash">-</span>Way
        </div>
        <div className="about__version">Version {info?.version ?? "…"}</div>
        <p className="about__tagline muted">
          Tabbed SSH &amp; SFTP client with split panes, port forwarding and SSH key management.
        </p>
      </div>
      <dl className="kv about__kv">
        <dt>System</dt>
        <dd>{info?.os ?? "…"}</dd>
        <dt>WebView2</dt>
        <dd>{info?.webview ?? "…"}</dd>
        <dt>Tauri</dt>
        <dd>{info?.tauri ?? "…"}</dd>
        <dt>License</dt>
        <dd>MIT or Apache-2.0</dd>
      </dl>
      <p className="about__legal muted">
        © 2026 Doro Labs. Built with Tauri, React, xterm.js and russh.
        <br />
        Security issue? Please report it privately on GitHub (Security tab).
      </p>
    </Modal>
  );
}

export function showAbout() {
  openModal((close) => <AboutBody close={close} />);
}
