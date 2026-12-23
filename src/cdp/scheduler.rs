//! Quota-aware Round-Robin & Scheduled Background Publish Daemon + Global Publish Bus.
//! Aligned with `DoubaoEXE/app/core/{quota,round_robin,publish_scheduler,publish_bus}.pyc`.

use crate::cdp::douyin::{upload_video, UploadOptions};
use crate::db::{now_iso, Database};
use anyhow::Result;
use chrono::{Local, Utc};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountQuota {
    pub advertiser_id: String,
    pub account_name: String,
    pub daily_limit: i64,
    pub today_published: i64,
    pub remaining: i64,
    pub paused: bool,
    pub risk_blocked: bool,
    pub eligible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoundRobinSlot {
    pub order: usize,
    pub advertiser_id: String,
    pub account_name: String,
    pub video_path: String,
    pub product_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishPlan {
    pub total_daily_remaining: i64,
    pub eligible_accounts: usize,
    pub pending_videos: usize,
    pub assignments: Vec<RoundRobinSlot>,
    pub quotas: Vec<AccountQuota>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonConfig {
    pub enabled: bool,
    pub mode: String, // "round_robin" | "scheduled"
    pub video_dir: String,
    pub poll_interval_sec: u64,
    pub schedule_times: Vec<String>, // e.g. ["09:30", "14:00", "19:30"]
    pub cdp_port: u16,
    pub auto_publish: bool,
    pub dry_run: bool,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: "round_robin".into(),
            video_dir: String::new(),
            poll_interval_sec: 30,
            schedule_times: vec!["09:30".into(), "14:00".into(), "19:30".into()],
            cdp_port: 9222,
            auto_publish: false,
            dry_run: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub config: DaemonConfig,
    pub busy: bool,
    pub last_tick_at: Option<String>,
    pub last_triggered_minute: Option<String>,
    pub runs_count: u64,
    pub recent_logs: Vec<String>,
}

#[derive(Clone)]
pub struct PublishDaemon {
    state: Arc<Mutex<DaemonStatus>>,
    db: Database,
}

impl PublishDaemon {
    pub fn new(db: Database, default_video_dir: String, cdp_port: u16) -> Self {
        let mut cfg = DaemonConfig::default();
        cfg.video_dir = default_video_dir;
        cfg.cdp_port = cdp_port;
        Self {
            state: Arc::new(Mutex::new(DaemonStatus {
                config: cfg,
                busy: false,
                last_tick_at: None,
                last_triggered_minute: None,
                runs_count: 0,
                recent_logs: vec![],
            })),
            db,
        }
    }

    pub fn status(&self) -> DaemonStatus {
        self.state.lock().unwrap().clone()
    }

    pub fn update_config(&self, next: DaemonConfig) -> DaemonStatus {
        let mut st = self.state.lock().unwrap();
        st.config = next;
        let msg = format!(
            "[{}] Daemon updated: enabled={} mode={} dry_run={}",
            now_iso(),
            st.config.enabled,
            st.config.mode,
            st.config.dry_run
        );
        push_log(&mut st.recent_logs, msg);
        st.clone()
    }

    pub fn spawn_background(&self) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                let (enabled, interval) = {
                    let st = this.state.lock().unwrap();
                    (st.config.enabled, st.config.poll_interval_sec.max(10))
                };
                if enabled {
                    let _ = this.tick(false).await;
                }
                tokio::time::sleep(Duration::from_secs(interval)).await;
            }
        });
    }

    pub async fn tick(&self, force: bool) -> Result<serde_json::Value> {
        let cfg = {
            let mut st = self.state.lock().unwrap();
            if st.busy {
                return Ok(serde_json::json!({ "skipped": true, "reason": "publish_bus_busy" }));
            }
            let now_hm = Local::now().format("%H:%M").to_string();
            st.last_tick_at = Some(now_iso());
            if !force && st.config.mode == "scheduled" {
                if !st.config.schedule_times.contains(&now_hm)
                    || st.last_triggered_minute.as_deref() == Some(&now_hm)
                {
                    return Ok(serde_json::json!({ "skipped": true, "reason": "outside_schedule_minute", "now": now_hm }));
                }
                st.last_triggered_minute = Some(now_hm);
            }
            st.busy = true;
            st.config.clone()
        };

        let result = self.execute_once(&cfg).await;

        let mut st = self.state.lock().unwrap();
        st.busy = false;
        st.runs_count += 1;
        match &result {
            Ok(v) => push_log(&mut st.recent_logs, format!("[{}] Tick OK: {}", now_iso(), v)),
            Err(e) => push_log(&mut st.recent_logs, format!("[{}] Tick ERR: {}", now_iso(), e)),
        }
        result
    }

    async fn execute_once(&self, cfg: &DaemonConfig) -> Result<serde_json::Value> {
        let dir = PathBuf::from(&cfg.video_dir);
        let plan = build_round_robin_plan(&self.db, &dir)?;
        let Some(slot) = plan.assignments.first() else {
            return Ok(serde_json::json!({ "dispatched": 0, "pending_videos": plan.pending_videos, "eligible_accounts": plan.eligible_accounts }));
        };
        let pool_item = if !slot.product_id.is_empty() {
            self.db.get_pool_by_product_id(&slot.product_id).ok().flatten()
        } else {
            None
        };
        let title = pool_item
            .as_ref()
            .map(|p| p.name.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("好物推荐 {}", slot.product_id));
        let tags = pool_item
            .as_ref()
            .map(|p| p.topics.clone())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| vec!["好物推荐".into(), "性价比好物".into()]);

        let res = upload_video(
            &self.db,
            &UploadOptions {
                account_name: slot.account_name.clone(),
                video_path: PathBuf::from(&slot.video_path),
                title,
                tags,
                product_id: if slot.product_id.is_empty() { None } else { Some(slot.product_id.clone()) },
                product_link: None,
                product_short_name: None,
                cover_path: None,
                cdp_port: cfg.cdp_port,
                auto_publish: cfg.auto_publish,
                ready_timeout_sec: 120,
                dry_run: cfg.dry_run,
            },
        )
        .await?;

        Ok(serde_json::json!({
            "dispatched": 1,
            "account": slot.account_name,
            "video": slot.video_path,
            "dry_run": res.dry_run,
            "published": res.published,
            "aweme_id": res.aweme_id
        }))
    }
}

