//! Embedded Axum HTTP Server implementing the full `doubao-ai.cc/api/v1` contract,
//! 100% `extension-2.9.19` compatibility, Qianchuan OpenAPI integration,
//! and Web-callable Local Media Studio + Douyin CDP Publisher + Background Publish Daemon.

use crate::blacklist::{check_influencers, scan_text};
use crate::cdp::client::{browser_display_name, find_chrome};
use crate::cdp::douyin::{check_login_status, open_login_browser, upload_video, UploadOptions};
use crate::cdp::scheduler::{build_round_robin_plan, compute_quotas, DaemonConfig, PublishDaemon};
use crate::config::AppConfig;
use crate::db::{now_iso, Database};
use crate::media::mosaic::{render_mosaic, MosaicOptions};
use crate::media::p2v::{render_p2v, P2vOptions};
use crate::media::probe::{evaluate_compliance, probe_file};
use crate::media::probe_capabilities;
use crate::media::textclean::{CleanOptions, TextCleaner};
use crate::models::{
    AlertRule, AutoPlanGroup, LibraryAsset, MaterialItem, ProductPoolItem, ProductVideo, QianchuanAccount,
};
use crate::output::{api_err, api_ok};
use crate::qianchuan::importer::import_products_file;
use crate::qianchuan::openapi::{QianchuanAppConfig, UpstreamSession};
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
use std::path::{Path, PathBuf};
use tower_http::cors::{Any, CorsLayer};

const DASHBOARD_HTML: &str = include_str!("../web/index.html");
const KV_QC_APP: &str = "qianchuan_openapi_app";
const KV_UPSTREAM: &str = "upstream_openapi_session";

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub cfg: AppConfig,
    pub daemon: PublishDaemon,
}

