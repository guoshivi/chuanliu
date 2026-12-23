use cli_anything_doubao::blacklist::{check_influencers, is_product_banned, scan_text};
use cli_anything_doubao::cdp::douyin::clean_tags;
use cli_anything_doubao::cdp::scheduler::build_round_robin_plan;
use cli_anything_doubao::config::AppConfig;
use cli_anything_doubao::db::Database;
use cli_anything_doubao::media::mosaic::{render_mosaic, MosaicOptions};
use cli_anything_doubao::media::p2v::{collage_template_cells, render_p2v, P2vOptions};
use cli_anything_doubao::qianchuan::openapi::QianchuanAppConfig;
use cli_anything_doubao::media::probe::{evaluate_compliance, probe_file};
use cli_anything_doubao::media::textclean::{
    connected_boxes, inpaint_boxes, to_image_boxes, CleanOptions, TextBox, TextCleaner,
};
use cli_anything_doubao::qianchuan::importer::import_products_file;
use cli_anything_doubao::qianchuan::roi::{calculate_roi, DEFAULT_PLATFORM_FEE};
use cli_anything_doubao::qianchuan::rules::{evaluate_rules, rebuild_plan};
use cli_anything_doubao::server::{build_router, AppState};
use image::{Rgb, RgbImage};
use std::fs;
use tempfile::tempdir;

#[test]
fn test_roi_formula_and_plan_naming() {
    // Commission 25%, platform fee 10%, return rate 15%, multiplier 1.0
    // Base ROI = 1 / (0.25 * 0.90 * 0.85) = 5.228758 -> 5.23
    let r = calculate_roi(
        25.0,
        15.0,
        1.0,
        DEFAULT_PLATFORM_FEE,
        Some(100.0),
        Some("3701001001001"),
        Some("{日期10.24}(佣{佣金率}%--保本{结算保本ROI})-{商品ID}"),
    )
    .unwrap();
    assert!((r.base_roi - 5.23).abs() < 0.01);
    assert!((r.target_roi - 5.23).abs() < 0.01);
    assert_eq!(r.net_commission_per_order, Some(22.5));
    assert!(r.rendered_plan_name.contains("佣25%--保本5.23"));
    assert!(r.rendered_plan_name.contains("3701001001001"));
}

#[test]
fn test_video_compliance_probe_rules() {
    // Valid 9:16 1080x1920, 15s, 8MB (~4266 kbps)
    let ok = evaluate_compliance(1080, 1920, 15.0, 8 * 1024 * 1024);
    assert!(ok.ok);
    assert_eq!(ok.state, "ok");

    // Low resolution 540x960 -> bad
    let low = evaluate_compliance(540, 960, 15.0, 8 * 1024 * 1024);
    assert!(!low.ok);
    assert_eq!(low.state, "bad");

    // Bad ratio 1080x1080 (1:1) -> bad
    let sq = evaluate_compliance(1080, 1080, 15.0, 8 * 1024 * 1024);
    assert!(!sq.ok);

    // Too short 3.0s -> bad
    let short = evaluate_compliance(1080, 1920, 3.0, 4 * 1024 * 1024);
    assert!(!short.ok);

    // Millisecond duration normalization (15000ms -> 15.0s)
    let ms = evaluate_compliance(1080, 1920, 15000.0, 8 * 1024 * 1024);
    assert!(ms.ok);
    assert!((ms.duration_sec - 15.0).abs() < 0.01);

    // Low bitrate (< 700kbps) -> bad
    let low_br = evaluate_compliance(1080, 1920, 60.0, 500_000);
    assert!(!low_br.ok);
}

