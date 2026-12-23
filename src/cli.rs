use crate::blacklist::{check_influencers, scan_text};
use crate::cdp::client::find_chrome;
use crate::cdp::douyin::{check_login_status, open_login_browser, upload_video, UploadOptions};
use crate::cdp::scheduler::{build_round_robin_plan, compute_quotas};
use crate::config::AppConfig;
use crate::db::Database;
use crate::media::audio::{mix_bgm, AudioLayer};
use crate::media::mosaic::{render_mosaic, MosaicOptions};
use crate::media::p2v::{render_p2v, P2vOptions};
use crate::media::probe::{evaluate_compliance, probe_file};
use crate::media::probe_capabilities;
use crate::media::textclean::{CleanOptions, TextCleaner};
use crate::models::{ProductPoolItem, QianchuanAccount};
use crate::output::emit_ok;
use crate::qianchuan::importer::import_products_file;
use crate::qianchuan::roi::{calculate_roi, DEFAULT_PLATFORM_FEE};
use crate::qianchuan::rules::{evaluate_rules, rebuild_plan};
use crate::server;
use anyhow::{bail, Result};
use chrono::Utc;
use clap::{Parser, Subcommand};
use serde_json::json;
use std::path::{Path, PathBuf};

#[derive(Parser, Debug)]
#[command(
    name = "cli-anything-doubao",
    version,
    about = "Agent-native Rust CLI-Anything harness replicating DoubaoEXE + extension-2.9.19 + doubao-ai.cc/dashboard (zero license gating)"
)]
pub struct Cli {
    /// Emit strict JSON envelope { ok, command, data|error } on stdout
    #[arg(long, short = 'j', global = true)]
    pub json: bool,

    /// Custom config.json path
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,

    /// Custom SQLite data directory
    #[arg(long, global = true)]
    pub data_dir: Option<PathBuf>,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Configuration, paths, and runtime dependency checks
    Config {
        #[command(subcommand)]
        action: ConfigAction,
    },
    /// Analytics dashboard: overview, account PnL, hot product ranking, orders
    Dashboard {
        #[command(subcommand)]
        action: DashboardAction,
    },
    /// Product pool, my products, groups, Excel/CSV import, and push queue
    Product {
        #[command(subcommand)]
        action: ProductAction,
    },
    /// Blacklist & compliance engine (products, prohibited words, influencers)
    Blacklist {
        #[command(subcommand)]
        action: BlacklistAction,
    },
    /// Qianchuan ROI calculator, accounts, plans, 7 auto-rules, and plan rebuild
    Qianchuan {
        #[command(subcommand)]
        action: QianchuanAction,
    },
    /// Media studio: PP-OCRv4 textclean, P2V render, mosaic render, audio mix, compliance probe
    Media {
        #[command(subcommand)]
        action: MediaAction,
    },
    /// Douyin Creator CDP login, upload, quota check, and round-robin publish planner
    Publish {
        #[command(subcommand)]
        action: PublishAction,
    },
    /// Start embedded Axum REST API server & Web Dashboard UI
    Serve {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8765)]
        port: u16,
    },
}

#[derive(Subcommand, Debug)]
pub enum ConfigAction {
    Show,
    Init,
    Set { key: String, value: String },
    CheckDeps,
}