impl AppState {
    pub fn new(db: Database, cfg: AppConfig) -> Self {
        let daemon = PublishDaemon::new(db.clone(), cfg.output_dir.clone(), cfg.cdp_port);
        Self { db, cfg, daemon }
    }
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
        // Auth (open local session — zero license/paywall gating)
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
        // Product Pool, My Products, Groups, Import & Extension 2.9.19 Full Compatibility
        .route("/api/v1/products", get(list_pool))
        .route("/api/v1/products/groups", get(list_groups).post(create_group))
        .route("/api/v1/products/pool/batch", post(pool_batch))
        .route("/api/v1/products/pool/detail/batch", post(pool_detail_batch))
        .route("/api/v1/products/mine", get(list_mine))
        .route("/api/v1/products/mine/batch", post(mine_batch))
        .route("/api/v1/products/mine/check", get(mine_check))
        .route("/api/v1/products/mine/{id}", delete(mine_delete))
        .route("/api/v1/products/import", post(import_products_endpoint))
        .route("/api/v1/products/ext-category/{pid}", get(ext_category))
        .route("/api/v1/products/videos-by-ext", get(videos_by_ext))
        .route("/api/v1/products/materials-by-ext", get(materials_by_ext))
        .route("/api/v1/products/topics", get(product_topics))
        .route("/api/v1/products/channel-tags", get(channel_tags))
        .route("/api/v1/products/parse-video", post(parse_video_stub))
        .route("/api/v1/products/video-play-url", post(video_play_url_stub))
        .route("/api/v1/products/probe-hd", post(probe_hd_stub))
        .route("/api/v1/products/probe-sizes", post(probe_sizes_stub))
        .route("/api/v1/products/extension/latest", get(extension_latest))
        .route("/api/v1/app/version", get(app_version))
        // Editor Materials & Compliance & Asset Library
        .route("/api/v1/editor/materials", get(list_materials))
        .route("/api/v1/editor/materials/check", post(check_materials))
        .route("/api/v1/editor/materials/link", post(add_material_link))
        .route("/api/v1/materials/library", get(library_list).post(library_add))
        .route("/api/v1/materials/library/{id}", delete(library_delete))
        // Blacklist (full CRUD + toggle + scan + influencer check)
        .route("/api/v1/blacklist/products", get(bl_products_list).post(bl_products_add))
        .route("/api/v1/blacklist/words", get(bl_words_list).post(bl_words_add))
        .route("/api/v1/blacklist/words/scan", post(bl_words_scan))
        .route("/api/v1/blacklist/influencers", get(bl_inf_list).post(bl_inf_add))
        .route("/api/v1/blacklist/influencers/names", get(bl_inf_names))
        .route("/api/v1/blacklist/influencers/check", post(bl_inf_check))
        .route("/api/v1/blacklist/{kind}/{id}", delete(bl_delete).put(bl_toggle))
        // Upstream Shared OpenAPI Bridge (Qianchuan OAuth + Accounts + Balance + Plans + Orders)
        .route("/api/v1/upstream/status", get(upstream_status))
        .route("/api/v1/upstream/login", post(upstream_login))
        .route("/api/v1/upstream/logout", post(upstream_logout))
        .route("/api/v1/upstream/sync-all", post(upstream_sync_all))
        // Qianchuan Accounts, OpenAPI, Spend, Auto-Rules, Auto-Plan Groups, Alert Rules, Rebuild, Notifications, ROI
        .route("/api/v1/qianchuan/app", get(qc_app_get).put(qc_app_set).post(qc_app_set))
        .route("/api/v1/qianchuan/authorize-url", get(qc_authorize_url))
        .route("/api/v1/qianchuan/accounts", get(qc_accounts_list).post(qc_accounts_upsert))
        .route("/api/v1/qianchuan/accounts/summary", get(qc_accounts_summary))
        .route("/api/v1/qianchuan/accounts/sync-balance", post(qc_sync_balance))
        .route("/api/v1/qianchuan/accounts/{id}/toggle", post(qc_account_toggle))
        .route("/api/v1/qianchuan/spend", get(qc_spend_list))
        .route("/api/v1/qianchuan/auto-rules", get(qc_rules_list))
        .route("/api/v1/qianchuan/auto-rules/{cat}", put(qc_rules_update).post(qc_rules_update))
        .route("/api/v1/qianchuan/auto-rules/eval", post(qc_rules_eval))
        .route("/api/v1/qianchuan/auto-plan/groups", get(qc_plan_groups_list).post(qc_plan_groups_upsert))
        .route("/api/v1/qianchuan/auto-plan/groups/{id}", delete(qc_plan_groups_delete))
        .route("/api/v1/qianchuan/alert-rules", get(qc_alerts_list).post(qc_alerts_upsert))
        .route("/api/v1/qianchuan/alert-rules/{id}", delete(qc_alerts_delete))
        .route("/api/v1/qianchuan/alert-rules/{id}/toggle", post(qc_alerts_toggle))
        .route("/api/v1/qianchuan/plans/rebuild", post(qc_plan_rebuild))
        .route("/api/v1/qianchuan/notifications", get(qc_notifs_list))
        .route("/api/v1/qianchuan/notifications/read", post(qc_notifs_read))
        .route("/api/v1/qianchuan/notifications/unread-count", get(qc_notifs_unread))
        .route("/api/v1/roi/calc", post(roi_calc))
        // Push queue & publish records
        .route("/api/v1/push/mark", post(push_mark))
        .route("/api/v1/push/claim", post(push_claim))
        .route("/api/v1/assets/publish-records", get(list_publish_records))
        // Web-Callable Local Media Studio & Douyin CDP Publisher & Background Daemon
        .route("/api/v1/studio/deps", get(studio_deps))
        .route("/api/v1/studio/textclean", post(studio_textclean))
        .route("/api/v1/studio/p2v", post(studio_p2v))
        .route("/api/v1/studio/mosaic", post(studio_mosaic))
        .route("/api/v1/studio/probe", post(studio_probe))
        .route("/api/v1/studio/publish/login", post(studio_publish_login))
        .route("/api/v1/studio/publish/login-status", get(studio_publish_login_status))
        .route("/api/v1/studio/publish/upload", post(studio_publish_upload))
        .route("/api/v1/studio/publish/quotas", get(studio_publish_quotas))
        .route("/api/v1/studio/publish/plan", post(studio_publish_plan))
        .route("/api/v1/studio/publish/daemon", get(studio_daemon_get).post(studio_daemon_set))
        .route("/api/v1/studio/publish/daemon/tick", post(studio_daemon_tick))
        .layer(cors)
        .with_state(state)
}

