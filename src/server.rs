//! Embedded Axum HTTP Server implementing the full `doubao-ai.cc/api/v1` contract + Web Dashboard UI.
//! Zero license gating; works 100% locally and accepts traffic from both the Web UI and Chrome Extension.

use crate::blacklist::{check_influencers, scan_text};
use crate::config::AppConfig;
use crate::db::{now_iso, Database};
use crate::media::probe::evaluate_compliance;
use crate::models::{MaterialItem, ProductPoolItem, ProductVideo, QianchuanAccount};
use crate::output::{api_err, api_ok};
use crate::qianchuan::roi::{calculate_roi, DEFAULT_PLATFORM_FEE};
use crate::qianchuan::rules::{evaluate_rules, rebuild_plan};
use anyhow::Result;
use axum::{
    extract::{Path as AxumPath, Query, State},
    response::{Html, IntoResponse},
    routing::{delete, get, post, put},
    Json, Router,
};
use chrono::Utc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tower_http::cors::{Any, CorsLayer};

const DASHBOARD_HTML: &str = include_str!("../web/index.html");

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub cfg: AppConfig,
}

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/", get(index_html))
        .route("/dashboard", get(index_html))
        .route("/health", get(health))
        // Auth (open local session — no license/paywall gating)
        .route("/api/v1/auth/login", post(auth_login))
        .route("/api/v1/auth/refresh", post(auth_refresh))
        .route("/api/v1/auth/logout", post(auth_logout))
        .route("/api/v1/auth/me", get(auth_me))
        // Dashboard & Analytics
        .route("/api/v1/dashboard/overview", get(dashboard_overview))
        .route("/api/v1/dashboard/account-pnl", get(dashboard_pnl))
        .route("/api/v1/dashboard/product-ranking", get(dashboard_ranking))
        .route("/api/v1/orders/live", get(list_orders))
        .route("/api/v1/demo/seed", post(seed_demo))
        // Product Pool & My Products & Extension Sync
        .route("/api/v1/products", get(list_pool))
        .route("/api/v1/products/groups", get(list_groups).post(create_group))
        .route("/api/v1/products/pool/batch", post(pool_batch))
        .route("/api/v1/products/pool/detail/batch", post(pool_detail_batch))
        .route("/api/v1/products/mine", get(list_mine))
        .route("/api/v1/products/mine/batch", post(mine_batch))
        .route("/api/v1/products/mine/check", get(mine_check))
        .route("/api/v1/products/mine/{id}", delete(mine_delete))
        .route("/api/v1/products/videos-by-ext", get(videos_by_ext))
        .route("/api/v1/products/materials-by-ext", get(materials_by_ext))
        .route("/api/v1/products/topics", get(product_topics))
        .route("/api/v1/products/channel-tags", get(channel_tags))
        .route("/api/v1/products/extension/latest", get(extension_latest))
        .route("/api/v1/app/version", get(app_version))
        // Editor Materials & Compliance
        .route("/api/v1/editor/materials", get(list_materials))
        .route("/api/v1/editor/materials/check", post(check_materials))
        .route("/api/v1/editor/materials/link", post(add_material_link))
        // Blacklist
        .route("/api/v1/blacklist/products", get(bl_products_list).post(bl_products_add))
        .route("/api/v1/blacklist/words", get(bl_words_list).post(bl_words_add))
        .route("/api/v1/blacklist/words/scan", post(bl_words_scan))
        .route("/api/v1/blacklist/influencers", get(bl_inf_list).post(bl_inf_add))
        .route("/api/v1/blacklist/influencers/names", get(bl_inf_names))
        .route("/api/v1/blacklist/influencers/check", post(bl_inf_check))
        // Qianchuan Accounts, Spend, Auto-Rules, Rebuild, Notifications, ROI
        .route("/api/v1/qianchuan/accounts", get(qc_accounts_list).post(qc_accounts_upsert))
        .route("/api/v1/qianchuan/accounts/summary", get(qc_accounts_summary))
        .route("/api/v1/qianchuan/spend", get(qc_spend_list))
        .route("/api/v1/qianchuan/auto-rules", get(qc_rules_list))
        .route("/api/v1/qianchuan/auto-rules/{cat}", put(qc_rules_update).post(qc_rules_update))
        .route("/api/v1/qianchuan/auto-rules/eval", post(qc_rules_eval))
        .route("/api/v1/qianchuan/plans/rebuild", post(qc_plan_rebuild))
        .route("/api/v1/qianchuan/notifications", get(qc_notifs_list))
        .route("/api/v1/qianchuan/notifications/read", post(qc_notifs_read))
        .route("/api/v1/qianchuan/notifications/unread-count", get(qc_notifs_unread))
        .route("/api/v1/roi/calc", post(roi_calc))
        // Push queue & publish records (DoubaoEXE protocol)
        .route("/api/v1/push/mark", post(push_mark))
        .route("/api/v1/push/claim", post(push_claim))
        .route("/api/v1/assets/publish-records", get(list_publish_records))
        .layer(cors)
        .with_state(state)
}