#[test]
fn test_blacklist_and_compliance_engine() {
    let db = Database::open_in_memory().unwrap();
    db.add_blacklist_product("999000111222", "违规测试品", "high", "假冒").unwrap();
    assert!(is_product_banned(&db, "999000111222").unwrap());
    assert!(!is_product_banned(&db, "111222333444").unwrap());

    let rep = scan_text(&db, "本产品全网最低价，保证根治所有问题").unwrap();
    assert!(!rep.clean);
    assert!(rep.hit_count >= 2);

    let clean = scan_text(&db, "夏日透气冰丝防晒衣，轻薄舒适").unwrap();
    assert!(clean.clean);

    db.add_blacklist_influencer("高危达人老王", "dy_bad_01", "high", "退货率异常").unwrap();
    let inf = check_influencers(
        &db,
        &[
            "高危达人老王（小号）".into(),
            "正常带货达人小李".into(),
        ],
    )
    .unwrap();
    assert_eq!(inf.banned.len(), 1);
    assert_eq!(inf.banned[0].input, "高危达人老王（小号）");
}

#[test]
fn test_db_dashboard_rules_rebuild_and_csv_import() {
    let db = Database::open_in_memory().unwrap();
    db.seed_demo_data().unwrap();

    // Dashboard analytics
    let ov = db.dashboard_overview("2020-01-01", "2030-12-31").unwrap();
    assert_eq!(ov.valid_orders, 4);
    assert_eq!(ov.refund_orders, 1);
    assert!(ov.spend > 400.0);

    let pnl = db.account_pnl("2020-01-01", "2030-12-31").unwrap();
    assert_eq!(pnl.len(), 2);

    let rank = db.product_ranking("2020-01-01", "2030-12-31", 10).unwrap();
    assert!(!rank.is_empty());

    // Enable loss_stop & evaluate (plan 790001002 has spend=185, actual_roi=0.86 < 1.2)
    db.update_auto_rule("loss_stop", Some(true), Some(false), None).unwrap();
    let eval = evaluate_rules(&db, Some("loss_stop"), Some(false)).unwrap();
    assert_eq!(eval.triggered_count, 1);
    assert_eq!(eval.actions[0].ad_id, "790001002");

    // Verify plan status paused
    let plans = db.list_plans(None, None, false).unwrap();
    let stopped = plans.iter().find(|p| p.ad_id == "790001002").unwrap();
    assert_eq!(stopped.status, "paused");

    // Plan rebuild (plan 790001001, ROI drop 10%)
    let rb = rebuild_plan(&db, "790001001", 10.0, None, false).unwrap();
    assert_eq!(rb["old_ad_id"], "790001001");
    assert!(rb["new_roi"].as_f64().unwrap() < 5.23);

    // CSV import
    let tmp = tempdir().unwrap();
    let csv_path = tmp.path().join("import.csv");
    fs::write(
        &csv_path,
        "商品ID,千川账户名,商品名,价格,佣金率\n3709998887771,主力账户A,测试导入品1,59.9,20%\n3709998887772,测品账户B,测试导入品2,89.0,0.30\n",
    )
    .unwrap();
    let imp = import_products_file(&db, &csv_path, None).unwrap();
    assert_eq!(imp.inserted, 2);

    // Push queue mark -> claim
    let marked = db
        .mark_push_status(&["3709998887771".into()], "queued")
        .unwrap();
    assert_eq!(marked, 1);
    let claimed = db.claim_push_products(10).unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].ext_product_id, "3709998887771");
}

#[test]
fn test_textclean_algorithms_and_inpaint() {
    // 64x64 synthetic binary mask with a 10x6 positive text block
    let (w, h) = (64usize, 64usize);
    let mut mask = vec![false; w * h];
    let mut prob = vec![0.05f32; w * h];
    for y in 20..26 {
        for x in 16..26 {
            mask[y * w + x] = true;
            prob[y * w + x] = 0.92;
        }
    }
    let raw = connected_boxes(&mask, w, h);
    assert_eq!(raw.len(), 1);
    let boxes = to_image_boxes(&raw, &prob, w, h, 128, 128, 0.5);
    assert_eq!(boxes.len(), 1);

    // Test 8-neighbor diffusion inpainting fills a white box inside a uniform blue image
    let mut img = RgbImage::from_pixel(80, 80, Rgb([30, 100, 200]));
    for y in 30..40 {
        for x in 30..50 {
            img.put_pixel(x, y, Rgb([255, 255, 255]));
        }
    }
    inpaint_boxes(&mut img, &[TextBox::new(30, 30, 49, 39)], 2);
    let center = img.get_pixel(40, 35);
    assert!((center[0] as i32 - 30).abs() <= 2);
    assert!((center[1] as i32 - 100).abs() <= 2);
    assert!((center[2] as i32 - 200).abs() <= 2);

    // If ppocrv4_det.onnx is installed locally, run a real ONNX forward pass!
    let cfg = AppConfig::default();
    if let Some(model_path) = cfg.resolve_ocr_model() {
        let tmp = tempdir().unwrap();
        let img_path = tmp.path().join("sample.png");
        img.save(&img_path).unwrap();
        let cleaner = TextCleaner::new(model_path, CleanOptions { dry_run: true, ..Default::default() }).unwrap();
        let res = cleaner.clean_image(&img_path, None);
        assert_eq!(res.status, "dry_run");
    }
}

