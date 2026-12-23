//! Quota-aware Round-Robin Multi-Account Publish Planner.
//! Aligned with `DoubaoEXE/app/core/{quota,round_robin,publish_scheduler}.pyc`.

use crate::db::Database;
use anyhow::Result;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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
        .filter(|r| r.status == "success" || r.status == "staged")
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