pub async fn serve(cfg: AppConfig, db: Database, host: &str, port: u16) -> Result<()> {
    let addr: SocketAddr = format!("{}:{}", host, port).parse()?;
    let router = build_router(AppState { db, cfg });
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("cli-anything-doubao server listening on http://{}", addr);
    axum::serve(listener, router).await?;
    Ok(())
}

async fn index_html() -> Html<&'static str> {
    Html(DASHBOARD_HTML)
}

async fn health() -> impl IntoResponse {
    Json(json!({
        "code": 0,
        "app": "cli-anything-doubao",
        "version": env!("CARGO_PKG_VERSION"),
        "time": now_iso()
    }))
}

async fn auth_login(Json(body): Json<Value>) -> impl IntoResponse {
    let username = body
        .get("username")
        .and_then(|v| v.as_str())
        .unwrap_or("local-user");
    Json(api_ok(json!({
        "access_token": format!("local-rust-token-{}", username),
        "refresh_token": format!("local-rust-refresh-{}", username),
        "expires_in": 86400,
        "user": { "id": 1, "username": username, "nickname": username, "role": "owner" }
    })))
}

async fn auth_refresh() -> impl IntoResponse {
    Json(api_ok(json!({
        "access_token": "local-rust-token-refreshed",
        "refresh_token": "local-rust-refresh-next",
        "expires_in": 86400,
        "user": { "id": 1, "username": "local-user", "nickname": "Local Owner", "role": "owner" }
    })))
}

async fn auth_logout() -> impl IntoResponse {
    Json(api_ok(json!({ "logged_out": true })))
}

async fn auth_me() -> impl IntoResponse {
    Json(api_ok(json!({
        "id": 1,
        "username": "local-user",
        "nickname": "Local Owner",
        "license": "open-local-rust"
    })))
}

#[derive(Deserialize)]
struct DateRangeQuery {
    date_from: Option<String>,
    date_to: Option<String>,
    days: Option<i64>,
    limit: Option<usize>,
}

fn resolve_dates(q: &DateRangeQuery) -> (String, String) {
    let today = Utc::now().date_naive();
    let to = q.date_to.clone().unwrap_or_else(|| today.format("%Y-%m-%d").to_string());
    let from = q.date_from.clone().unwrap_or_else(|| {
        let d = q.days.unwrap_or(30).max(1) - 1;
        (today - chrono::Duration::days(d)).format("%Y-%m-%d").to_string()
    });
    (from, to)
}

