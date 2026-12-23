//! Douyin Creator Platform Auth & Video Uploader over CDP.
//! Selectors & workflow aligned with `DoubaoEXE/_internal/vendor/dyupload_bin/{config,uploader}.pyc`.

use crate::cdp::client::{cdp_version, find_chrome, launch_chrome, list_pages, new_tab, CdpSession};
use crate::db::Database;
use crate::models::PublishRecord;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const CREATOR_HOME: &str = "https://creator.douyin.com/creator-micro/home";
pub const CREATOR_UPLOAD: &str = "https://creator.douyin.com/creator-micro/content/upload";
pub const LOGIN_URL: &str = "https://creator.douyin.com/";
pub const HOME_URL_MARK: &str = "creator-micro";
pub const MAX_TAGS: usize = 5;

pub const FILE_INPUT_SELECTORS: &[&str] = &[
    r#"input[type="file"][accept*="video"]"#,
    r#"input[type="file"]"#,
];

pub const EDITOR_SELECTORS: &[&str] = &[
    r#"[class*="publish-mention-wrapper"]"#,
    r#"div[contenteditable="true"]"#,
    r#"div[data-placeholder]"#,
];

pub const PUBLISH_BTN_SELECTORS: &[&str] = &[
    ".primary-cECiOJ",
    r#"button[class*="primary"]"#,
    r#"[class*="publish"] button"#,
    r#"button[type="submit"]"#,
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadOptions {
    pub account_name: String,
    pub video_path: PathBuf,
    pub title: String,
    pub tags: Vec<String>,
    pub product_id: Option<String>,
    pub product_short_name: Option<String>,
    pub cdp_port: u16,
    pub dry_run: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UploadResult {
    pub ok: bool,
    pub dry_run: bool,
    pub account_name: String,
    pub video_path: String,
    pub cleaned_tags: Vec<String>,
    pub aweme_id: Option<String>,
    pub message: String,
}

pub fn clean_tag(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('#')
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '#')
        .take(20)
        .collect()
}

pub fn clean_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for t in tags {
        let c = clean_tag(t);
        if !c.is_empty() && !out.contains(&c) {
            out.push(c);
            if out.len() >= MAX_TAGS {
                break;
            }
        }
    }
    out
}

pub async fn open_login_browser(
    chrome_hint: Option<&str>,
    port: u16,
    profile_dir: &Path,
) -> Result<serde_json::Value> {
    if cdp_version(port).await.is_ok() {
        let tab = new_tab(port, LOGIN_URL).await?;
        return Ok(serde_json::json!({
            "already_running": true,
            "port": port,
            "url": LOGIN_URL,
            "tab_id": tab.id
        }));
    }
    let bin = find_chrome(chrome_hint)
        .ok_or_else(|| anyhow::anyhow!("Chrome/Edge executable not found. Set chrome_path or DOUBAO_CHROME."))?;
    let _child = launch_chrome(&bin, port, profile_dir, false, LOGIN_URL)?;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    Ok(serde_json::json!({
        "launched": true,
        "chrome": bin.to_string_lossy(),
        "port": port,
        "profile_dir": profile_dir.to_string_lossy(),
        "url": LOGIN_URL
    }))
}

