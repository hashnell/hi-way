//! Is there a newer Hi-Way? Asks GitHub for the latest published release. Nothing is downloaded or
//! installed: the UI says so and offers the release's page. The request carries nothing about the
//! user or the PC beyond what any web request does.

use serde::Serialize;
use tauri::AppHandle;

use crate::vault::blocking;

const HOST: &str = "api.github.com";
const PATH: &str = "/repos/hashnell/hi-way/releases/latest";
/// The answer is a few kilobytes.
#[cfg(windows)]
const MAX_ANSWER: usize = 1024 * 1024;

type Version = (u64, u64, u64);

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current: String,
    latest: String,
    newer: bool,
}

/// `v1.2.3` / `1.2.3`. Only digits get through: the version ends up in a web address.
fn parse_version(tag: &str) -> Option<Version> {
    let mut parts = tag.strip_prefix('v').unwrap_or(tag).split('.').map(|p| {
        let digits = !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| p.parse::<u64>().ok()).flatten()
    });
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

fn compare(current: Version, status: u32, body: &[u8]) -> Result<UpdateInfo, String> {
    match status {
        200 => {}
        404 => return Err("No release has been published yet".into()),
        403 | 429 => return Err("GitHub is not taking more requests from here right now. Try again later".into()),
        s => return Err(format!("GitHub answered with an error ({s})")),
    }
    let release: serde_json::Value = serde_json::from_slice(body).map_err(|_| "GitHub's answer could not be read")?;
    let tag = release["tag_name"].as_str().unwrap_or_default();
    let latest = parse_version(tag).ok_or("GitHub's answer could not be read")?;
    let text = |v: Version| format!("{}.{}.{}", v.0, v.1, v.2);
    Ok(UpdateInfo { current: text(current), latest: text(latest), newer: latest > current })
}

#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateInfo, String> {
    let v = &app.package_info().version;
    let current = (v.major, v.minor, v.patch);
    let (status, body) = blocking(|| https_get(HOST, PATH)).await?;
    compare(current, status, &body)
}

#[cfg(not(windows))]
fn https_get(_host: &str, _path: &str) -> Result<(u32, Vec<u8>), String> {
    Err("Looking for updates works on Windows only".into())
}

/// A GET request through Windows itself (WinHTTP), which knows the proxy and the certificates.
#[cfg(windows)]
fn https_get(host: &str, path: &str) -> Result<(u32, Vec<u8>), String> {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Networking::WinHttp::*;

    struct Handle(*mut c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: a handle WinHTTP gave us, closed once
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
    fn fail() -> String {
        format!("GitHub could not be reached (Windows error {})", std::io::Error::last_os_error().raw_os_error().unwrap_or(0))
    }
    let open = |h: *mut c_void| if h.is_null() { Err(fail()) } else { Ok(Handle(h)) };
    let done = |ok: i32| if ok == 0 { Err(fail()) } else { Ok(()) };
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();

    let (agent, host, verb, path) = (wide("Hi-Way"), wide(host), wide("GET"), wide(path));
    let headers = wide("Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n");
    // SAFETY: every string is zero-terminated and outlives its call, the handles are checked and
    // closed in reverse order by `Handle`, and the buffers are passed with their real size.
    unsafe {
        let session = open(WinHttpOpen(agent.as_ptr(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, null(), null(), 0))?;
        done(WinHttpSetTimeouts(session.0, 10_000, 10_000, 10_000, 15_000))?;
        let conn = open(WinHttpConnect(session.0, host.as_ptr(), 443, 0))?;
        let req =
            open(WinHttpOpenRequest(conn.0, verb.as_ptr(), path.as_ptr(), null(), null(), null(), WINHTTP_FLAG_SECURE))?;
        done(WinHttpSendRequest(req.0, headers.as_ptr(), u32::MAX, null(), 0, 0, 0))?;
        done(WinHttpReceiveResponse(req.0, null_mut()))?;

        let (mut status, mut size) = (0u32, size_of::<u32>() as u32);
        let what = WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER;
        done(WinHttpQueryHeaders(req.0, what, null(), (&raw mut status).cast(), &mut size, null_mut()))?;

        let mut body = Vec::new();
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            let mut got = 0u32;
            done(WinHttpReadData(req.0, buf.as_mut_ptr().cast(), buf.len() as u32, &mut got))?;
            if got == 0 {
                return Ok((status, body));
            }
            body.extend_from_slice(&buf[..got as usize]);
            if body.len() > MAX_ANSWER {
                return Err("GitHub's answer could not be read".into());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v0.10.2"), Some((0, 10, 2)));
        assert_eq!(parse_version("1.2.3"), Some((1, 2, 3)));
        for bad in ["", "v", "1.2", "1.2.3.4", "1.2.x", "v1.2.3-beta", "1..3", "+1.2.3", "1.2.3/../x", "99999999999999999999.0.0"] {
            assert_eq!(parse_version(bad), None, "{bad}");
        }
    }

    #[test]
    fn newer_means_newer() {
        let answer = |tag: &str| format!(r#"{{"tag_name":"{tag}","html_url":"https://evil.example"}}"#).into_bytes();
        let newer = |tag: &str| compare((0, 2, 0), 200, &answer(tag)).unwrap().newer;
        assert!(newer("v0.2.1") && newer("v0.10.0") && newer("v1.0.0"));
        assert!(!newer("v0.2.0") && !newer("v0.1.9"), "the same or an older version is offered");
        assert_eq!(compare((0, 2, 0), 200, &answer("v0.3.0")).unwrap().latest, "0.3.0");
        assert!(compare((0, 2, 0), 200, &answer("nightly")).is_err());
        assert!(compare((0, 2, 0), 200, b"<html>").is_err());
        for s in [403, 404, 429, 500] {
            assert!(compare((0, 2, 0), s, b"").is_err());
        }
    }

    /// `cargo test --lib github_answers -- --ignored`
    #[cfg(windows)]
    #[test]
    #[ignore = "asks GitHub"]
    fn github_answers() {
        let (status, body) = https_get(HOST, PATH).unwrap();
        let r = compare((0, 0, 1), status, &body).unwrap();
        assert!(r.newer, "{r:?}");
        println!("{r:?}");
        assert!(https_get("no-such-host.invalid", "/").is_err());
    }
}