pub async fn serve(cfg: AppConfig, db: Database, host: &str, port: u16) -> Result<()> {
    let addr: SocketAddr = format!("{}:{}", host, port).parse()?;
    let state = AppState::new(db, cfg);
    state.daemon.spawn_background();
    let router = build_router(state);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("川流不息 (chuanliu) server listening on http://{}", addr);
    axum::serve(listener, router).await?;
    Ok(())
}

async fn index_html() -> Html<&'static str> {
    Html(DASHBOARD_HTML)
}

async fn health() -> impl IntoResponse {
    Json(json!({
        "code": 0,
        "app": "chuanliu",
        "name": "川流不息",
        "version": env!("CARGO_PKG_VERSION"),
        "time": now_iso()
    }))
}

async fn auth_login(Json(body): Json<Value>) -> impl IntoResponse {
    let username = body.get("username").and_then(|v| v.as_str()).unwrap_or("local-user");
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
    Json(api_ok(json!({ "id": 1, "username": "local-user", "nickname": "Local Owner", "license": "open-local-rust" })))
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
                category1: str_field(&raw, &["firstCategoryName", "category1"]),
                category2: str_field(&raw, &["category2"]),
                category3: str_field(&raw, &["category3"]),
                shop_name: str_field(&raw, &["shop", "shop_name"]),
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

async fn import_products_endpoint(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let file_path = str_field(&body, &["file_path", "path"]);
    if file_path.is_empty() {
        return Json(api_err(400, "file_path (.xlsx/.xls/.csv) is required"));
    }
    let group_id = body.get("group_id").and_then(|v| v.as_i64());
    match import_products_file(&st.db, Path::new(&file_path), group_id) {
        Ok(summary) => Json(api_ok(summary)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn ext_category(State(st): State<AppState>, AxumPath(pid): AxumPath<String>) -> impl IntoResponse {
    match st.db.get_pool_by_product_id(&pid) {
        Ok(Some(p)) => Json(api_ok(json!({
            "product_id": p.product_id,
            "category": if !p.category2.is_empty() { p.category2.clone() } else { p.category1.clone() },
            "category1": p.category1,
            "category2": p.category3,
            "shop": p.shop_name
        }))),
        Ok(None) => Json(api_ok(json!({ "product_id": pid, "category": "", "shop": "" }))),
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

async fn parse_video_stub(Json(body): Json<Value>) -> impl IntoResponse {
    let url = str_field(&body, &["url"]);
    Json(api_ok(json!({ "url": url, "play_url": url, "hd_url": url, "source": "local-rust-passthrough" })))
}

async fn video_play_url_stub(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let vid = str_field(&body, &["vid"]);
    let share = format!("https://www.douyin.com/video/{}", vid);
    let _ = st.db.list_materials(None, 1);
    Json(api_ok(json!({ "vid": vid, "play_url": share, "hd_url": share })))
}

async fn probe_hd_stub(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let pid = str_field(&body, &["productId", "product_id"]);
    let vids = st.db.list_product_videos(&pid, 60).unwrap_or_default();
    Json(api_ok(json!({ "productId": pid, "probed": vids.len(), "items": vids })))
}

async fn probe_sizes_stub(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let pid = str_field(&body, &["productId", "product_id"]);
    let vids = st.db.list_product_videos(&pid, 60).unwrap_or_default();
    Json(api_ok(json!({ "productId": pid, "checked": vids.len() })))
}

async fn extension_latest() -> impl IntoResponse {
    Json(api_ok(json!({
        "version": "2.9.19",
        "minVersion": "2.9.0",
        "url": "",
        "notes": "Local Rust Backend Edition — already up to date"
    })))
}

async fn app_version() -> impl IntoResponse {
    Json(api_ok(json!({ "version": env!("CARGO_PKG_VERSION"), "notes": "川流不息 (Chuanliu) Rust 本地工作台" })))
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

#[derive(Deserialize)]
struct LibQuery {
    kind: Option<String>,
}

async fn library_list(State(st): State<AppState>, Query(q): Query<LibQuery>) -> impl IntoResponse {
    match st.db.list_library_assets(q.kind.as_deref()) {
        Ok(items) => Json(api_ok(json!({ "items": items, "total": items.len() }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn library_add(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let kind = str_field(&body, &["kind"]);
    let name = str_field(&body, &["name"]);
    if kind.is_empty() || name.is_empty() {
        return Json(api_err(400, "kind and name are required"));
    }
    let asset = LibraryAsset {
        id: 0,
        kind,
        name,
        file_path: str_field(&body, &["file_path", "path"]),
        tags: body
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default(),
        meta_json: body.get("meta_json").cloned().unwrap_or_else(|| json!({})),
        created_at: String::new(),
    };
    match st.db.add_library_asset(&asset) {
        Ok(id) => Json(api_ok(json!({ "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn library_delete(State(st): State<AppState>, AxumPath(id): AxumPath<i64>) -> impl IntoResponse {
    match st.db.delete_library_asset(id) {
        Ok(ok) => Json(api_ok(json!({ "deleted": ok }))),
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
    let level = { let l = str_field(&body, &["level"]); if l.is_empty() { "high".into() } else { l } };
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
    let category = { let c = str_field(&body, &["category"]); if c.is_empty() { "绝对化用语".into() } else { c } };
    let level = { let l = str_field(&body, &["level"]); if l.is_empty() { "high".into() } else { l } };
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
    let level = { let l = str_field(&body, &["level"]); if l.is_empty() { "high".into() } else { l } };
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

async fn bl_delete(State(st): State<AppState>, AxumPath((kind, id)): AxumPath<(String, i64)>) -> impl IntoResponse {
    match st.db.delete_blacklist_item(&kind, id) {
        Ok(ok) => Json(api_ok(json!({ "deleted": ok }))),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn bl_toggle(
    State(st): State<AppState>,
    AxumPath((kind, id)): AxumPath<(String, i64)>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    match st.db.toggle_blacklist_item(&kind, id, enabled) {
        Ok(ok) => Json(api_ok(json!({ "updated": ok, "enabled": enabled }))),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

// ---------- Upstream OpenAPI Bridge ----------
fn load_upstream(db: &Database) -> UpstreamSession {
    db.get_kv(KV_UPSTREAM)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_upstream(db: &Database, sess: &UpstreamSession) -> Result<()> {
    db.set_kv(KV_UPSTREAM, &serde_json::to_string(sess)?)
}

async fn upstream_status(State(st): State<AppState>) -> impl IntoResponse {
    let s = load_upstream(&st.db);
    Json(api_ok(json!({
        "logged_in": s.is_logged_in(),
        "base_url": s.base_url,
        "username": s.username,
        "nickname": s.nickname,
        "app_id": s.app_id,
        "app_name": s.app_name,
        "redirect_uri": s.redirect_uri
    })))
}

async fn upstream_login(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let username = str_field(&body, &["username"]);
    let password = str_field(&body, &["password"]);
    let base_url = opt_str(&body, &["base_url", "baseUrl"]);
    if username.is_empty() || password.is_empty() {
        return Json(api_err(400, "请输入账号与密码"));
    }
    match UpstreamSession::login(base_url.as_deref(), &username, &password).await {
        Ok(mut sess) => {
            let sync_res = sess.sync_accounts_into_db(&st.db, false).await.ok();
            let _ = save_upstream(&st.db, &sess);
            Json(api_ok(json!({
                "logged_in": true,
                "username": sess.username,
                "nickname": sess.nickname,
                "base_url": sess.base_url,
                "app_id": sess.app_id,
                "app_name": sess.app_name,
                "redirect_uri": sess.redirect_uri,
                "accounts_sync": sync_res
            })))
        }
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn upstream_logout(State(st): State<AppState>) -> impl IntoResponse {
    let _ = save_upstream(&st.db, &UpstreamSession::default());
    Json(api_ok(json!({ "logged_out": true })))
}

async fn upstream_sync_all(State(st): State<AppState>) -> impl IntoResponse {
    let mut sess = load_upstream(&st.db);
    if !sess.is_logged_in() {
        return Json(api_err(400, "请先在「账户与授权」中登录开放平台通道账号"));
    }
    match sess.sync_all_into_db(&st.db).await {
        Ok(res) => {
            let _ = save_upstream(&st.db, &sess);
            Json(api_ok(res))
        }
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

// ---------- Qianchuan OpenAPI & Accounts & Rules & Alerts ----------
fn load_qc_app(db: &Database) -> QianchuanAppConfig {
    db.get_kv(KV_QC_APP)
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

async fn qc_app_get(State(st): State<AppState>) -> impl IntoResponse {
    let up = load_upstream(&st.db);
    let app = load_qc_app(&st.db);
    let up_logged = up.is_logged_in();
    let app_cfg = app.is_configured();
    Json(api_ok(json!({
        "configured": up_logged || app_cfg,
        "mode": if up_logged { "upstream" } else if app_cfg { "standalone" } else { "unconfigured" },
        "app_id": if up_logged && !up.app_id.is_empty() { up.app_id } else { app.app_id },
        "app_name": up.app_name,
        "has_secret": up_logged || !app.secret.is_empty(),
        "has_access_token": up_logged || !app.access_token.is_empty(),
        "redirect_uri": if up_logged && !up.redirect_uri.is_empty() { up.redirect_uri } else { app.redirect_uri }
    })))
}

async fn qc_app_set(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let mut app = load_qc_app(&st.db);
    if let Some(v) = body.get("app_id").and_then(|x| x.as_str()) { app.app_id = v.trim().to_string(); }
    if let Some(v) = body.get("secret").and_then(|x| x.as_str()) { if !v.is_empty() { app.secret = v.trim().to_string(); } }
    if let Some(v) = body.get("redirect_uri").and_then(|x| x.as_str()) { app.redirect_uri = v.trim().to_string(); }
    if let Some(v) = body.get("access_token").and_then(|x| x.as_str()) { if !v.is_empty() { app.access_token = v.trim().to_string(); } }
    if let Some(v) = body.get("refresh_token").and_then(|x| x.as_str()) { if !v.is_empty() { app.refresh_token = v.trim().to_string(); } }
    match serde_json::to_string(&app).and_then(|s| st.db.set_kv(KV_QC_APP, &s).map_err(|_| serde_json::Error::io(std::io::Error::new(std::io::ErrorKind::Other, "db")))) {
        Ok(()) => Json(api_ok(json!({ "configured": app.is_configured(), "app_id": app.app_id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_authorize_url(State(st): State<AppState>) -> impl IntoResponse {
    let mut up = load_upstream(&st.db);
    if up.is_logged_in() {
        match up.fetch_authorize_url().await {
            Ok(data) => {
                let _ = save_upstream(&st.db, &up);
                return Json(api_ok(data));
            }
            Err(e) => return Json(api_err(400, &e.to_string())),
        }
    }
    let app = load_qc_app(&st.db);
    match app.build_authorize_url("chuanliu_local_rust") {
        Ok(url) => Json(api_ok(json!({ "url": url }))),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn qc_sync_balance(State(st): State<AppState>) -> impl IntoResponse {
    let mut up = load_upstream(&st.db);
    if up.is_logged_in() {
        match up.sync_accounts_into_db(&st.db, true).await {
            Ok(res) => {
                let _ = save_upstream(&st.db, &up);
                return Json(api_ok(json!({
                    "mode": "upstream",
                    "synced": res["synced_accounts"],
                    "total": res["remote_total"],
                    "errors": []
                })));
            }
            Err(e) => return Json(api_err(500, &e.to_string())),
        }
    }
    let app = load_qc_app(&st.db);
    let accounts = st.db.list_accounts().unwrap_or_default();
    let mut synced = 0usize;
    let mut errors = Vec::new();
    for a in &accounts {
        match app.sync_advertiser_balance(&a.advertiser_id).await {
            Ok(bal) => {
                let _ = st.db.update_account_balance(&a.advertiser_id, bal);
                synced += 1;
            }
            Err(e) => errors.push(format!("{}: {}", a.advertiser_id, e)),
        }
    }
    Json(api_ok(json!({ "mode": "standalone", "synced": synced, "total": accounts.len(), "errors": errors })))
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

async fn qc_account_toggle(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<String>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    match st.db.toggle_account(&id, enabled) {
        Ok(ok) => Json(api_ok(json!({ "updated": ok, "enabled": enabled }))),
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

async fn qc_plan_groups_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_auto_plan_groups() {
        Ok(items) => Json(api_ok(json!({ "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_plan_groups_upsert(State(st): State<AppState>, Json(g): Json<AutoPlanGroup>) -> impl IntoResponse {
    match st.db.upsert_auto_plan_group(&g) {
        Ok(id) => Json(api_ok(json!({ "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_plan_groups_delete(State(st): State<AppState>, AxumPath(id): AxumPath<i64>) -> impl IntoResponse {
    match st.db.delete_auto_plan_group(id) {
        Ok(ok) => Json(api_ok(json!({ "deleted": ok }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_alerts_list(State(st): State<AppState>) -> impl IntoResponse {
    match st.db.list_alert_rules() {
        Ok(items) => Json(api_ok(json!({ "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_alerts_upsert(State(st): State<AppState>, Json(r): Json<AlertRule>) -> impl IntoResponse {
    match st.db.upsert_alert_rule(&r) {
        Ok(id) => Json(api_ok(json!({ "id": id }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_alerts_delete(State(st): State<AppState>, AxumPath(id): AxumPath<i64>) -> impl IntoResponse {
    match st.db.delete_alert_rule(id) {
        Ok(ok) => Json(api_ok(json!({ "deleted": ok }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn qc_alerts_toggle(
    State(st): State<AppState>,
    AxumPath(id): AxumPath<i64>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let enabled = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
    match st.db.toggle_alert_rule(id, enabled) {
        Ok(ok) => Json(api_ok(json!({ "updated": ok, "enabled": enabled }))),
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
        Ok(items) => Json(api_ok(json!({ "unread": items.iter().filter(|n| !n.is_read).count() }))),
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

// ---------- Local Studio & Douyin CDP Publisher Endpoints (Web-Callable DoubaoEXE) ----------
async fn studio_deps(State(st): State<AppState>) -> impl IntoResponse {
    let ff = st.cfg.resolve_ffmpeg();
    let fp = st.cfg.resolve_ffprobe();
    let caps = ff.as_deref().and_then(|p| probe_capabilities(p, fp.as_deref()).ok());
    let ocr = st.cfg.resolve_ocr_model();
    let chrome = find_chrome(Some(&st.cfg.chrome_path));
    let browser_name = chrome.as_deref().map(browser_display_name);
    Json(api_ok(json!({
        "ffmpeg": ff,
        "ffmpeg_capabilities": caps,
        "ocr_model": ocr,
        "chrome": chrome,
        "browser_name": browser_name,
        "output_dir": st.cfg.output_dir
    })))
}

async fn studio_textclean(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let input_path = PathBuf::from(str_field(&body, &["input", "path"]));
    if !input_path.exists() {
        return Json(api_err(400, "输入文件或文件夹不存在"));
    }
    let Some(model) = st.cfg.resolve_ocr_model() else {
        return Json(api_err(400, "未找到 ppocrv4_det.onnx 模型文件"));
    };
    let out_dir = opt_str(&body, &["output_dir"]).map(PathBuf::from);
    let opts = CleanOptions {
        max_side: st.cfg.compose.textclean_max_side,
        det_thresh: st.cfg.compose.textclean_det_thresh,
        box_thresh: st.cfg.compose.textclean_box_thresh,
        pad: body.get("pad").and_then(|v| v.as_i64()).unwrap_or(6) as i32,
        inplace: body.get("inplace").and_then(|v| v.as_bool()).unwrap_or(false),
        dry_run: body.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(false),
        suffix: "_clean".into(),
    };
    let res = tokio::task::spawn_blocking(move || -> Result<Value> {
        let cleaner = TextCleaner::new(model, opts)?;
        let list = if input_path.is_dir() {
            cleaner.clean_folder(&input_path, out_dir.as_deref())?
        } else {
            vec![cleaner.clean_image(&input_path, out_dir.as_deref())]
        };
        Ok(json!({ "count": list.len(), "results": list }))
    })
    .await;
    match res {
        Ok(Ok(v)) => Json(api_ok(v)),
        Ok(Err(e)) => Json(api_err(500, &e.to_string())),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn studio_p2v(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let Some(ff) = st.cfg.resolve_ffmpeg() else {
        return Json(api_err(400, "未找到 ffmpeg"));
    };
    let fp = st.cfg.resolve_ffprobe();
    let input = PathBuf::from(str_field(&body, &["input"]));
    let images = match collect_images_from(&input) {
        Ok(v) => v,
        Err(e) => return Json(api_err(400, &e.to_string())),
    };
    let output = opt_str(&body, &["output"])
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&st.cfg.output_dir).join(format!("p2v_{}.mp4", Utc::now().timestamp())));
    let opts = P2vOptions {
        images,
        output,
        width: st.cfg.compose.width,
        height: st.cfg.compose.height,
        fps: st.cfg.compose.fps,
        bitrate_kbps: st.cfg.compose.bitrate_kbps,
        seg_duration: body.get("seg_duration").and_then(|v| v.as_f64()).unwrap_or(2.8),
        collage: body.get("collage").and_then(|v| v.as_bool()).unwrap_or(false),
        collage_template: body.get("collage_template").and_then(|v| v.as_u64()).map(|x| x as u8),
        rounded_frame: body.get("rounded_frame").and_then(|v| v.as_bool()).unwrap_or(true),
        title: opt_str(&body, &["title"]),
        opening_video: opt_str(&body, &["opening_video"]).map(PathBuf::from),
        sticker_path: opt_str(&body, &["sticker_path"]).map(PathBuf::from),
        scenery_bg: opt_str(&body, &["scenery_bg"]).map(PathBuf::from),
        bgm_path: opt_str(&body, &["bgm_path"]).map(PathBuf::from),
        bgm_volume: st.cfg.compose.bgm_volume,
        seed: body.get("seed").and_then(|v| v.as_u64()).unwrap_or(42),
        ..Default::default()
    };
    let res = tokio::task::spawn_blocking(move || render_p2v(&ff, fp.as_deref(), &opts)).await;
    match res {
        Ok(Ok(r)) => Json(api_ok(r)),
        Ok(Err(e)) => Json(api_err(500, &e.to_string())),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn studio_mosaic(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let Some(ff) = st.cfg.resolve_ffmpeg() else {
        return Json(api_err(400, "未找到 ffmpeg"));
    };
    let fp = st.cfg.resolve_ffprobe();
    let input = PathBuf::from(str_field(&body, &["input"]));
    let images = match collect_images_from(&input) {
        Ok(v) => v,
        Err(e) => return Json(api_err(400, &e.to_string())),
    };
    let output = opt_str(&body, &["output"])
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(&st.cfg.output_dir).join(format!("mosaic_{}.mp4", Utc::now().timestamp())));
    let opts = MosaicOptions {
        images,
        output,
        layout: opt_str(&body, &["layout"]).unwrap_or_else(|| "auto".into()),
        width: st.cfg.compose.width,
        height: st.cfg.compose.height,
        fps: st.cfg.compose.fps,
        bitrate_kbps: st.cfg.compose.bitrate_kbps,
        scene_duration: body.get("scene_duration").and_then(|v| v.as_f64()).unwrap_or(3.0),
        title: opt_str(&body, &["title"]),
        selling_point: opt_str(&body, &["selling_point"]),
        bgm_path: opt_str(&body, &["bgm_path"]).map(PathBuf::from),
        bgm_volume: st.cfg.compose.bgm_volume,
    };
    let res = tokio::task::spawn_blocking(move || render_mosaic(&ff, fp.as_deref(), &opts)).await;
    match res {
        Ok(Ok(r)) => Json(api_ok(r)),
        Ok(Err(e)) => Json(api_err(500, &e.to_string())),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn studio_probe(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    if let Some(p) = opt_str(&body, &["path", "file"]) {
        let Some(ff) = st.cfg.resolve_ffmpeg() else {
            return Json(api_err(400, "未找到 ffmpeg"));
        };
        let fp = st.cfg.resolve_ffprobe();
        match probe_file(&ff, fp.as_deref(), Path::new(&p)) {
            Ok(rep) => return Json(api_ok(rep)),
            Err(e) => return Json(api_err(500, &e.to_string())),
        }
    }
    let rep = evaluate_compliance(
        num_field(&body, &["width"]) as u32,
        num_field(&body, &["height"]) as u32,
        num_field(&body, &["duration"]),
        num_field(&body, &["size_bytes"]) as u64,
    );
    Json(api_ok(rep))
}

async fn studio_publish_login(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let port = body.get("port").and_then(|v| v.as_u64()).unwrap_or(st.cfg.cdp_port as u64) as u16;
    let profile = opt_str(&body, &["profile"]).unwrap_or_else(|| "default".into());
    let dir = PathBuf::from(&st.cfg.data_dir).join("browser_profiles").join(profile);
    match open_login_browser(Some(&st.cfg.chrome_path), port, &dir).await {
        Ok(v) => Json(api_ok(v)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

#[derive(Deserialize)]
struct PortQuery {
    port: Option<u16>,
}

async fn studio_publish_login_status(State(st): State<AppState>, Query(q): Query<PortQuery>) -> impl IntoResponse {
    let port = q.port.unwrap_or(st.cfg.cdp_port);
    match check_login_status(port).await {
        Ok(v) => Json(api_ok(v)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn studio_publish_upload(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let video_path = PathBuf::from(str_field(&body, &["video_path", "video"]));
    let tags: Vec<String> = body
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .or_else(|| {
            body.get("tags")
                .and_then(|v| v.as_str())
                .map(|s| s.split(|c: char| c == ',' || c == ' ' || c == '，').map(|t| t.to_string()).collect())
        })
        .unwrap_or_default();
    let opts = UploadOptions {
        account_name: opt_str(&body, &["account_name", "account"]).unwrap_or_else(|| "default".into()),
        video_path,
        title: str_field(&body, &["title"]),
        tags,
        product_id: opt_str(&body, &["product_id"]),
        product_link: opt_str(&body, &["product_link"]),
        product_short_name: opt_str(&body, &["product_short_name"]),
        cover_path: opt_str(&body, &["cover_path"]).map(PathBuf::from),
        cdp_port: body.get("port").and_then(|v| v.as_u64()).unwrap_or(st.cfg.cdp_port as u64) as u16,
        auto_publish: body.get("auto_publish").and_then(|v| v.as_bool()).unwrap_or(false),
        ready_timeout_sec: 120,
        dry_run: body.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(true),
    };
    match upload_video(&st.db, &opts).await {
        Ok(r) => Json(api_ok(r)),
        Err(e) => Json(api_err(400, &e.to_string())),
    }
}

async fn studio_publish_quotas(State(st): State<AppState>) -> impl IntoResponse {
    match compute_quotas(&st.db) {
        Ok(items) => Json(api_ok(json!({ "items": items }))),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn studio_publish_plan(State(st): State<AppState>, Json(body): Json<Value>) -> impl IntoResponse {
    let dir = opt_str(&body, &["video_dir"]).unwrap_or_else(|| st.cfg.output_dir.clone());
    match build_round_robin_plan(&st.db, Path::new(&dir)) {
        Ok(plan) => Json(api_ok(plan)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

async fn studio_daemon_get(State(st): State<AppState>) -> impl IntoResponse {
    Json(api_ok(st.daemon.status()))
}

async fn studio_daemon_set(State(st): State<AppState>, Json(cfg): Json<DaemonConfig>) -> impl IntoResponse {
    Json(api_ok(st.daemon.update_config(cfg)))
}

async fn studio_daemon_tick(State(st): State<AppState>) -> impl IntoResponse {
    match st.daemon.tick(true).await {
        Ok(v) => Json(api_ok(v)),
        Err(e) => Json(api_err(500, &e.to_string())),
    }
}

fn collect_images_from(input: &Path) -> Result<Vec<PathBuf>> {
    if input.is_file() {
        return Ok(vec![input.to_path_buf()]);
    }
    if !input.is_dir() {
        anyhow::bail!("输入目录不存在: {}", input.display());
    }
    let mut imgs: Vec<PathBuf> = std::fs::read_dir(input)?
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|e| matches!(e.to_lowercase().as_str(), "jpg" | "jpeg" | "png" | "webp" | "bmp"))
                    .unwrap_or(false)
        })
        .collect();
    imgs.sort();
    if imgs.is_empty() {
        anyhow::bail!("目录内未找到图片文件");
    }
    Ok(imgs)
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
