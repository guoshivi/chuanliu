use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductPoolItem {
    pub id: i64,
    pub product_id: String,
    pub promotion_id: Option<String>,
    pub name: String,
    pub main_image_url: String,
    pub white_image: String,
    pub detail_url: String,
    pub price: f64,
    pub regular_price: f64,
    pub month_sale: i64,
    pub commission_rate: f64,
    pub cos_fee: f64,
    pub ad_cos_ratio: f64,
    pub good_ratio: f64,
    pub cooper_author_num: i64,
    pub category1: String,
    pub category2: String,
    pub category3: String,
    pub shop_name: String,
    pub shop_id: String,
    pub shop_score: f64,
    pub channel_tags: Vec<String>,
    pub topics: Vec<String>,
    pub source: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductGroup {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub product_count: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MyProduct {
    pub id: i64,
    pub ext_product_id: String,
    pub product_name: String,
    pub main_image_url: String,
    pub detail_url: String,
    pub price: f64,
    pub commission_rate: f64,
    pub group_id: Option<i64>,
    pub group_name: Option<String>,
    pub target_roi: Option<f64>,
    pub push_status: String,
    pub assigned_account: String,
    pub compose_count: i64,
    pub material_count: i64,
    pub source: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductVideo {
    pub id: i64,
    pub product_id: String,
    pub vid: String,
    pub title: String,
    pub cover: String,
    pub author: String,
    pub publish_time: i64,
    pub video_url: String,
    pub hd_url: String,
    pub share_url: String,
    pub duration_sec: f64,
    pub size_bytes: u64,
    pub width: u32,
    pub height: u32,
    pub compliance_status: String,
    pub compliance_reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaterialItem {
    pub id: i64,
    pub product_id: String,
    pub vid: String,
    pub url: String,
    pub title: String,
    pub cover: String,
    pub duration_sec: f64,
    pub size_bytes: u64,
    pub width: u32,
    pub height: u32,
    pub status: String,
    pub reject_reason: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlacklistProduct {
    pub id: i64,
    pub product_id: String,
    pub product_name: String,
    pub level: String,
    pub reason: String,
    pub source: String,
    pub enabled: bool,
    pub hidden: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlacklistWord {
    pub id: i64,
    pub word: String,
    pub category: String,
    pub level: String,
    pub note: String,
    pub source: String,
    pub enabled: bool,
    pub hidden: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlacklistInfluencer {
    pub id: i64,
    pub name: String,
    pub account: String,
    pub level: String,
    pub reason: String,
    pub source: String,
    pub enabled: bool,
    pub hidden: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QianchuanAccount {
    pub id: i64,
    pub advertiser_id: String,
    pub name: String,
    pub company: String,
    pub douyin_id: String,
    pub auth_status: String,
    pub balance: f64,
    pub balance_threshold: f64,
    pub enabled: bool,
    pub daily_publish_limit: i64,
    pub today_published: i64,
    pub paused: bool,
    pub risk_block_until: Option<String>,
    pub token_expires_at: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QianchuanPlan {
    pub id: i64,
    pub ad_id: String,
    pub advertiser_id: String,
    pub account_name: String,
    pub product_id: String,
    pub product_name: String,
    pub plan_name: String,
    pub status: String,
    pub delivery_mode: String,
    pub budget: f64,
    pub target_roi: f64,
    pub spend: f64,
    pub gmv: f64,
    pub orders: i64,
    pub commission: f64,
    pub actual_roi: f64,
    pub zero_spend_hours: f64,
    pub material_ids: Vec<String>,
    pub date: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderRecord {
    pub id: i64,
    pub order_no: String,
    pub advertiser_id: String,
    pub account_name: String,
    pub author_name: String,
    pub product_id: String,
    pub product_name: String,
    pub source_type: String,
    pub status: String,
    pub pay_amount: f64,
    pub commission_rate: f64,
    pub commission: f64,
    pub tech_fee: f64,
    pub net_commission: f64,
    pub paid_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoRule {
    pub id: i64,
    pub category: String,
    pub name: String,
    pub enabled: bool,
    pub dry_run: bool,
    pub account_scope: Vec<String>,
    pub config_json: serde_json::Value,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleActionLog {
    pub id: i64,
    pub rule_id: i64,
    pub category: String,
    pub advertiser_id: String,
    pub ad_id: String,
    pub action: String,
    pub reason: String,
    pub dry_run: bool,
    pub result: String,
    pub detail_json: serde_json::Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertRule {
    pub id: i64,
    pub name: String,
    pub rule_type: String,
    pub level: String,
    pub window: String,
    pub silence_minutes: i64,
    pub enabled: bool,
    pub params_json: serde_json::Value,
    pub hit_count: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationItem {
    pub id: i64,
    pub group_name: String,
    pub level: String,
    pub title: String,
    pub body: String,
    pub is_read: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishRecord {
    pub id: i64,
    pub account_name: String,
    pub douyin_id: String,
    pub product_id: String,
    pub video_path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub aweme_id: String,
    pub status: String,
    pub error_msg: String,
    pub published_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardOverview {
    pub date_from: String,
    pub date_to: String,
    pub active_accounts: i64,
    pub spend: f64,
    pub gmv: f64,
    pub valid_sales: f64,
    pub total_orders: i64,
    pub valid_orders: i64,
    pub refund_orders: i64,
    pub valid_commission: f64,
    pub net_commission: f64,
    pub profit: f64,
    pub cost_per_order: Option<f64>,
    pub roi: f64,
    pub unread_notifications: i64,
    pub trend: Vec<DailyTrendPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyTrendPoint {
    pub date: String,
    pub spend: f64,
    pub gmv: f64,
    pub commission: f64,
    pub net_commission: f64,
    pub orders: i64,
    pub profit: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountPnlRow {
    pub advertiser_id: String,
    pub account_name: String,
    pub orders: i64,
    pub valid_orders: i64,
    pub gmv: f64,
    pub commission: f64,
    pub net_commission: f64,
    pub spend: f64,
    pub profit: f64,
    pub roi: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductRankRow {
    pub product_id: String,
    pub product_name: String,
    pub orders: i64,
    pub valid_orders: i64,
    pub gmv: f64,
    pub commission: f64,
    pub net_commission: f64,
    pub spend: f64,
    pub profit: f64,
    pub roi: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoPlanGroup {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub account_ids: Vec<String>,
    pub roi_multiplier: f64,
    pub return_rate_pct: f64,
    pub wait_minutes: i64,
    pub check_interval_min: i64,
    pub timeout_min: i64,
    pub target_materials: i64,
    pub reuse_public_materials: String, // "follow" | "yes" | "no"
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryAsset {
    pub id: i64,
    pub kind: String, // "model" | "scene" | "music" | "template" | "sticker" | "scenery"
    pub name: String,
    pub file_path: String,
    pub tags: Vec<String>,
    pub meta_json: serde_json::Value,
    pub created_at: String,
}

