use crate::db::Database;
use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WordHit {
    pub word: String,
    pub category: String,
    pub level: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextScanReport {
    pub clean: bool,
    pub hit_count: usize,
    pub hits: Vec<WordHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InfluencerCheckReport {
    pub checked: usize,
    pub banned: Vec<InfluencerHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InfluencerHit {
    pub input: String,
    pub matched_rule: String,
    pub level: String,
    pub reason: String,
}

pub fn scan_text(db: &Database, text: &str) -> Result<TextScanReport> {
    let words = db.list_blacklist_words(true)?;
    let lower = text.to_lowercase();
    let mut hits = Vec::new();
    for w in words {
        if w.word.is_empty() {
            continue;
        }
        if lower.contains(&w.word.to_lowercase()) {
            hits.push(WordHit {
                word: w.word,
                category: w.category,
                level: w.level,
                note: w.note,
            });
        }
    }
    Ok(TextScanReport {
        clean: hits.is_empty(),
        hit_count: hits.len(),
        hits,
    })
}

/// Substring matching (exact parity with extension-2.9.19 background.js:checkInfluencerBanned)
pub fn check_influencers(db: &Database, names: &[String]) -> Result<InfluencerCheckReport> {
    let rules = db.list_blacklist_influencers(true)?;
    let mut banned = Vec::new();
    for raw in names {
        let name = raw.trim();
        if name.is_empty() {
            continue;
        }
        for r in &rules {
            let pat_name = r.name.trim();
            let pat_acc = r.account.trim();
            let matched = (!pat_name.is_empty() && pat_name.chars().count() >= 2 && name.contains(pat_name))
                || (!pat_acc.is_empty() && name == pat_acc);
            if matched {
                banned.push(InfluencerHit {
                    input: name.to_string(),
                    matched_rule: if !pat_name.is_empty() { pat_name.to_string() } else { pat_acc.to_string() },
                    level: r.level.clone(),
                    reason: r.reason.clone(),
                });
                break;
            }
        }
    }
    Ok(InfluencerCheckReport {
        checked: names.len(),
        banned,
    })
}

pub fn is_product_banned(db: &Database, product_id: &str) -> Result<bool> {
    let items = db.list_blacklist_products(true)?;
    Ok(items.iter().any(|b| b.product_id == product_id))
}