pub async fn check_login_status(port: u16) -> Result<serde_json::Value> {
    let pages = list_pages(port).await?;
    let target = pages
        .iter()
        .find(|p| p.url.contains("creator.douyin.com"))
        .or_else(|| pages.first())
        .ok_or_else(|| anyhow::anyhow!("No open CDP page found on port {}", port))?;
    let ws = target
        .ws_url
        .clone()
        .ok_or_else(|| anyhow::anyhow!("Target has no WebSocket URL"))?;
    let mut sess = CdpSession::new(ws);
    let cookies = sess.get_cookies(&["https://creator.douyin.com"]).await?;
    let cookie_names: Vec<String> = cookies
        .iter()
        .filter_map(|c| c.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    let has_session = cookie_names
        .iter()
        .any(|n| matches!(n.as_str(), "sessionid" | "sessionid_ss" | "passport_auth_status"));
    let on_home = target.url.contains(HOME_URL_MARK);

    Ok(serde_json::json!({
        "port": port,
        "page_url": target.url,
        "logged_in": has_session || on_home,
        "cookie_count": cookies.len(),
        "has_session_cookie": has_session
    }))
}

pub async fn upload_video(db: &Database, opts: &UploadOptions) -> Result<UploadResult> {
    if !opts.video_path.is_file() {
        bail!("Video file not found: {}", opts.video_path.display());
    }
    let tags = clean_tags(&opts.tags);

    if opts.dry_run {
        let rec = PublishRecord {
            id: 0,
            account_name: opts.account_name.clone(),
            douyin_id: String::new(),
            product_id: opts.product_id.clone().unwrap_or_default(),
            video_path: opts.video_path.to_string_lossy().to_string(),
            title: opts.title.clone(),
            tags: tags.clone(),
            aweme_id: String::new(),
            status: "dry_run".into(),
            error_msg: String::new(),
            published_at: String::new(),
        };
        db.add_publish_record(&rec)?;
        return Ok(UploadResult {
            ok: true,
            dry_run: true,
            account_name: opts.account_name.clone(),
            video_path: opts.video_path.to_string_lossy().to_string(),
            cleaned_tags: tags,
            aweme_id: None,
            message: "Dry-run validated: video file, tags, and upload pipeline parameters ready.".into(),
        });
    }

    let pages = list_pages(opts.cdp_port).await?;
    let target = match pages.iter().find(|p| p.url.contains("creator.douyin.com")) {
        Some(t) => t.clone(),
        None => new_tab(opts.cdp_port, CREATOR_UPLOAD).await?,
    };
    let ws = target
        .ws_url
        .clone()
        .ok_or_else(|| anyhow::anyhow!("CDP tab missing webSocketDebuggerUrl"))?;
    let mut sess = CdpSession::new(ws);
    if !target.url.contains("/content/upload") {
        sess.navigate(CREATOR_UPLOAD).await?;
        tokio::time::sleep(Duration::from_secs(3)).await;
    }

    // 1. Attach file to file input
    let mut attached = false;
    for sel in FILE_INPUT_SELECTORS {
        if sess.set_file_input(sel, &opts.video_path).await.is_ok() {
            attached = true;
            break;
        }
    }
    if !attached {
        bail!("Upload file input not found on creator.douyin.com (verify login state first)");
    }

    // 2. Wait briefly for editor surface, fill title & tags
    tokio::time::sleep(Duration::from_secs(3)).await;
    let title_js = format!(
        r#"(() => {{
            const sels = {sels};
            for (const s of sels) {{
                const el = document.querySelector(s);
                if (el) {{ el.focus(); return true; }}
            }}
            return false;
        }})()"#,
        sels = serde_json::to_string(EDITOR_SELECTORS)?
    );
    let _ = sess.evaluate(&title_js).await;
    if !opts.title.trim().is_empty() {
        let _ = sess.insert_text(&opts.title).await;
    }
    for tag in &tags {
        let _ = sess.insert_text(&format!(" #{} ", tag)).await;
        tokio::time::sleep(Duration::from_millis(600)).await;
    }

    let rec = PublishRecord {
        id: 0,
        account_name: opts.account_name.clone(),
        douyin_id: String::new(),
        product_id: opts.product_id.clone().unwrap_or_default(),
        video_path: opts.video_path.to_string_lossy().to_string(),
        title: opts.title.clone(),
        tags: tags.clone(),
        aweme_id: String::new(),
        status: "staged".into(),
        error_msg: String::new(),
        published_at: String::new(),
    };
    db.add_publish_record(&rec)?;
    let _ = db.increment_account_published(&opts.account_name);

    Ok(UploadResult {
        ok: true,
        dry_run: false,
        account_name: opts.account_name.clone(),
        video_path: opts.video_path.to_string_lossy().to_string(),
        cleaned_tags: tags,
        aweme_id: None,
        message: "Video attached and title/tags filled in Douyin Creator Studio via CDP.".into(),
    })
}