fn push_log(logs: &mut Vec<String>, line: String) {
    logs.push(line);
    if logs.len() > 50 {
        let excess = logs.len() - 50;
        logs.drain(0..excess);
    }
}

pub fn compute_quotas(db: &Database) -> Result<Vec<AccountQuota>> {
    let now = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let accounts = db.list_accounts()?;
    Ok(accounts
        .into_iter()
        .map(|a| {
            let remaining = (a.daily_publish_limit - a.today_published).max(0);
            let risk_blocked = a
                .risk_block_until
                .as_ref()
                .map(|until| until.as_str() > now.as_str())
                .unwrap_or(false);
            let eligible = a.enabled && !a.paused && !risk_blocked && remaining > 0;
            AccountQuota {
                advertiser_id: a.advertiser_id,
                account_name: a.name,
                daily_limit: a.daily_publish_limit,
                today_published: a.today_published,
                remaining,
                paused: a.paused,
                risk_blocked,
                eligible,
            }
        })
        .collect())
}

pub fn build_round_robin_plan(db: &Database, video_dir: &Path) -> Result<PublishPlan> {
    let quotas = compute_quotas(db)?;
    let published: std::collections::HashSet<String> = db
        .list_publish_records(500)?
        .into_iter()
        .filter(|r| r.status == "success" || r.status == "staged" || r.status == "submitted")
        .map(|r| r.video_path)
        .collect();

    let mut videos: Vec<PathBuf> = Vec::new();
    if video_dir.is_dir() {
        collect_videos(video_dir, &mut videos);
    }
    videos.sort();
    let pending: Vec<PathBuf> = videos
        .into_iter()
        .filter(|p| !published.contains(&p.to_string_lossy().to_string()))
        .collect();

    let mut rem_map: Vec<(String, String, i64)> = quotas
        .iter()
        .filter(|q| q.eligible)
        .map(|q| (q.advertiser_id.clone(), q.account_name.clone(), q.remaining))
        .collect();

    let mut assignments = Vec::new();
    let mut cursor = 0usize;
    for vid in &pending {
        if rem_map.is_empty() || !rem_map.iter().any(|x| x.2 > 0) {
            break;
        }
        let mut tries = 0;
        while rem_map[cursor].2 <= 0 && tries < rem_map.len() {
            cursor = (cursor + 1) % rem_map.len();
            tries += 1;
        }
        if rem_map[cursor].2 > 0 {
            let pid = infer_product_id_from_path(vid);
            assignments.push(RoundRobinSlot {
                order: assignments.len() + 1,
                advertiser_id: rem_map[cursor].0.clone(),
                account_name: rem_map[cursor].1.clone(),
                video_path: vid.to_string_lossy().to_string(),
                product_id: pid,
            });
            rem_map[cursor].2 -= 1;
            cursor = (cursor + 1) % rem_map.len();
        }
    }

    let total_daily_remaining = quotas.iter().filter(|q| q.eligible).map(|q| q.remaining).sum();
    let eligible_accounts = quotas.iter().filter(|q| q.eligible).count();

    Ok(PublishPlan {
        total_daily_remaining,
        eligible_accounts,
        pending_videos: pending.len(),
        assignments,
        quotas,
    })
}

fn collect_videos(dir: &Path, out: &mut Vec<PathBuf>) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_dir() {
                collect_videos(&p, out);
            } else if p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| matches!(e.to_lowercase().as_str(), "mp4" | "mov" | "mkv"))
                .unwrap_or(false)
            {
                out.push(p);
            }
        }
    }
}

fn infer_product_id_from_path(p: &Path) -> String {
    let full = p.to_string_lossy();
    let re = regex::Regex::new(r"\b(\d{10,20})\b").unwrap();
    re.captures(&full)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_default()
}
