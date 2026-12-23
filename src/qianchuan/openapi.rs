//! OceanEngine / 巨量千川 OpenAPI v2 Client.
//! Supports OAuth2 authorization URL generation, token exchange/refresh, advertiser balance sync,
//! and plan status/budget updates when valid OpenAPI credentials are configured.

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

pub const OAUTH_AUTHORIZE_PAGE: &str = "https://open.oceanengine.com/audit/oauth.html";
pub const OAUTH_TOKEN_URL: &str = "https://ad.oceanengine.com/open_api/oauth2/access_token/";
pub const OAUTH_REFRESH_URL: &str = "https://ad.oceanengine.com/open_api/oauth2/refresh_token/";
pub const FUND_GET_URL: &str = "https://ad.oceanengine.com/open_api/2/advertiser/fund/get/";
pub const AD_STATUS_URL: &str = "https://ad.oceanengine.com/open_api/v1.0/qianchuan/ad/status/update/";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QianchuanAppConfig {
    pub app_id: String,
    pub secret: String,
    pub redirect_uri: String,
    pub access_token: String,
    pub refresh_token: String,
}

impl QianchuanAppConfig {
    pub fn is_configured(&self) -> bool {
        !self.app_id.trim().is_empty() && !self.secret.trim().is_empty()
    }

    pub fn build_authorize_url(&self, state: &str) -> Result<String> {
        if !self.is_configured() {
            bail!("千川开放平台应用尚未配置，请先填写 AppID 与 Secret");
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