async fn dashboard_overview(State(st): State<AppState>, Query(q): Query<DateRangeQuery>) -> impl IntoResponse {
    let (from, to) = resolve_dates(&q);
    match st.db.dashboard_overview(&from, &to) {
        Ok(data) => Json(api_ok(data)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn dashboard_pnl(State(st): State<AppState>, Query(q): Query<DateRangeQuery>) -> impl IntoResponse {
    let (from, to) = resolve_dates(&q);
    match st.db.account_pnl(&from, &to) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn dashboard_ranking(State(st): State<AppState>, Query(q): Query<DateRangeQuery>) -> impl IntoResponse {
    let (from, to) = resolve_dates(&q);
    match st.db.product_ranking(&from, &to, q.limit.unwrap_or(50)) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct OrderQuery {
    date_from: Option<String>,
    date_to: Option<String>,
    status: Option<String>,
    source_type: Option<String>,
    keyword: Option<String>,
    limit: Option<usize>,
}

async fn list_orders(State(st): State<AppState>, Query(q): Query<OrderQuery>) -> impl IntoResponse {
    match st.db.list_orders(
        q.date_from.as_deref(),
        q.date_to.as_deref(),
        q.status.as_deref(),
        q.source_type.as_deref(),
        q.keyword.as_deref(),
        q.limit.unwrap_or(100),
    ) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn seed_demo(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.seed_demo_data() {
        Ok(v) => Json(api_ok(v)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct PoolQuery {
    keyword: Option<String>,
    category: Option<String>,
    min_commission: Option<f64>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn list_pool(State(st): State<AppState>, Query(q): Query<PoolQuery>) -> impl IntoResponse {
    match st.db.list_pool(
        q.keyword.as_deref(),
        q.category.as_deref(),
        q.min_commission,
        q.page.unwrap_or(1),
        q.page_size.unwrap_or(50),
    ) {
        Ok((items, total)) => Json(api_ok(json!({ "items": items, "total": total }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn list_groups(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_groups() {
        Ok(items) => Json(api_ok(json!({ "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn create_group(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let name = body.get("name").and_then(|v| v.as_str()).unwrap_or("").trim();
    if name.is_empty() {
        return Json(api_err(400, "Group name is required"));
    }
    let color = body.get("color").and_then(|v| v.as_str());
    match st.db.create_group(name, color) {
        Ok(g) => Json(api_ok(g)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn pool_batch(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("extension");
    let items = body.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut upserted = 0usize;
    for raw in items {
        let pid = str_field(&raw, &["productId", "product_id"]);
        if pid.is_empty() {
            continue;
        }
        let item = ProductPoolItem {
            id: 0,
            product_id: pid,
            promotion_id: opt_str(&raw, &["promotionId", "promotion_id"]),
            name: str_field(&raw, &["productName", "name"]),
            main_image_url: str_field(&raw, &["mainImageUrl", "main_image_url"]),
            white_image: str_field(&raw, &["whiteImage", "white_image"]),
            detail_url: str_field(&raw, &["detailUrl", "detail_url"]),
            price: num_field(&raw, &["price"]),
            regular_price: num_field(&raw, &["regularPrice", "regular_price"]),
            month_sale: num_field(&raw, &["monthSale", "month_sale"]) as i64,
            commission_rate: normalize_rate(num_field(&raw, &["cosRatio", "commission_rate"])),
            cos_fee: num_field(&raw, &["cosFee", "cos_fee"]),
            ad_cos_ratio: normalize_rate(num_field(&raw, &["adCosRatio", "ad_cos_ratio"])),
            good_ratio: num_field(&raw, &["goodRatio", "good_ratio"]),
            cooper_author_num: num_field(&raw, &["cooperAuthorNum", "cooper_author_num"]) as i64,
            category1: str_field(&raw, &["firstCategoryName", "category1"]),
            category2: str_field(&raw, &["category2"]),
            category3: str_field(&raw, &["category3"]),
            shop_name: str_field(&raw, &["shop", "shop_name"]),
            shop_id: str_field(&raw, &["shopId", "shop_id"]),
            shop_score: num_field(&raw, &["shopScore", "shop_score"]),
            channel_tags: vec![],
            topics: vec![],
            source: source.to_string(),
            created_at: String::new(),
            updated_at: String::new(),
        };
        if st.db.upsert_pool_item(&item).is_ok() {
            upserted += 1;
        }
    }
    Json(api_ok(json!({ "upserted": upserted })))
}

async fn pool_detail_batch(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let auto_collected = body.get("autoCollected").and_then(|v| v.as_bool()).unwrap_or(false);
    let items = body.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut videos_saved = 0usize;
    let mut filtered_banned = 0usize;

    for raw in items {
        let pid = str_field(&raw, &["productId", "product_id"]);
        if pid.is_empty() {
            continue;
        }
        let pname = str_field(&raw, &["productName", "name"]);
        if !pname.is_empty() {
            let mut pool_item = st.db.get_pool_by_product_id(&pid).ok().flatten().unwrap_or(ProductPoolItem {
                id: 0,
                product_id: pid.clone(),
                promotion_id: None,
                name: pname.clone(),
                main_image_url: str_field(&raw, &["whiteImage"]),
                white_image: str_field(&raw, &["whiteImage"]),
                detail_url: String::new(),
                price: 0.0,
                regular_price: 0.0,
                month_sale: 0,
                commission_rate: 0.0,
                cos_fee: 0.0,
                ad_cos_ratio: 0.0,
                good_ratio: 0.0,
                cooper_author_num: 0,
                category1: String::new(),
                category2: String::new(),
                category3: String::new(),
                shop_name: String::new(),
                shop_id: String::new(),
                shop_score: 0.0,
                channel_tags: vec![],
                topics: vec![],
                source: "detail-batch".into(),
                created_at: String::new(),
                updated_at: String::new(),
            });
            pool_item.name = pname;
            let _ = st.db.upsert_pool_item(&pool_item);
        }

        if let Some(vids) = raw.get("videos").and_then(|v| v.as_array()) {
            for v in vids {
                let vid = str_field(v, &["vid"]);
                if vid.is_empty() {
                    continue;
                }
                let author = str_field(v, &["author"]);
                if auto_collected && !author.is_empty() {
                    if let Ok(chk) = check_influencers(&st.db, &[author.clone()]) {
                        if !chk.banned.is_empty() {
                            filtered_banned += 1;
                            continue;
                        }
                    }
                }
                let dur = num_field(v, &["duration", "duration_sec"]);
                let size = num_field(v, &["sizeBytes", "size_bytes", "size"]) as u64;
                let rep = evaluate_compliance(0, 0, dur, size);
                let pv = ProductVideo {
                    id: 0,
                    product_id: pid.clone(),
                    vid: vid.clone(),
                    title: str_field(v, &["title"]),
                    cover: str_field(v, &["cover"]),
                    author,
                    publish_time: num_field(v, &["publishTime", "publish_time"]) as i64,
                    video_url: str_field(v, &["videoUrl", "video_url"]),
                    hd_url: str_field(v, &["hdUrl", "hd_url"]),
                    share_url: {
                        let s = str_field(v, &["shareUrl", "share_url"]);
                        if s.is_empty() { format!("https://www.douyin.com/video/{}", vid) } else { s }
                    },
                    duration_sec: rep.duration_sec,
                    size_bytes: size,
                    width: 0,
                    height: 0,
                    compliance_status: rep.state,
                    compliance_reason: rep.reason,
                    created_at: String::new(),
                };
                if st.db.upsert_product_video(&pv).is_ok() {
                    videos_saved += 1;
                }
            }
        }
    }
    Json(api_ok(json!({ "videos_saved": videos_saved, "filtered_banned": filtered_banned })))
}

#[derive(Deserialize)]
struct MineQuery {
    group_id: Option<i64>,
    keyword: Option<String>,
    push_status: Option<String>,
    page: Option<usize>,
    page_size: Option<usize>,
}

async fn list_mine(State(st): State<AppState>, Query(q): Query<MineQuery>) -> impl IntoResponse {
    match st.db.list_my_products(
        q.group_id,
        q.keyword.as_deref(),
        q.push_status.as_deref(),
        q.page.unwrap_or(1),
        q.page_size.unwrap_or(50),
    ) {
        Ok((items, total)) => Json(api_ok(json!({ "items": items, "total": total }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn mine_batch(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("extension");
    let group_id = body.get("group_id").and_then(|v| v.as_i64());
    let account_name = body.get("account_name").and_then(|v| v.as_str()).unwrap_or("");
    let items = body.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut inserted = 0usize;
    let mut skipped = 0usize;
    for raw in items {
        let pid = str_field(&raw, &["productId", "product_id", "ext_product_id"]);
        if pid.is_empty() {
            continue;
        }
        let name = str_field(&raw, &["productName", "name"]);
        let img = str_field(&raw, &["mainImageUrl", "main_image_url"]);
        let url = str_field(&raw, &["detailUrl", "detail_url"]);
        let price = num_field(&raw, &["price"]);
        let comm = normalize_rate(num_field(&raw, &["cosRatio", "commission_rate"]));
        if let Ok((_, is_new)) = st.db.add_my_product(&pid, &name, &img, &url, price, comm, group_id, account_name, source) {
            if is_new { inserted += 1; } else { skipped += 1; }
        }
    }
    Json(api_ok(json!({ "inserted": inserted, "skipped": skipped })))
}

#[derive(Deserialize)]
struct IdsQuery {
    #[serde(rename = "productIds")]
    product_ids: Option<String>,
}

async fn mine_check(State(st): State<AppState>, Query(q): Query<IdsQuery>) -> impl IntoResponse {
    let ids: Vec<String> = q
        .product_ids
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    match st.db.check_picked(&ids) {
        Ok(items) => Json(api_ok(json!({ "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn mine_delete(State(st): State<AppState>, AxumPath(id): AxumPath<i64>) -> impl IntoResponse {
    match st.db.remove_my_product_by_id(id) {
        Ok(removed) => Json(api_ok(json!({ "removed": removed, "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct ExtPidQuery {
    #[serde(rename = "productId")]
    product_id: String,
    limit: Option<usize>,
    #[serde(rename = "productName")]
    product_name: Option<String>,
}

async fn videos_by_ext(State(st): State<AppState>, Query(q): Query<ExtPidQuery>) -> impl IntoResponse {
    match st.db.list_product_videos(&q.product_id, q.limit.unwrap_or(60)) {
        Ok(items) => Json(api_ok(json!({ "total": items.len(), "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn materials_by_ext(State(st): State<AppState>, Query(q): Query<ExtPidQuery>) -> impl IntoResponse {
    match st.db.list_materials(Some(&q.product_id), q.limit.unwrap_or(100)) {
        Ok(items) => Json(api_ok(json!({ "total": items.len(), "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn product_topics(State(st): State<AppState>, Query(q): Query<ExtPidQuery>) -> impl IntoResponse {
    if let Ok(Some(p)) = st.db.get_pool_by_product_id(&q.product_id) {
        if !p.topics.is_empty() {
            return Json(api_ok(json!({ "topics": p.topics })));
        }
    }
    let title = q.product_name.unwrap_or_else(|| "好物推荐".into());
    let topics = vec![
        format!("{}真实测评，性价比拉满！", title.chars().take(18).collect::<String>()),
        "#好物推荐 #宝藏好物 #日常分享".to_string(),
        "#实用好物 #闭眼入 #高性价比".to_string(),
    ];
    let _ = st.db.set_product_topics(&q.product_id, &topics);
    Json(api_ok(json!({ "topics": topics })))
}

async fn channel_tags(State(st): State<AppState>, Query(q): Query<IdsQuery>) -> impl IntoResponse {
    let ids: Vec<String> = q
        .product_ids
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let mut items = Vec::new();
    for pid in ids {
        if let Ok(Some(p)) = st.db.get_pool_by_product_id(&pid) {
            items.push(json!({ "product_id": pid, "tags": p.channel_tags }));
        }
    }
    Json(api_ok(json!({ "items": items })))
}

async fn extension_latest() -> impl IntoResponse {
    Json(api_ok(json!({
        "version": "2.9.19-rust",
        "minVersion": "2.9.0",
        "url": "",
        "notes": "Local Rust Backend Edition — no cloud update required"
    })))
}

async fn app_version() -> impl IntoResponse {
    Json(api_ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "notes": "cli-anything-doubao Rust native harness"
    })))
}

async fn list_materials(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_materials(None, 100) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn check_materials(Json(body): Json<Value>) -> impl IntoResponse {
    let items = body.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let mut out = Vec::new();
    for it in items {
        let vid = str_field(&it, &["vid"]);
        let w = num_field(&it, &["width", "w"]) as u32;
        let h = num_field(&it, &["height", "h"]) as u32;
        let dur = num_field(&it, &["duration", "duration_sec"]);
        let sz = num_field(&it, &["sizeBytes", "size_bytes", "size"]) as u64;
        let rep = evaluate_compliance(w, h, dur, sz);
        out.push(json!({ "vid": vid, "ok": rep.ok, "state": rep.state, "reason": rep.reason }));
    }
    Json(api_ok(json!({ "items": out })))
}

async fn add_material_link(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let url = str_field(&body, &["url"]);
    if url.is_empty() {
        return Json(api_err(400, "url is required"));
    }
    let pid = str_field(&body, &["productId", "product_id"]);
    let vid = str_field(&body, &["vid"]);
    let mat = MaterialItem {
        id: 0,
        product_id: pid.clone(),
        vid,
        url,
        title: str_field(&body, &["title"]),
        cover: str_field(&body, &["cover"]),
        duration_sec: num_field(&body, &["duration"]),
        size_bytes: num_field(&body, &["sizeBytes", "size_bytes"]) as u64,
        width: num_field(&body, &["width"]) as u32,
        height: num_field(&body, &["height"]) as u32,
        status: "active".into(),
        reject_reason: String::new(),
        created_at: String::new(),
    };
    match st.db.add_material(&mat) {
        Ok((id, is_new)) => {
            let day = Utc::now().format("%Y-%m-%d").to_string();
            let _ = st.db.record_daily_stat(&day, &pid, &mat.title, "materials", 1);
            Json(api_ok(json!({ "id": id, "inserted": is_new })))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_products_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_blacklist_products(false) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_products_add(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let pid = str_field(&body, &["product_id", "productId"]);
    if pid.is_empty() {
        return Json(api_err(400, "product_id required"));
    }
    let name = str_field(&body, &["product_name", "productName"]);
    let level = {
        let l = str_field(&body, &["level"]);
        if l.is_empty() { "high".into() } else { l }
    };
    let reason = str_field(&body, &["reason"]);
    match st.db.add_blacklist_product(&pid, &name, &level, &reason) {
        Ok(id) => Json(api_ok(json!({ "id": id, "product_id": pid }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_words_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_blacklist_words(false) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_words_add(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let word = str_field(&body, &["word"]);
    if word.is_empty() {
        return Json(api_err(400, "word required"));
    }
    let category = {
        let c = str_field(&body, &["category"]);
        if c.is_empty() { "绝对化用语".into() } else { c }
    };
    let level = {
        let l = str_field(&body, &["level"]);
        if l.is_empty() { "high".into() } else { l }
    };
    let note = str_field(&body, &["note"]);
    match st.db.add_blacklist_word(&word, &category, &level, &note) {
        Ok(id) => Json(api_ok(json!({ "id": id, "word": word }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_words_scan(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let text = str_field(&body, &["text"]);
    match scan_text(&st.db, &text) {
        Ok(rep) => Json(api_ok(rep)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_inf_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_blacklist_influencers(false) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_inf_add(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let name = str_field(&body, &["name"]);
    let account = str_field(&body, &["account"]);
    if name.is_empty() && account.is_empty() {
        return Json(api_err(400, "name or account required"));
    }
    let level = {
        let l = str_field(&body, &["level"]);
        if l.is_empty() { "high".into() } else { l }
    };
    let reason = str_field(&body, &["reason"]);
    match st.db.add_blacklist_influencer(&name, &account, &level, &reason) {
        Ok(id) => Json(api_ok(json!({ "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_inf_names(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_blacklist_influencers(true) {
        Ok(items) => {
            let contains: Vec<String> = items.into_iter().filter(|x| !x.name.is_empty()).map(|x| x.name).collect();
            Json(api_ok(json!({ "exact": [], "contains": contains })))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn bl_inf_check(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let names: Vec<String> = body
        .get("names")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    match check_influencers(&st.db, &names) {
        Ok(rep) => Json(api_ok(rep)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_accounts_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_accounts() {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_accounts_summary(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_accounts() {
        Ok(items) => {
            let total_balance: f64 = items.iter().map(|a| a.balance).sum();
            let low_balance = items.iter().filter(|a| a.balance < a.balance_threshold).count();
            Json(api_ok(json!({
                "total_accounts": items.len(),
                "total_balance": (total_balance * 100.0).round() / 100.0,
                "low_balance_count": low_balance,
                "items": items
            })))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_accounts_upsert(State(st): State<AppState>, Json(acc): Json<QianchuanAccount>) -> impl IntoResponse {
    match st.db.upsert_account(&acc) {
        Ok(id) => Json(api_ok(json!({ "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct SpendQuery {
    advertiser_id: Option<String>,
    date: Option<String>,
    only_spent: Option<bool>,
}

async fn qc_spend_list(State(st): State<AppState>, Query(q): Query<SpendQuery>) -> impl IntoResponse {
    match st.db.list_plans(q.advertiser_id.as_deref(), q.date.as_deref(), q.only_spent.unwrap_or(false)) {
        Ok(items) => {
            let total_spend: f64 = items.iter().map(|p| p.spend).sum();
            Json(api_ok(json!({ "items": items, "total": items.len(), "total_spend": (total_spend * 100.0).round() / 100.0 })))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_rules_list(State(st): State<AppState>) -> impl IntoResponse {
    match (st.db.list_auto_rules(), st.db.list_rule_actions(None, 100)) {
        (Ok(rules), Ok(actions)) => Json(api_ok(json!({ "rules": rules, "actions": actions }))),
        (Err(e), _) | (_, Err(e)) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_rules_update(
    State(st): State<AppState>,
    AxumPath(cat): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let enabled = body.get("enabled").and_then(|v| v.as_bool());
    let dry_run = body.get("dry_run").and_then(|v| v.as_bool());
    let patch = body.get("config_json").cloned().or_else(|| body.get("config").cloned());
    match st.db.update_auto_rule(&cat, enabled, dry_run, patch) {
        Ok(rule) => Json(api_ok(rule)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn qc_rules_eval(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let cat = body.get("category").and_then(|v| v.as_str());
    let dry = body.get("dry_run").and_then(|v| v.as_bool());
    match evaluate_rules(&st.db, cat, dry) {
        Ok(summary) => Json(api_ok(summary)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_plan_rebuild(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let ad_id = str_field(&body, &["ad_id", "old_ad_id"]);
    let drop_pct = body.get("roi_drop_pct").and_then(|v| v.as_f64()).unwrap_or(10.0);
    let tpl = body.get("name_template").and_then(|v| v.as_str());
    let dry = body.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(true);
    match rebuild_plan(&st.db, &ad_id, drop_pct, tpl, dry) {
        Ok(res) => Json(api_ok(res)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct NotifQuery {
    group: Option<String>,
}

async fn qc_notifs_list(State(st): State<AppState>, Query(q): Query<NotifQuery>) -> impl IntoResponse {
    match st.db.list_notifications(q.group.as_deref(), 100) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_notifs_read(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let ids: Option<Vec<i64>> = body
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_i64()).collect());
    match st.db.mark_notifications_read(ids.as_deref()) {
        Ok(updated) => Json(api_ok(json!({ "updated": updated }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_notifs_unread(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_notifications(None, 500) {
        Ok(items) => {
            let cnt = items.iter().filter(|n| !n.is_read).count();
            Json(api_ok(json!({ "unread": cnt })))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn roi_calc(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let comm = num_field(&body, &["commission_rate", "commissionRate"]);
    let ret = body.get("return_rate_pct").and_then(|v| v.as_f64()).unwrap_or(st.cfg.default_return_rate_pct);
    let mul = body.get("multiplier").and_then(|v| v.as_f64()).unwrap_or(st.cfg.default_roi_multiplier);
    let price = body.get("price").and_then(|v| v.as_f64());
    let pid = body.get("product_id").and_then(|v| v.as_str());
    let tpl = body.get("name_template").and_then(|v| v.as_str());
    match calculate_roi(comm, ret, mul, DEFAULT_PLATFORM_FEE, price, pid, tpl) {
        Ok(r) => Json(api_ok(r)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn push_mark(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let ids: Vec<String> = body
        .get("product_ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    let status = body.get("status").and_then(|v| v.as_str()).unwrap_or("queued");
    match st.db.mark_push_status(&ids, status) {
        Ok(updated) => Json(api_ok(json!({ "updated": updated, "status": status }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn push_claim(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let limit = body.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
    match st.db.claim_push_products(limit) {
        Ok(items) => Json(api_ok(json!({ "items": items, "claimed": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn list_publish_records(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_publish_records(100) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

fn str_field(v: &Value, keys: &[&str]) -> String {
    for k in keys {
        if let Some(val) = v.get(*k) {
            if let Some(s) = val.as_str() {
                return s.trim().to_string();
            }
            if val.is_number() {
                return val.to_string();
            }
        }
    }
    String::new()
}

fn opt_str(v: &Value, keys: &[&str]) -> Option<String> {
    let s = str_field(v, keys);
    if s.is_empty() { None } else { Some(s) }
}

fn num_field(v: &Value, keys: &[&str]) -> f64 {
    for k in keys {
        if let Some(val) = v.get(*k) {
            if let Some(n) = val.as_f64() {
                return n;
            }
            if let Some(s) = val.as_str() {
                if let Ok(n) = s.trim().trim_end_matches('%').parse::<f64>() {
                    return n;
                }
            }
        }
    }
    0.0
}

fn normalize_rate(r: f64) -> f64 {
    if r > 1.0 { r / 100.0 } else { r }
}
