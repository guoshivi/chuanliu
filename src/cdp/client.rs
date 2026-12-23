//! Minimal zero-Playwright Chrome/Edge Launcher + WebSocket CDP Client.
//! Aligned with `DoubaoEXE/app/core/{chrome,cdp}.pyc` & `vendor/dyupload_bin/{chrome,cdp}.pyc`.

use anyhow::{bail, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CdpTarget {
    pub id: String,
    pub title: String,
    pub url: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "webSocketDebuggerUrl")]
    pub ws_url: Option<String>,
}

pub fn find_chrome(explicit: Option<&str>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = explicit.filter(|s| !s.trim().is_empty()) {
        candidates.push(PathBuf::from(p));
    }
    if let Ok(env_p) = std::env::var("CHUANLIU_BROWSER")
        .or_else(|_| std::env::var("DOUBAO_CHROME"))
        .or_else(|_| std::env::var("DYUP_CHROME"))
    {
        if !env_p.trim().is_empty() {
            candidates.push(PathBuf::from(env_p));
        }
    }
    #[cfg(windows)]
    {
        // Prioritize Ego / Ego Lite browser first
        for p in [
            r"C:\Program Files\Citro Labs\ego lite\Application\ego.exe",
            r"C:\Program Files (x86)\Citro Labs\ego lite\Application\ego.exe",
        ] {
            candidates.push(PathBuf::from(p));
        }
        if let Some(local) = dirs::data_local_dir() {
            candidates.push(local.join(r"Citro Labs\ego lite\Application\ego.exe"));
        }
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(r".local\share\ego\active_version_dir\ego.exe"));
            candidates.push(home.join(r".local\share\ego\active_version_dir\ego-browser.exe"));
        }
        // Fallback: Chrome / Edge
        for p in [
            r"C:\Program Files\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
            r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
            r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        ] {
            candidates.push(PathBuf::from(p));
        }
        if let Some(local) = dirs::data_local_dir() {
            candidates.push(local.join(r"Google\Chrome\Application\chrome.exe"));
        }
    }
    #[cfg(not(windows))]
    {
        for p in [
            "/Applications/Ego.app/Contents/MacOS/Ego",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/usr/bin/google-chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ] {
            candidates.push(PathBuf::from(p));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub fn browser_display_name(p: &Path) -> &'static str {
    let lower = p.to_string_lossy().to_lowercase();
    if lower.contains("ego") {
        "Ego 浏览器"
    } else if lower.contains("chrome") {
        "Google Chrome"
    } else if lower.contains("msedge") || lower.contains("edge") {
        "Microsoft Edge"
    } else {
        "Chromium"
    }
}

pub fn launch_chrome(
    chrome_bin: &Path,
    port: u16,
    user_data_dir: &Path,
    headless: bool,
    start_url: &str,
) -> Result<Child> {
    std::fs::create_dir_all(user_data_dir)?;
    let mut args = vec![
        format!("--remote-debugging-port={}", port),
        format!("--user-data-dir={}", user_data_dir.display()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        "--disable-blink-features=AutomationControlled".to_string(),
    ];
    if headless {
        args.push("--headless=new".to_string());
    }
    args.push(start_url.to_string());

    let child = Command::new(chrome_bin)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .with_context(|| format!("Failed to launch browser: {}", chrome_bin.display()))?;
    Ok(child)
}

pub async fn cdp_version(port: u16) -> Result<Value> {
    let url = format!("http://127.0.0.1:{}/json/version", port);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build()?;
    let val: Value = client.get(&url).send().await?.json().await?;
    Ok(val)
}

pub async fn list_pages(port: u16) -> Result<Vec<CdpTarget>> {
    let url = format!("http://127.0.0.1:{}/json/list", port);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build()?;
    let list: Vec<CdpTarget> = client.get(&url).send().await?.json().await?;
    Ok(list.into_iter().filter(|t| t.kind == "page").collect())
}

pub async fn new_tab(port: u16, target_url: &str) -> Result<CdpTarget> {
    let url = format!("http://127.0.0.1:{}/json/new?{}", port, target_url);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build()?;
    let resp = client.put(&url).send().await;
    let r = match resp {
        Ok(res) if res.status().is_success() => res,
        _ => client.get(&url).send().await?,
    };
    let t: CdpTarget = r.json().await?;
    Ok(t)
}

pub struct CdpSession {
    ws_url: String,
    next_id: u64,
}

impl CdpSession {
    pub fn new(ws_url: String) -> Self {
        Self { ws_url, next_id: 1 }
    }

    pub async fn send(&mut self, method: &str, params: Value) -> Result<Value> {
        let (mut ws, _) = connect_async(&self.ws_url)
            .await
            .with_context(|| format!("CDP WebSocket connect failed: {}", self.ws_url))?;
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({ "id": id, "method": method, "params": params });
        ws.send(Message::Text(payload.to_string().into())).await?;

        while let Some(msg) = ws.next().await {
            let msg = msg?;
            if let Message::Text(txt) = msg {
                let v: Value = serde_json::from_str(&txt)?;
                if v.get("id").and_then(|x| x.as_u64()) == Some(id) {
                    if let Some(err) = v.get("error") {
                        bail!("CDP error on {}: {}", method, err);
                    }
                    return Ok(v.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
        bail!("CDP connection closed before reply for {}", method)
    }

    pub async fn evaluate(&mut self, expression: &str) -> Result<Value> {
        let res = self
            .send(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": true,
                    "awaitPromise": true
                }),
            )
            .await?;
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub async fn navigate(&mut self, url: &str) -> Result<Value> {
        self.send("Page.navigate", json!({ "url": url })).await
    }

    pub async fn get_cookies(&mut self, urls: &[&str]) -> Result<Vec<Value>> {
        let res = self.send("Network.getCookies", json!({ "urls": urls })).await?;
        Ok(res
            .get("cookies")
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn insert_text(&mut self, text: &str) -> Result<()> {
        self.send("Input.insertText", json!({ "text": text })).await?;
        Ok(())
    }

    pub async fn set_file_input(&mut self, selector: &str, file_path: &Path) -> Result<()> {
        let doc = self.send("DOM.getDocument", json!({ "depth": -1 })).await?;
        let root_id = doc
            .get("root")
            .and_then(|r| r.get("nodeId"))
            .and_then(|n| n.as_i64())
            .ok_or_else(|| anyhow::anyhow!("DOM root nodeId missing"))?;
        let node = self
            .send(
                "DOM.querySelector",
                json!({ "nodeId": root_id, "selector": selector }),
            )
            .await?;
        let node_id = node
            .get("nodeId")
            .and_then(|n| n.as_i64())
            .filter(|&id| id > 0)
            .ok_or_else(|| anyhow::anyhow!("File input selector '{}' not found", selector))?;
        self.send(
            "DOM.setFileInputFiles",
            json!({
                "nodeId": node_id,
                "files": [file_path.to_string_lossy().to_string()]
            }),
        )
        .await?;
        Ok(())
    }
}
