//! OceanEngine / 巨量千川 OpenAPI v2 Client + Upstream Shared OpenAPI Bridge.
//! Supports BOTH:
//! 1. Upstream OpenAPI account bridge (e.g. `https://www.doubao-ai.cc/api/v1`) — uses the platform's
//!    registered Qianchuan OpenAPI AppID/Secret/OAuth callback to authorize & sync advertiser accounts,
//!    balances, spend plans, and orders without needing your own OceanEngine developer app.
//! 2. Direct standalone OceanEngine OpenAPI v2 credentials (`app_id` + `secret` + `access_token`).

use crate::db::{round2, Database};
use crate::models::{OrderRecord, QianchuanAccount, QianchuanPlan};
use anyhow::{bail, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

pub const OAUTH_AUTHORIZE_PAGE: &str = "https://open.oceanengine.com/audit/oauth.html";
pub const OAUTH_TOKEN_URL: &str = "https://ad.oceanengine.com/open_api/oauth2/access_token/";
pub const FUND_GET_URL: &str = "https://ad.oceanengine.com/open_api/2/advertiser/fund/get/";
pub const AD_STATUS_URL: &str = "https://ad.oceanengine.com/open_api/v1.0/qianchuan/ad/status/update/";
pub const DEFAULT_UPSTREAM_BASE: &str = "https://www.doubao-ai.cc/api/v1";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QianchuanAppConfig {
    pub app_id: String,
    pub secret: String,
    pub redirect_uri: String,
    pub access_token: String,
    pub refresh_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpstreamSession {
    #[serde(default = "default_upstream_base")]
    pub base_url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub nickname: String,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub expires_at_ms: i64,
    #[serde(default)]
    pub app_id: String,
    #[serde(default)]
    pub app_name: String,
    #[serde(default)]
    pub redirect_uri: String,
}

fn default_upstream_base() -> String {
    DEFAULT_UPSTREAM_BASE.to_string()
}

impl Default for UpstreamSession {
    fn default() -> Self {
        Self {
            base_url: default_upstream_base(),
            username: String::new(),
            nickname: String::new(),
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at_ms: 0,
            app_id: String::new(),
            app_name: String::new(),
            redirect_uri: String::new(),
        }
    }
}

impl UpstreamSession {
    pub fn is_logged_in(&self) -> bool {
        !self.access_token.trim().is_empty()
    }

    fn base(&self) -> String {
        let b = self.base_url.trim().trim_end_matches('/');
        if b.is_empty() {
            DEFAULT_UPSTREAM_BASE.to_string()
        } else {
            b.to_string()
        }
    }

    pub async fn login(base_url: Option<&str>, username: &str, password: &str) -> Result<Self> {
        let base = base_url
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_UPSTREAM_BASE.to_string());
        let client = reqwest::Client::builder().timeout(Duration::from_secs(20)).build()?;
        let resp: Value = client
            .post(format!("{}/auth/login", base))
            .json(&json!({ "username": username.trim(), "password": password }))
            .send()
            .await?
            .json()
            .await?;
        if resp.get("code").and_then(|c| c.as_i64()) != Some(0) {
            bail!(
                "上游账号登录失败: {}",
                resp.get("msg").or_else(|| resp.get("detail")).and_then(|v| v.as_str()).unwrap_or("账号或密码错误")
            );
        }
        let data = resp.get("data").cloned().unwrap_or(Value::Null);
        let access_token = data.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let refresh_token = data.get("refresh_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let expires_in = data.get("expires_in").and_then(|v| v.as_i64()).unwrap_or(7200);
        let user = data.get("user").cloned().unwrap_or(Value::Null);
        let uname = user.get("username").and_then(|v| v.as_str()).unwrap_or(username).to_string();
        let nick = user.get("nickname").and_then(|v| v.as_str()).unwrap_or(&uname).to_string();

        let mut sess = Self {
            base_url: base,
            username: uname,
            nickname: nick,
            access_token,
            refresh_token,
            expires_at_ms: Utc::now().timestamp_millis() + expires_in * 1000,
            app_id: String::new(),
            app_name: String::new(),
            redirect_uri: String::new(),
        };
        // Immediately query upstream shared Qianchuan OpenAPI app info
        if let Ok(app) = sess.get_json("/qianchuan/app").await {
            sess.app_id = app.get("app_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            sess.app_name = app.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            sess.redirect_uri = app.get("redirect_uri").and_then(|v| v.as_str()).unwrap_or("").to_string();
        }
        Ok(sess)
    }

    pub async fn refresh_if_needed(&mut self) -> Result<bool> {
        if self.refresh_token.trim().is_empty() {
            return Ok(false);
        }
        let now = Utc::now().timestamp_millis();
        if self.expires_at_ms > now + 60_000 {
            return Ok(false);
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
        let resp: Value = client
            .post(format!("{}/auth/refresh", self.base()))
            .json(&json!({ "refresh_token": self.refresh_token }))
            .send()
            .await?
            .json()
            .await?;
        if resp.get("code").and_then(|c| c.as_i64()) != Some(0) {
            return Ok(false);
        }
        if let Some(d) = resp.get("data") {
            if let Some(at) = d.get("access_token").and_then(|v| v.as_str()) {
                self.access_token = at.to_string();
            }
            if let Some(rt) = d.get("refresh_token").and_then(|v| v.as_str()) {
                self.refresh_token = rt.to_string();
            }
            let ttl = d.get("expires_in").and_then(|v| v.as_i64()).unwrap_or(7200);
            self.expires_at_ms = Utc::now().timestamp_millis() + ttl * 1000;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn get_json(&mut self, path: &str) -> Result<Value> {
        let _ = self.refresh_if_needed().await;
        if !self.is_logged_in() {
            bail!("未登录千川开放平台通道账号");
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(20)).build()?;
        let res: Value = client
            .get(format!("{}{}", self.base(), path))
            .bearer_auth(&self.access_token)
            .send()
            .await?
            .json()
            .await?;
        if res.get("code").and_then(|c| c.as_i64()) != Some(0) {
            bail!(
                "上游接口 {} 返回错误: {}",
                path,
                res.get("msg").or_else(|| res.get("detail")).and_then(|v| v.as_str()).unwrap_or("unknown")
            );
        }
        Ok(res.get("data").cloned().unwrap_or(Value::Null))
    }

    pub async fn post_json(&mut self, path: &str, body: Value) -> Result<Value> {
        let _ = self.refresh_if_needed().await;
        if !self.is_logged_in() {
            bail!("未登录千川开放平台通道账号");
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).build()?;
        let res: Value = client
            .post(format!("{}{}", self.base(), path))
            .bearer_auth(&self.access_token)
            .json(&body)
            .send()
            .await?
            .json()
            .await?;
        if res.get("code").and_then(|c| c.as_i64()) != Some(0) {
            bail!(
                "上游接口 {} 返回错误: {}",
                path,
                res.get("msg").or_else(|| res.get("detail")).and_then(|v| v.as_str()).unwrap_or("unknown")
            );
        }
        Ok(res.get("data").cloned().unwrap_or(Value::Null))
    }

    pub async fn fetch_authorize_url(&mut self) -> Result<Value> {
        self.get_json("/qianchuan/authorize-url").await
    }

    pub async fn sync_accounts_into_db(&mut self, db: &Database, trigger_balance_sync: bool) -> Result<Value> {
        if trigger_balance_sync {
            let _ = self.post_json("/qianchuan/accounts/sync-balance", json!({})).await;
        }
        let data = self.get_json("/qianchuan/accounts?page=1&page_size=100").await?;
        let items = data
            .get("items")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut synced = 0usize;
        for it in &items {
            let aid = it.get("advertiser_id").and_then(|v| v.as_str()).unwrap_or("").trim();
            if aid.is_empty() {
                continue;
            }
            let name = it
                .get("advertiser_name")
                .or_else(|| it.get("account_name"))
                .and_then(|v| v.as_str())
                .unwrap_or(aid)
                .to_string();
            let acc = QianchuanAccount {
                id: 0,
                advertiser_id: aid.to_string(),
                name,
                company: it.get("company_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                douyin_id: it.get("aweme_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                auth_status: it.get("auth_status").and_then(|v| v.as_str()).unwrap_or("authorized").to_string(),
                balance: it.get("balance").and_then(|v| v.as_f64()).unwrap_or(0.0),
                balance_threshold: it.get("withdraw_threshold").and_then(|v| v.as_f64()).unwrap_or(500.0),
                enabled: it.get("status").and_then(|v| v.as_i64()).unwrap_or(1) != 0,
                daily_publish_limit: 10,
                today_published: 0,
                paused: false,
                risk_block_until: None,
                token_expires_at: it.get("access_token_expires_at").and_then(|v| v.as_str()).map(|s| s.to_string()),
                updated_at: String::new(),
            };
            if db.upsert_account(&acc).is_ok() {
                synced += 1;
            }
        }
        Ok(json!({ "synced_accounts": synced, "remote_total": items.len() }))
    }

    pub async fn sync_all_into_db(&mut self, db: &Database) -> Result<Value> {
        let acc_res = self.sync_accounts_into_db(db, true).await?;

        // Pull latest spend plans if available
        let mut synced_plans = 0usize;
        if let Ok(sp) = self.get_json("/qianchuan/spend?page=1&page_size=100").await {
            let today = sp
                .get("latest_date")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let date = if today.is_empty() {
                Utc::now().format("%Y-%m-%d").to_string()
            } else {
                today
            };
            let list = sp
                .get("items")
                .or_else(|| sp.get("groups"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            for p in &list {
                let ad_id = p.get("ad_id").map(|v| v.to_string().trim_matches('"').to_string()).unwrap_or_default();
                if ad_id.is_empty() {
                    continue;
                }
                let spend = p.get("stat_cost").or_else(|| p.get("spend")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let gmv = p.get("pay_order_amount").or_else(|| p.get("gmv")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let plan = QianchuanPlan {
                    id: 0,
                    ad_id,
                    advertiser_id: p.get("advertiser_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    account_name: p.get("advertiser_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    product_id: p.get("product_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    product_name: p.get("product_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    plan_name: p.get("name").or_else(|| p.get("ad_name")).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    status: p.get("status").and_then(|v| v.as_str()).unwrap_or("delivering").to_string(),
                    delivery_mode: "standard".into(),
                    budget: p.get("budget").and_then(|v| v.as_f64()).unwrap_or(300.0),
                    target_roi: p.get("roi_goal").or_else(|| p.get("target_roi")).and_then(|v| v.as_f64()).unwrap_or(0.0),
                    spend,
                    gmv,
                    orders: p.get("pay_order_count").or_else(|| p.get("orders")).and_then(|v| v.as_i64()).unwrap_or(0),
                    commission: p.get("commission").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    actual_roi: if spend > 0.0 { round2(gmv / spend) } else { 0.0 },
                    zero_spend_hours: 0.0,
                    material_ids: vec![],
                    date: date.clone(),
                    updated_at: String::new(),
                };
                if db.upsert_plan(&plan).is_ok() {
                    synced_plans += 1;
                }
            }
        }

        // Pull live orders if available
        let mut synced_orders = 0usize;
        if let Ok(ord) = self.get_json("/orders/live?page=1&page_size=100").await {
            let list = ord
                .get("list")
                .or_else(|| ord.get("items"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            for o in &list {
                let order_no = o.get("order_id").or_else(|| o.get("order_no")).and_then(|v| v.as_str()).unwrap_or("").to_string();
                if order_no.is_empty() {
                    continue;
                }
                let pay = o.get("pay_amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let comm = o.get("commission").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let tech = o.get("tech_fee").and_then(|v| v.as_f64()).unwrap_or_else(|| round2(comm * 0.10));
                let rec = OrderRecord {
                    id: 0,
                    order_no,
                    advertiser_id: o.get("advertiser_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    account_name: o.get("account_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    author_name: o.get("author_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    product_id: o.get("product_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    product_name: o.get("product_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    source_type: o.get("source_type").and_then(|v| v.as_str()).unwrap_or("video").to_string(),
                    status: o.get("status").and_then(|v| v.as_str()).unwrap_or("paid").to_string(),
                    pay_amount: pay,
                    commission_rate: o.get("commission_rate").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    commission: comm,
                    tech_fee: tech,
                    net_commission: round2(comm - tech),
                    paid_at: o.get("paid_at").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                };
                if db.upsert_order(&rec).is_ok() {
                    synced_orders += 1;
                }
            }
        }

        Ok(json!({
            "accounts": acc_res,
            "synced_plans": synced_plans,
            "synced_orders": synced_orders
        }))
    }
}

impl QianchuanAppConfig {
    pub fn is_configured(&self) -> bool {
        !self.app_id.trim().is_empty() && !self.secret.trim().is_empty()
    }

    pub fn build_authorize_url(&self, state: &str) -> Result<String> {
        if !self.is_configured() {
            bail!("千川开放平台应用尚未配置，请先登录千川开放平台通道账号或填写自定义 AppID/Secret");
        }
        let redirect = if self.redirect_uri.trim().is_empty() {
            "http://127.0.0.1:8765/api/v1/qianchuan/oauth/callback"
        } else {
            self.redirect_uri.trim()
        };
        let mut u = url::Url::parse(OAUTH_AUTHORIZE_PAGE)?;
        u.query_pairs_mut()
            .append_pair("app_id", self.app_id.trim())
            .append_pair("state", state)
            .append_pair("material_auth", "1")
            .append_pair("redirect_uri", redirect);
        Ok(u.to_string())
    }

    pub async fn exchange_auth_code(&self, auth_code: &str) -> Result<Value> {
        if !self.is_configured() {
            bail!("AppID / Secret not configured");
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
        let res: Value = client
            .post(OAUTH_TOKEN_URL)
            .json(&json!({
                "app_id": self.app_id.trim(),
                "secret": self.secret.trim(),
                "grant_type": "auth_code",
                "auth_code": auth_code.trim()
            }))
            .send()
            .await?
            .json()
            .await?;
        Ok(res)
    }

    pub async fn sync_advertiser_balance(&self, advertiser_id: &str) -> Result<f64> {
        if self.access_token.trim().is_empty() {
            bail!("缺少千川 access_token，请先完成 OAuth 授权");
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
        let res: Value = client
            .get(FUND_GET_URL)
            .header("Access-Token", self.access_token.trim())
            .query(&[("advertiser_id", advertiser_id)])
            .send()
            .await?
            .json()
            .await?;
        if res.get("code").and_then(|c| c.as_i64()) != Some(0) {
            bail!(
                "OceanEngine fund/get error: {}",
                res.get("message").and_then(|m| m.as_str()).unwrap_or("unknown")
            );
        }
        let bal = res
            .get("data")
            .and_then(|d| d.get("valid_balance").or_else(|| d.get("balance")))
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        Ok((bal * 100.0).round() / 100.0)
    }

    pub async fn update_ad_status(&self, advertiser_id: &str, ad_ids: &[i64], opt_status: &str) -> Result<Value> {
        if self.access_token.trim().is_empty() {
            bail!("缺少千川 access_token");
        }
        let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build()?;
        let res: Value = client
            .post(AD_STATUS_URL)
            .header("Access-Token", self.access_token.trim())
            .json(&json!({
                "advertiser_id": advertiser_id.parse::<i64>().unwrap_or(0),
                "ad_ids": ad_ids,
                "opt_status": opt_status
            }))
            .send()
            .await?
            .json()
            .await?;
        Ok(res)
    }
}