#[test]
fn test_tag_cleaning_and_round_robin_planner() {
    let tags = clean_tags(&[
        "#好物 推荐".into(),
        "性价比".into(),
        "性价比".into(),
        "tag3".into(),
        "tag4".into(),
        "tag5".into(),
        "tag6_dropped".into(),
    ]);
    assert_eq!(tags.len(), 5);
    assert_eq!(tags[0], "好物推荐");

    let db = Database::open_in_memory().unwrap();
    db.seed_demo_data().unwrap();
    let tmp = tempdir().unwrap();
    for i in 1..=3 {
        fs::write(tmp.path().join(format!("370100100100{}_v1.mp4", i)), b"fake-mp4").unwrap();
    }
    let plan = build_round_robin_plan(&db, tmp.path()).unwrap();
    assert_eq!(plan.eligible_accounts, 2);
    assert_eq!(plan.assignments.len(), 3);
    assert_ne!(plan.assignments[0].advertiser_id, plan.assignments[1].advertiser_id);
}

#[test]
fn test_ffmpeg_p2v_and_mosaic_e2e() {
    let cfg = AppConfig::default();
    let Some(ffmpeg) = cfg.resolve_ffmpeg() else {
        eprintln!("Skipping FFmpeg E2E test: ffmpeg not available");
        return;
    };
    let ffprobe = cfg.resolve_ffprobe();
    let tmp = tempdir().unwrap();

    // Generate 2 synthetic textured product images (high visual entropy so bitrate meets Qianchuan >= 700kbps)
    let img1 = tmp.path().join("p1.png");
    let img2 = tmp.path().join("p2.png");
    let mut im1 = RgbImage::new(600, 800);
    let mut im2 = RgbImage::new(600, 800);
    let mut s: u32 = 1234567;
    for y in 0..800 {
        for x in 0..600 {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            let n = (s >> 24) as u8;
            im1.put_pixel(x, y, Rgb([n, ((x + y) % 255) as u8, 255 - n]));
            im2.put_pixel(x, y, Rgb([255 - n, n, ((x * 3 + y) % 255) as u8]));
        }
    }
    im1.save(&img1).unwrap();
    im2.save(&img2).unwrap();

    // Render P2V
    let p2v_out = tmp.path().join("p2v_test.mp4");
    let p2v_res = render_p2v(
        &ffmpeg,
        ffprobe.as_deref(),
        &P2vOptions {
            images: vec![img1.clone(), img2.clone()],
            output: p2v_out.clone(),
            width: 720,
            height: 1280,
            fps: 24,
            bitrate_kbps: 2000,
            seg_duration: 2.5,
            transition_duration: 0.3,
            rounded_frame: false,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(p2v_out.is_file());
    assert!(fs::metadata(&p2v_out).unwrap().len() > 10_000);
    assert_eq!(p2v_res.segments.len(), 2);

    // Probe rendered video with Qianchuan compliance prober
    let probe = probe_file(&ffmpeg, ffprobe.as_deref(), &p2v_out).unwrap();
    assert_eq!(probe.width, 720);
    assert_eq!(probe.height, 1280);
    assert!(probe.ok, "Expected rendered 720x1280 video to pass compliance: {:?}", probe);

    // Render Mosaic (two_rows)
    let mos_out = tmp.path().join("mosaic_test.mp4");
    let mos_res = render_mosaic(
        &ffmpeg,
        ffprobe.as_deref(),
        &MosaicOptions {
            images: vec![img1, img2],
            output: mos_out.clone(),
            layout: "two_rows".into(),
            width: 720,
            height: 1280,
            fps: 24,
            bitrate_kbps: 2000,
            scene_duration: 2.0,
            ..Default::default()
        },
    )
    .unwrap();
    assert!(mos_out.is_file());
    assert_eq!(mos_res.layout, "two_rows");
}

#[tokio::test]
async fn test_axum_http_api_e2e() {
    let db = Database::open_in_memory().unwrap();
    let cfg = AppConfig::default();
    let app = build_router(AppState::new(db, cfg));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{}", addr);

    // 1. Health
    let h: serde_json::Value = client.get(format!("{}/health", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(h["code"], 0);
    assert_eq!(h["app"], "cli-anything-doubao");

    // 2. Seed demo data
    let s: serde_json::Value = client.post(format!("{}/api/v1/demo/seed", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(s["code"], 0);

    // 3. Dashboard overview
    let ov: serde_json::Value = client.get(format!("{}/api/v1/dashboard/overview", base)).send().await.unwrap().json().await.unwrap();
    assert_eq!(ov["code"], 0);
    assert_eq!(ov["data"]["valid_orders"], 4);

    // 4. Extension compatibility: mine/batch + materials/check + roi/calc
    let mb: serde_json::Value = client
        .post(format!("{}/api/v1/products/mine/batch", base))
        .json(&serde_json::json!({
            "source": "doubao-extension",
            "items": [{ "productId": "3705556667771", "productName": "扩展推送商品", "price": 69.0, "cosRatio": 0.28 }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mb["data"]["inserted"], 1);

    let chk: serde_json::Value = client
        .post(format!("{}/api/v1/editor/materials/check", base))
        .json(&serde_json::json!({
            "items": [
                { "vid": "74001", "width": 1080, "height": 1920, "duration": 12.0, "sizeBytes": 5000000 },
                { "vid": "74002", "width": 540, "height": 960, "duration": 12.0, "sizeBytes": 5000000 }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(chk["data"]["items"][0]["ok"], true);
    assert_eq!(chk["data"]["items"][1]["ok"], false);

    let roi: serde_json::Value = client
        .post(format!("{}/api/v1/roi/calc", base))
        .json(&serde_json::json!({ "commission_rate": 25, "return_rate_pct": 15, "multiplier": 1.0 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(roi["data"]["base_roi"], 5.23);

    // 5. Extension compass ext-category + Studio deps + Daemon status + OpenAPI app config
    let cat: serde_json::Value = client
        .get(format!("{}/api/v1/products/ext-category/3701001001001", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cat["data"]["category"], "家用电器");

    let deps: serde_json::Value = client
        .get(format!("{}/api/v1/studio/deps", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(deps["code"], 0);

    let dm: serde_json::Value = client
        .get(format!("{}/api/v1/studio/publish/daemon", base))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dm["data"]["config"]["mode"], "round_robin");
}

#[test]
fn test_p2v_all_9_collage_templates_and_qc_openapi_url() {
    for tpl in 1..=9u8 {
        let cells = collage_template_cells(tpl, 960, 14);
        assert!(!cells.is_empty(), "template {} must have cells", tpl);
        for (x, y, w, h) in cells {
            assert!(w > 0 && h > 0 && x + w <= 960 && y + h <= 960);
        }
    }

    let app = QianchuanAppConfig {
        app_id: "1788888888".into(),
        secret: "secret_demo".into(),
        redirect_uri: "http://127.0.0.1:8765/callback".into(),
        ..Default::default()
    };
    let url = app.build_authorize_url("st1").unwrap();
    assert!(url.contains("open.oceanengine.com/audit/oauth.html"));
    assert!(url.contains("app_id=1788888888"));
}