#[derive(Subcommand, Debug)]
pub enum DashboardAction {
    Overview {
        #[arg(long)]
        date_from: Option<String>,
        #[arg(long)]
        date_to: Option<String>,
        #[arg(long, default_value_t = 30)]
        days: i64,
    },
    Pnl {
        #[arg(long)]
        date_from: Option<String>,
        #[arg(long)]
        date_to: Option<String>,
        #[arg(long, default_value_t = 30)]
        days: i64,
    },
    Ranking {
        #[arg(long)]
        date_from: Option<String>,
        #[arg(long)]
        date_to: Option<String>,
        #[arg(long, default_value_t = 30)]
        days: i64,
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
    Orders {
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        source: Option<String>,
        #[arg(long)]
        keyword: Option<String>,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    SeedDemo,
}

#[derive(Subcommand, Debug)]
pub enum ProductAction {
    PoolList {
        #[arg(long)]
        keyword: Option<String>,
        #[arg(long)]
        category: Option<String>,
        #[arg(long)]
        min_commission: Option<f64>,
        #[arg(long, default_value_t = 1)]
        page: usize,
        #[arg(long, default_value_t = 30)]
        page_size: usize,
    },
    PoolAdd {
        product_id: String,
        #[arg(long, default_value = "")]
        name: String,
        #[arg(long, default_value_t = 0.0)]
        price: f64,
        #[arg(long, default_value_t = 0.2)]
        commission: f64,
        #[arg(long, default_value = "")]
        category: String,
        #[arg(long, default_value = "")]
        shop: String,
    },
    MineList {
        #[arg(long)]
        group_id: Option<i64>,
        #[arg(long)]
        keyword: Option<String>,
        #[arg(long)]
        push_status: Option<String>,
    },
    MineAdd {
        product_id: String,
        #[arg(long, default_value = "")]
        name: String,
        #[arg(long, default_value_t = 0.0)]
        price: f64,
        #[arg(long, default_value_t = 0.0)]
        commission: f64,
        #[arg(long)]
        group_id: Option<i64>,
        #[arg(long, default_value = "")]
        account: String,
    },
    MineRemove {
        product_id: String,
    },
    GroupList,
    GroupCreate {
        name: String,
        #[arg(long)]
        color: Option<String>,
    },
    Import {
        file: PathBuf,
        #[arg(long)]
        group_id: Option<i64>,
    },
    PushMark {
        #[arg(required = true)]
        product_ids: Vec<String>,
        #[arg(long, default_value = "queued")]
        status: String,
    },
    PushClaim {
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
}

#[derive(Subcommand, Debug)]
pub enum BlacklistAction {
    ProductList,
    ProductAdd {
        product_id: String,
        #[arg(long, default_value = "")]
        name: String,
        #[arg(long, default_value = "high")]
        level: String,
        #[arg(long, default_value = "")]
        reason: String,
    },
    WordList,
    WordAdd {
        word: String,
        #[arg(long, default_value = "绝对化用语")]
        category: String,
        #[arg(long, default_value = "high")]
        level: String,
        #[arg(long, default_value = "")]
        note: String,
    },
    WordScan {
        text: String,
    },
    InfluencerList,
    InfluencerAdd {
        #[arg(long, default_value = "")]
        name: String,
        #[arg(long, default_value = "")]
        account: String,
        #[arg(long, default_value = "high")]
        level: String,
        #[arg(long, default_value = "")]
        reason: String,
    },
    InfluencerCheck {
        #[arg(required = true)]
        names: Vec<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum QianchuanAction {
    Roi {
        #[arg(long)]
        commission: f64,
        #[arg(long, default_value_t = 15.0)]
        return_rate: f64,
        #[arg(long, default_value_t = 1.0)]
        multiplier: f64,
        #[arg(long)]
        price: Option<f64>,
        #[arg(long)]
        product_id: Option<String>,
        #[arg(long)]
        template: Option<String>,
    },
    Accounts,
    AccountAdd {
        advertiser_id: String,
        name: String,
        #[arg(long, default_value_t = 0.0)]
        balance: f64,
        #[arg(long, default_value_t = 500.0)]
        threshold: f64,
        #[arg(long, default_value_t = 10)]
        daily_limit: i64,
    },
    Plans {
        #[arg(long)]
        advertiser_id: Option<String>,
        #[arg(long)]
        only_spent: bool,
    },
    Rules,
    RuleSet {
        category: String,
        #[arg(long)]
        enabled: Option<bool>,
        #[arg(long)]
        dry_run: Option<bool>,
        #[arg(long)]
        config_json: Option<String>,
    },
    RuleEval {
        #[arg(long)]
        category: Option<String>,
        #[arg(long)]
        live: bool,
    },
    PlanRebuild {
        ad_id: String,
        #[arg(long, default_value_t = 10.0)]
        roi_drop: f64,
        #[arg(long)]
        template: Option<String>,
        #[arg(long)]
        live: bool,
    },
    Notifications {
        #[arg(long)]
        group: Option<String>,
        #[arg(long)]
        mark_read: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum MediaAction {
    Textclean {
        input: PathBuf,
        #[arg(long, short = 'o')]
        output_dir: Option<PathBuf>,
        #[arg(long)]
        model: Option<PathBuf>,
        #[arg(long)]
        inplace: bool,
        #[arg(long)]
        dry_run: bool,
        #[arg(long, default_value_t = 6)]
        pad: i32,
    },
    P2v {
        input: PathBuf,
        #[arg(long, short = 'o')]
        output: PathBuf,
        #[arg(long)]
        collage: bool,
        #[arg(long)]
        collage_template: Option<u8>,
        #[arg(long)]
        no_frame: bool,
        #[arg(long, default_value_t = 2.8)]
        seg_duration: f64,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        opening_video: Option<PathBuf>,
        #[arg(long)]
        sticker: Option<PathBuf>,
        #[arg(long)]
        scenery_bg: Option<PathBuf>,
        #[arg(long)]
        bgm: Option<PathBuf>,
        #[arg(long)]
        ambient: Option<PathBuf>,
        #[arg(long, default_value_t = 42)]
        seed: u64,
    },
    Mosaic {
        input: PathBuf,
        #[arg(long, short = 'o')]
        output: PathBuf,
        #[arg(long, default_value = "auto")]
        layout: String,
        #[arg(long, default_value_t = 3.0)]
        scene_duration: f64,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        selling_point: Option<String>,
        #[arg(long)]
        bgm: Option<PathBuf>,
    },
    MixAudio {
        video: PathBuf,
        #[arg(long, short = 'o')]
        output: PathBuf,
        #[arg(long)]
        bgm: Option<PathBuf>,
        #[arg(long, default_value_t = 0.35)]
        bgm_volume: f32,
        #[arg(long)]
        ambient: Option<PathBuf>,
        #[arg(long, default_value_t = 0.15)]
        ambient_volume: f32,
    },
    Probe {
        target: Option<PathBuf>,
        #[arg(long)]
        width: Option<u32>,
        #[arg(long)]
        height: Option<u32>,
        #[arg(long)]
        duration: Option<f64>,
        #[arg(long)]
        size_bytes: Option<u64>,
    },
}

#[derive(Subcommand, Debug)]
pub enum PublishAction {
    Login {
        #[arg(long)]
        port: Option<u16>,
        #[arg(long, default_value = "default")]
        profile: String,
    },
    LoginStatus {
        #[arg(long)]
        port: Option<u16>,
    },
    Upload {
        video: PathBuf,
        #[arg(long, default_value = "default")]
        account: String,
        #[arg(long, default_value = "")]
        title: String,
        #[arg(long)]
        tags: Vec<String>,
        #[arg(long)]
        product_id: Option<String>,
        #[arg(long)]
        product_link: Option<String>,
        #[arg(long)]
        product_short_name: Option<String>,
        #[arg(long)]
        cover: Option<PathBuf>,
        #[arg(long)]
        port: Option<u16>,
        #[arg(long)]
        auto_publish: bool,
        #[arg(long)]
        live: bool,
    },
    Quotas,
    Plan {
        video_dir: PathBuf,
    },
    Records {
        #[arg(long, default_value_t = 30)]
        limit: usize,
    },
}

pub async fn dispatch(cli: Cli) -> Result<()> {
    let (mut cfg, cfg_path) = AppConfig::load(cli.config.as_deref())?;
    cfg.ensure_dirs(cli.data_dir.as_deref())?;
    let db = Database::open(&cfg.db_path(cli.data_dir.as_deref()))?;
    let json_mode = cli.json;

    let cmd = match cli.command {
        Some(c) => c,
        None => {
            crate::repl::run_repl(cli.config, cli.data_dir, json_mode).await?;
            return Ok(());
        }
    };

    match cmd {
        Commands::Config { action } => match action {
            ConfigAction::Show => {
                let data = json!({ "config_path": cfg_path, "db_path": cfg.db_path(cli.data_dir.as_deref()), "config": cfg });
                emit_ok("config.show", &data, json_mode, |v| serde_json::to_string_pretty(v).unwrap());
            }
            ConfigAction::Init => {
                cfg.save(&cfg_path)?;
                let data = json!({ "initialized": true, "config_path": cfg_path, "db_path": cfg.db_path(cli.data_dir.as_deref()) });
                emit_ok("config.init", &data, json_mode, |v| format!("Initialized config at {}", v["config_path"]));
            }
            ConfigAction::Set { key, value } => {
                let parsed = cfg.set_dot_key(&key, &value)?;
                cfg.save(&cfg_path)?;
                let data = json!({ "key": key, "value": parsed, "config_path": cfg_path });
                emit_ok("config.set", &data, json_mode, |v| format!("Set {} = {}", v["key"], v["value"]));
            }
            ConfigAction::CheckDeps => {
                let ff = cfg.resolve_ffmpeg();
                let fp = cfg.resolve_ffprobe();
                let caps = ff.as_deref().and_then(|p| probe_capabilities(p, fp.as_deref()).ok());
                let ocr = cfg.resolve_ocr_model();
                let chrome = find_chrome(Some(&cfg.chrome_path));
                let data = json!({
                    "ffmpeg": ff,
                    "ffprobe": fp,
                    "ffmpeg_capabilities": caps,
                    "ocr_model": ocr,
                    "chrome": chrome
                });
                emit_ok("config.check-deps", &data, json_mode, |v| serde_json::to_string_pretty(v).unwrap());
            }
        },
        Commands::Dashboard { action } => match action {
            DashboardAction::Overview { date_from, date_to, days } => {
                let (from, to) = date_bounds(date_from, date_to, days);
                let ov = db.dashboard_overview(&from, &to)?;
                emit_ok("dashboard.overview", &ov, json_mode, |o| {
                    format!(
                        "Overview ({}..{}): NetComm=¥{:.2} | Spend=¥{:.2} | Profit=¥{:.2} | ValidOrders={} | ROI={:.2}",
                        o.date_from, o.date_to, o.net_commission, o.spend, o.profit, o.valid_orders, o.roi
                    )
                });
            }
            DashboardAction::Pnl { date_from, date_to, days } => {
                let (from, to) = date_bounds(date_from, date_to, days);
                let rows = db.account_pnl(&from, &to)?;
                emit_ok("dashboard.pnl", &rows, json_mode, |r| serde_json::to_string_pretty(r).unwrap());
            }
            DashboardAction::Ranking { date_from, date_to, days, limit } => {
                let (from, to) = date_bounds(date_from, date_to, days);
                let rows = db.product_ranking(&from, &to, limit)?;
                emit_ok("dashboard.ranking", &rows, json_mode, |r| serde_json::to_string_pretty(r).unwrap());
            }
            DashboardAction::Orders { status, source, keyword, limit } => {
                let rows = db.list_orders(None, None, status.as_deref(), source.as_deref(), keyword.as_deref(), limit)?;
                emit_ok("dashboard.orders", &rows, json_mode, |r| format!("{} orders found", r.len()));
            }
            DashboardAction::SeedDemo => {
                let res = db.seed_demo_data()?;
                emit_ok("dashboard.seed-demo", &res, json_mode, |v| format!("Seeded demo dataset: {}", v));
            }
        },
        Commands::Product { action } => match action {
            ProductAction::PoolList { keyword, category, min_commission, page, page_size } => {
                let (items, total) = db.list_pool(keyword.as_deref(), category.as_deref(), min_commission, page, page_size)?;
                let data = json!({ "total": total, "items": items });
                emit_ok("product.pool-list", &data, json_mode, |v| format!("Product pool total={}", v["total"]));
            }
            ProductAction::PoolAdd { product_id, name, price, commission, category, shop } => {
                let rate = if commission > 1.0 { commission / 100.0 } else { commission };
                let item = ProductPoolItem {
                    id: 0,
                    product_id: product_id.clone(),
                    promotion_id: None,
                    name,
                    main_image_url: String::new(),
                    white_image: String::new(),
                    detail_url: String::new(),
                    price,
                    regular_price: price,
                    month_sale: 0,
                    commission_rate: rate,
                    cos_fee: (price * rate * 100.0).round() / 100.0,
                    ad_cos_ratio: rate,
                    good_ratio: 0.0,
                    cooper_author_num: 0,
                    category1: category,
                    category2: String::new(),
                    category3: String::new(),
                    shop_name: shop,
                    shop_id: String::new(),
                    shop_score: 0.0,
                    channel_tags: vec![],
                    topics: vec![],
                    source: "cli".into(),
                    created_at: String::new(),
                    updated_at: String::new(),
                };
                let id = db.upsert_pool_item(&item)?;
                let data = json!({ "id": id, "product_id": product_id });
                emit_ok("product.pool-add", &data, json_mode, |v| format!("Upserted pool product id={}", v["id"]));
            }
            ProductAction::MineList { group_id, keyword, push_status } => {
                let (items, total) = db.list_my_products(group_id, keyword.as_deref(), push_status.as_deref(), 1, 100)?;
                let data = json!({ "total": total, "items": items });
                emit_ok("product.mine-list", &data, json_mode, |v| format!("My products total={}", v["total"]));
            }
            ProductAction::MineAdd { product_id, name, price, commission, group_id, account } => {
                let rate = if commission > 1.0 { commission / 100.0 } else { commission };
                let (id, inserted) = db.add_my_product(&product_id, &name, "", "", price, rate, group_id, &account, "cli")?;
                let data = json!({ "id": id, "product_id": product_id, "inserted": inserted });
                emit_ok("product.mine-add", &data, json_mode, |v| format!("My product {} (inserted={})", v["product_id"], v["inserted"]));
            }
            ProductAction::MineRemove { product_id } => {
                let removed = db.remove_my_product_by_ext_id(&product_id)?;
                let data = json!({ "product_id": product_id, "removed": removed });
                emit_ok("product.mine-remove", &data, json_mode, |v| format!("Removed={}", v["removed"]));
            }
            ProductAction::GroupList => {
                let groups = db.list_groups()?;
                emit_ok("product.group-list", &groups, json_mode, |g| format!("{} groups", g.len()));
            }
            ProductAction::GroupCreate { name, color } => {
                let g = db.create_group(&name, color.as_deref())?;
                emit_ok("product.group-create", &g, json_mode, |x| format!("Created group #{} '{}'", x.id, x.name));
            }
            ProductAction::Import { file, group_id } => {
                let summary = import_products_file(&db, &file, group_id)?;
                emit_ok("product.import", &summary, json_mode, |s| {
                    format!("Imported {}: inserted={}, skipped={}, invalid={}", s.file, s.inserted, s.skipped, s.invalid)
                });
            }
            ProductAction::PushMark { product_ids, status } => {
                let n = db.mark_push_status(&product_ids, &status)?;
                let data = json!({ "updated": n, "status": status });
                emit_ok("product.push-mark", &data, json_mode, |v| format!("Marked {} products -> {}", v["updated"], v["status"]));
            }
            ProductAction::PushClaim { limit } => {
                let items = db.claim_push_products(limit)?;
                let data = json!({ "claimed": items.len(), "items": items });
                emit_ok("product.push-claim", &data, json_mode, |v| format!("Claimed {} queued products", v["claimed"]));
            }
        },
        Commands::Blacklist { action } => match action {
            BlacklistAction::ProductList => {
                let items = db.list_blacklist_products(false)?;
                emit_ok("blacklist.product-list", &items, json_mode, |x| format!("{} blacklisted products", x.len()));
            }
            BlacklistAction::ProductAdd { product_id, name, level, reason } => {
                let id = db.add_blacklist_product(&product_id, &name, &level, &reason)?;
                let data = json!({ "id": id, "product_id": product_id });
                emit_ok("blacklist.product-add", &data, json_mode, |v| format!("Blacklisted product {}", v["product_id"]));
            }
            BlacklistAction::WordList => {
                let items = db.list_blacklist_words(false)?;
                emit_ok("blacklist.word-list", &items, json_mode, |x| format!("{} prohibited words", x.len()));
            }
            BlacklistAction::WordAdd { word, category, level, note } => {
                let id = db.add_blacklist_word(&word, &category, &level, &note)?;
                let data = json!({ "id": id, "word": word });
                emit_ok("blacklist.word-add", &data, json_mode, |v| format!("Added word '{}'", v["word"]));
            }
            BlacklistAction::WordScan { text } => {
                let rep = scan_text(&db, &text)?;
                emit_ok("blacklist.word-scan", &rep, json_mode, |r| {
                    if r.clean { "PASS: no prohibited words found".into() } else { format!("BLOCKED: {} hits", r.hit_count) }
                });
            }
            BlacklistAction::InfluencerList => {
                let items = db.list_blacklist_influencers(false)?;
                emit_ok("blacklist.influencer-list", &items, json_mode, |x| format!("{} blacklisted influencers", x.len()));
            }
            BlacklistAction::InfluencerAdd { name, account, level, reason } => {
                let id = db.add_blacklist_influencer(&name, &account, &level, &reason)?;
                let data = json!({ "id": id, "name": name, "account": account });
                emit_ok("blacklist.influencer-add", &data, json_mode, |v| format!("Added influencer id={}", v["id"]));
            }
            BlacklistAction::InfluencerCheck { names } => {
                let rep = check_influencers(&db, &names)?;
                emit_ok("blacklist.influencer-check", &rep, json_mode, |r| {
                    format!("Checked {}, banned={}", r.checked, r.banned.len())
                });
            }
        },
        Commands::Qianchuan { action } => match action {
            QianchuanAction::Roi { commission, return_rate, multiplier, price, product_id, template } => {
                let res = calculate_roi(
                    commission,
                    return_rate,
                    multiplier,
                    DEFAULT_PLATFORM_FEE,
                    price,
                    product_id.as_deref(),
                    template.as_deref(),
                )?;
                emit_ok("qianchuan.roi", &res, json_mode, |r| {
                    format!("BaseROI={:.2} | TargetROI={:.2} | PlanName={}", r.base_roi, r.target_roi, r.rendered_plan_name)
                });
            }
            QianchuanAction::Accounts => {
                let items = db.list_accounts()?;
                emit_ok("qianchuan.accounts", &items, json_mode, |x| format!("{} accounts", x.len()));
            }
            QianchuanAction::AccountAdd { advertiser_id, name, balance, threshold, daily_limit } => {
                let id = db.upsert_account(&QianchuanAccount {
                    id: 0,
                    advertiser_id: advertiser_id.clone(),
                    name: name.clone(),
                    company: String::new(),
                    douyin_id: String::new(),
                    auth_status: "authorized".into(),
                    balance,
                    balance_threshold: threshold,
                    enabled: true,
                    daily_publish_limit: daily_limit,
                    today_published: 0,
                    paused: false,
                    risk_block_until: None,
                    token_expires_at: None,
                    updated_at: String::new(),
                })?;
                let data = json!({ "id": id, "advertiser_id": advertiser_id, "name": name });
                emit_ok("qianchuan.account-add", &data, json_mode, |v| format!("Upserted account {}", v["name"]));
            }
            QianchuanAction::Plans { advertiser_id, only_spent } => {
                let items = db.list_plans(advertiser_id.as_deref(), None, only_spent)?;
                emit_ok("qianchuan.plans", &items, json_mode, |x| format!("{} plans", x.len()));
            }
            QianchuanAction::Rules => {
                let items = db.list_auto_rules()?;
                emit_ok("qianchuan.rules", &items, json_mode, |x| format!("{} auto rules", x.len()));
            }
            QianchuanAction::RuleSet { category, enabled, dry_run, config_json } => {
                let patch = match config_json {
                    Some(s) => Some(serde_json::from_str(&s)?),
                    None => None,
                };
                let rule = db.update_auto_rule(&category, enabled, dry_run, patch)?;
                emit_ok("qianchuan.rule-set", &rule, json_mode, |r| {
                    format!("Rule '{}' updated (enabled={}, dry_run={})", r.category, r.enabled, r.dry_run)
                });
            }
            QianchuanAction::RuleEval { category, live } => {
                let summary = evaluate_rules(&db, category.as_deref(), Some(!live))?;
                emit_ok("qianchuan.rule-eval", &summary, json_mode, |s| {
                    format!("Evaluated {} rules on {} plans: triggered={} (dry_run={})", s.evaluated_rules, s.evaluated_plans, s.triggered_count, s.dry_run)
                });
            }
            QianchuanAction::PlanRebuild { ad_id, roi_drop, template, live } => {
                let res = rebuild_plan(&db, &ad_id, roi_drop, template.as_deref(), !live)?;
                emit_ok("qianchuan.plan-rebuild", &res, json_mode, |v| {
                    format!("Rebuild {} -> {} (new ROI={}, dry_run={})", v["old_ad_id"], v["new_ad_id"], v["new_roi"], v["dry_run"])
                });
            }
            QianchuanAction::Notifications { group, mark_read } => {
                if mark_read {
                    let n = db.mark_notifications_read(None)?;
                    let data = json!({ "marked_read": n });
                    emit_ok("qianchuan.notifications", &data, json_mode, |v| format!("Marked {} notifications read", v["marked_read"]));
                } else {
                    let items = db.list_notifications(group.as_deref(), 50)?;
                    emit_ok("qianchuan.notifications", &items, json_mode, |x| format!("{} notifications", x.len()));
                }
            }
        },
        Commands::Media { action } => match action {
            MediaAction::Textclean { input, output_dir, model, inplace, dry_run, pad } => {
                let model_path = model
                    .or_else(|| cfg.resolve_ocr_model())
                    .ok_or_else(|| anyhow::anyhow!("ppocrv4_det.onnx not found. Pass --model or set TEXTCLEAN_MODEL."))?;
                let cleaner = TextCleaner::new(
                    model_path,
                    CleanOptions {
                        max_side: cfg.compose.textclean_max_side,
                        det_thresh: cfg.compose.textclean_det_thresh,
                        box_thresh: cfg.compose.textclean_box_thresh,
                        pad,
                        inplace,
                        dry_run,
                        suffix: "_clean".into(),
                    },
                )?;
                let results = if input.is_dir() {
                    cleaner.clean_folder(&input, output_dir.as_deref())?
                } else {
                    vec![cleaner.clean_image(&input, output_dir.as_deref())]
                };
                emit_ok("media.textclean", &results, json_mode, |rs| {
                    format!("Processed {} image(s), cleaned={}", rs.len(), rs.iter().filter(|r| r.status == "cleaned").count())
                });
            }
            MediaAction::P2v { input, output, collage, collage_template, no_frame, seg_duration, title, opening_video, sticker, scenery_bg, bgm, ambient, seed } => {
                let ff = cfg.resolve_ffmpeg().ok_or_else(|| anyhow::anyhow!("ffmpeg not found"))?;
                let fp = cfg.resolve_ffprobe();
                let images = collect_images(&input)?;
                let opts = P2vOptions {
                    images,
                    output,
                    width: cfg.compose.width,
                    height: cfg.compose.height,
                    fps: cfg.compose.fps,
                    bitrate_kbps: cfg.compose.bitrate_kbps,
                    seg_duration,
                    collage,
                    collage_template,
                    rounded_frame: !no_frame,
                    title,
                    opening_video,
                    sticker_path: sticker,
                    scenery_bg,
                    bgm_path: bgm,
                    bgm_volume: cfg.compose.bgm_volume,
                    ambient_path: ambient,
                    ambient_volume: cfg.compose.ambient_volume,
                    seed,
                    ..Default::default()
                };
                let res = render_p2v(&ff, fp.as_deref(), &opts)?;
                emit_ok("media.p2v", &res, json_mode, |r| {
                    format!("Rendered P2V -> {} ({:.1}s, encoder={}, xfade={})", r.output, r.total_duration_sec, r.encoder, r.used_xfade)
                });
            }
            MediaAction::Mosaic { input, output, layout, scene_duration, title, selling_point, bgm } => {
                let ff = cfg.resolve_ffmpeg().ok_or_else(|| anyhow::anyhow!("ffmpeg not found"))?;
                let fp = cfg.resolve_ffprobe();
                let images = collect_images(&input)?;
                let opts = MosaicOptions {
                    images,
                    output,
                    layout,
                    width: cfg.compose.width,
                    height: cfg.compose.height,
                    fps: cfg.compose.fps,
                    bitrate_kbps: cfg.compose.bitrate_kbps,
                    scene_duration,
                    title,
                    selling_point,
                    bgm_path: bgm,
                    bgm_volume: cfg.compose.bgm_volume,
                };
                let res = render_mosaic(&ff, fp.as_deref(), &opts)?;
                emit_ok("media.mosaic", &res, json_mode, |r| {
                    format!("Rendered Mosaic ({}) -> {} ({} scenes)", r.layout, r.output, r.scenes)
                });
            }
            MediaAction::MixAudio { video, output, bgm, bgm_volume, ambient, ambient_volume } => {
                let ff = cfg.resolve_ffmpeg().ok_or_else(|| anyhow::anyhow!("ffmpeg not found"))?;
                let fp = cfg.resolve_ffprobe();
                let b = bgm.map(|p| AudioLayer { path: p, volume: bgm_volume });
                let a = ambient.map(|p| AudioLayer { path: p, volume: ambient_volume });
                let res = mix_bgm(&ff, fp.as_deref(), &video, &output, b.as_ref(), a.as_ref())?;
                emit_ok("media.mix-audio", &res, json_mode, |r| format!("Mixed {} layers -> {}", r.layers_mixed, r.output_path));
            }
            MediaAction::Probe { target, width, height, duration, size_bytes } => {
                let rep = if let Some(file) = target {
                    let ff = cfg.resolve_ffmpeg().ok_or_else(|| anyhow::anyhow!("ffmpeg not found"))?;
                    let fp = cfg.resolve_ffprobe();
                    probe_file(&ff, fp.as_deref(), &file)?
                } else {
                    evaluate_compliance(
                        width.unwrap_or(0),
                        height.unwrap_or(0),
                        duration.unwrap_or(0.0),
                        size_bytes.unwrap_or(0),
                    )
                };
                emit_ok("media.probe", &rep, json_mode, |r| {
                    format!("Compliance={} ({}x{}, {:.1}s) {}", r.state, r.width, r.height, r.duration_sec, r.reason)
                });
            }
        },
        Commands::Publish { action } => match action {
            PublishAction::Login { port, profile } => {
                let p = port.unwrap_or(cfg.cdp_port);
                let prof_dir = PathBuf::from(&cfg.data_dir).join("browser_profiles").join(profile);
                let res = open_login_browser(Some(&cfg.chrome_path), p, &prof_dir).await?;
                emit_ok("publish.login", &res, json_mode, |v| format!("Login browser ready: {}", v));
            }
            PublishAction::LoginStatus { port } => {
                let p = port.unwrap_or(cfg.cdp_port);
                let res = check_login_status(p).await?;
                emit_ok("publish.login-status", &res, json_mode, |v| format!("Logged in={}", v["logged_in"]));
            }
            PublishAction::Upload { video, account, title, tags, product_id, product_link, product_short_name, cover, port, auto_publish, live } => {
                let opts = UploadOptions {
                    account_name: account,
                    video_path: video,
                    title,
                    tags,
                    product_id,
                    product_link,
                    product_short_name,
                    cover_path: cover,
                    cdp_port: port.unwrap_or(cfg.cdp_port),
                    auto_publish,
                    ready_timeout_sec: 120,
                    dry_run: !live,
                };
                let res = upload_video(&db, &opts).await?;
                emit_ok("publish.upload", &res, json_mode, |r| format!("{} (dry_run={})", r.message, r.dry_run));
            }
            PublishAction::Quotas => {
                let quotas = compute_quotas(&db)?;
                emit_ok("publish.quotas", &quotas, json_mode, |q| format!("{} accounts tracked", q.len()));
            }
            PublishAction::Plan { video_dir } => {
                let plan = build_round_robin_plan(&db, &video_dir)?;
                emit_ok("publish.plan", &plan, json_mode, |p| {
                    format!(
                        "Eligible accounts={}, remaining quota={}, pending videos={}, assigned={}",
                        p.eligible_accounts, p.total_daily_remaining, p.pending_videos, p.assignments.len()
                    )
                });
            }
            PublishAction::Records { limit } => {
                let recs = db.list_publish_records(limit)?;
                emit_ok("publish.records", &recs, json_mode, |r| format!("{} publish records", r.len()));
            }
        },
        Commands::Serve { host, port } => {
            server::serve(cfg, db, &host, port).await?;
        }
    }
    Ok(())
}

fn date_bounds(from: Option<String>, to: Option<String>, days: i64) -> (String, String) {
    let today = Utc::now().date_naive();
    let d_to = to.unwrap_or_else(|| today.format("%Y-%m-%d").to_string());
    let d_from = from.unwrap_or_else(|| {
        (today - chrono::Duration::days((days - 1).max(0)))
            .format("%Y-%m-%d")
            .to_string()
    });
    (d_from, d_to)
}

fn collect_images(input: &Path) -> Result<Vec<PathBuf>> {
    if input.is_file() {
        return Ok(vec![input.to_path_buf()]);
    }
    if !input.is_dir() {
        bail!("Input path not found: {}", input.display());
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
        bail!("No supported images found in {}", input.display());
    }
    Ok(imgs)
}
