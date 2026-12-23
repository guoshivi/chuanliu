use crate::models::*;
use anyhow::{Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("Failed to open SQLite database: {}", path.display()))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.init_schema()?;
        Ok(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
        };
        db.init_schema()?;
        Ok(db)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS product_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                color TEXT NOT NULL DEFAULT '#4F46E5',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS product_pool (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id TEXT NOT NULL UNIQUE,
                promotion_id TEXT,
                name TEXT NOT NULL DEFAULT '',
                main_image_url TEXT NOT NULL DEFAULT '',
                white_image TEXT NOT NULL DEFAULT '',
                detail_url TEXT NOT NULL DEFAULT '',
                price REAL NOT NULL DEFAULT 0,
                regular_price REAL NOT NULL DEFAULT 0,
                month_sale INTEGER NOT NULL DEFAULT 0,
                commission_rate REAL NOT NULL DEFAULT 0,
                cos_fee REAL NOT NULL DEFAULT 0,
                ad_cos_ratio REAL NOT NULL DEFAULT 0,
                good_ratio REAL NOT NULL DEFAULT 0,
                cooper_author_num INTEGER NOT NULL DEFAULT 0,
                category1 TEXT NOT NULL DEFAULT '',
                category2 TEXT NOT NULL DEFAULT '',
                category3 TEXT NOT NULL DEFAULT '',
                shop_name TEXT NOT NULL DEFAULT '',
                shop_id TEXT NOT NULL DEFAULT '',
                shop_score REAL NOT NULL DEFAULT 0,
                channel_tags TEXT NOT NULL DEFAULT '[]',
                topics TEXT NOT NULL DEFAULT '[]',
                source TEXT NOT NULL DEFAULT 'cli',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS my_products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ext_product_id TEXT NOT NULL UNIQUE,
                product_name TEXT NOT NULL DEFAULT '',
                main_image_url TEXT NOT NULL DEFAULT '',
                detail_url TEXT NOT NULL DEFAULT '',
                price REAL NOT NULL DEFAULT 0,
                commission_rate REAL NOT NULL DEFAULT 0,
                group_id INTEGER REFERENCES product_groups(id) ON DELETE SET NULL,
                target_roi REAL,
                push_status TEXT NOT NULL DEFAULT 'idle',
                assigned_account TEXT NOT NULL DEFAULT '',
                compose_count INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'cli',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS product_videos (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id TEXT NOT NULL,
                vid TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                cover TEXT NOT NULL DEFAULT '',
                author TEXT NOT NULL DEFAULT '',
                publish_time INTEGER NOT NULL DEFAULT 0,
                video_url TEXT NOT NULL DEFAULT '',
                hd_url TEXT NOT NULL DEFAULT '',
                share_url TEXT NOT NULL DEFAULT '',
                duration_sec REAL NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                width INTEGER NOT NULL DEFAULT 0,
                height INTEGER NOT NULL DEFAULT 0,
                compliance_status TEXT NOT NULL DEFAULT 'unknown',
                compliance_reason TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE(product_id, vid)
            );

            CREATE TABLE IF NOT EXISTS materials (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id TEXT NOT NULL DEFAULT '',
                vid TEXT NOT NULL DEFAULT '',
                url TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                cover TEXT NOT NULL DEFAULT '',
                duration_sec REAL NOT NULL DEFAULT 0,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                width INTEGER NOT NULL DEFAULT 0,
                height INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'active',
                reject_reason TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                UNIQUE(product_id, url)
            );

            CREATE TABLE IF NOT EXISTS blacklist_products (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                product_id TEXT NOT NULL UNIQUE,
                product_name TEXT NOT NULL DEFAULT '',
                level TEXT NOT NULL DEFAULT 'high',
                reason TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'mine',
                enabled INTEGER NOT NULL DEFAULT 1,
                hidden INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS blacklist_words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT NOT NULL UNIQUE,
                category TEXT NOT NULL DEFAULT '绝对化用语',
                level TEXT NOT NULL DEFAULT 'high',
                note TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'mine',
                enabled INTEGER NOT NULL DEFAULT 1,
                hidden INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS blacklist_influencers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL DEFAULT '',
                account TEXT NOT NULL DEFAULT '',
                level TEXT NOT NULL DEFAULT 'high',
                reason TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'mine',
                enabled INTEGER NOT NULL DEFAULT 1,
                hidden INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                UNIQUE(name, account)
            );

            CREATE TABLE IF NOT EXISTS qianchuan_accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                advertiser_id TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                company TEXT NOT NULL DEFAULT '',
                douyin_id TEXT NOT NULL DEFAULT '',
                auth_status TEXT NOT NULL DEFAULT 'authorized',
                balance REAL NOT NULL DEFAULT 0,
                balance_threshold REAL NOT NULL DEFAULT 500,
                enabled INTEGER NOT NULL DEFAULT 1,
                daily_publish_limit INTEGER NOT NULL DEFAULT 10,
                today_published INTEGER NOT NULL DEFAULT 0,
                paused INTEGER NOT NULL DEFAULT 0,
                risk_block_until TEXT,
                token_expires_at TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS qianchuan_plans (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ad_id TEXT NOT NULL UNIQUE,
                advertiser_id TEXT NOT NULL,
                account_name TEXT NOT NULL DEFAULT '',
                product_id TEXT NOT NULL DEFAULT '',
                product_name TEXT NOT NULL DEFAULT '',
                plan_name TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'delivering',
                delivery_mode TEXT NOT NULL DEFAULT 'standard',
                budget REAL NOT NULL DEFAULT 300,
                target_roi REAL NOT NULL DEFAULT 0,
                spend REAL NOT NULL DEFAULT 0,
                gmv REAL NOT NULL DEFAULT 0,
                orders INTEGER NOT NULL DEFAULT 0,
                commission REAL NOT NULL DEFAULT 0,
                actual_roi REAL NOT NULL DEFAULT 0,
                zero_spend_hours REAL NOT NULL DEFAULT 0,
                material_ids TEXT NOT NULL DEFAULT '[]',
                date TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_no TEXT NOT NULL UNIQUE,
                advertiser_id TEXT NOT NULL DEFAULT '',
                account_name TEXT NOT NULL DEFAULT '',
                author_name TEXT NOT NULL DEFAULT '',
                product_id TEXT NOT NULL,
                product_name TEXT NOT NULL DEFAULT '',
                source_type TEXT NOT NULL DEFAULT 'video',
                status TEXT NOT NULL DEFAULT 'paid',
                pay_amount REAL NOT NULL DEFAULT 0,
                commission_rate REAL NOT NULL DEFAULT 0,
                commission REAL NOT NULL DEFAULT 0,
                tech_fee REAL NOT NULL DEFAULT 0,
                net_commission REAL NOT NULL DEFAULT 0,
                paid_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS auto_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 0,
                dry_run INTEGER NOT NULL DEFAULT 1,
                account_scope TEXT NOT NULL DEFAULT '[]',
                config_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS rule_actions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                rule_id INTEGER NOT NULL DEFAULT 0,
                category TEXT NOT NULL,
                advertiser_id TEXT NOT NULL DEFAULT '',
                ad_id TEXT NOT NULL DEFAULT '',
                action TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                dry_run INTEGER NOT NULL DEFAULT 1,
                result TEXT NOT NULL DEFAULT 'ok',
                detail_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS alert_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                rule_type TEXT NOT NULL,
                level TEXT NOT NULL DEFAULT 'warning',
                window TEXT NOT NULL DEFAULT 'today',
                silence_minutes INTEGER NOT NULL DEFAULT 30,
                enabled INTEGER NOT NULL DEFAULT 1,
                params_json TEXT NOT NULL DEFAULT '{}',
                hit_count INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                group_name TEXT NOT NULL DEFAULT 'plan',
                level TEXT NOT NULL DEFAULT 'info',
                title TEXT NOT NULL,
                body TEXT NOT NULL DEFAULT '',
                is_read INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS publish_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_name TEXT NOT NULL,
                douyin_id TEXT NOT NULL DEFAULT '',
                product_id TEXT NOT NULL DEFAULT '',
                video_path TEXT NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                tags TEXT NOT NULL DEFAULT '[]',
                aweme_id TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'success',
                error_msg TEXT NOT NULL DEFAULT '',
                published_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS daily_stats (
                day TEXT NOT NULL,
                product_id TEXT NOT NULL,
                product_name TEXT NOT NULL DEFAULT '',
                materials INTEGER NOT NULL DEFAULT 0,
                downloads INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL,
                PRIMARY KEY(day, product_id)
            );

            CREATE TABLE IF NOT EXISTS auto_plan_groups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                account_ids TEXT NOT NULL DEFAULT '[]',
                roi_multiplier REAL NOT NULL DEFAULT 1.0,
                return_rate_pct REAL NOT NULL DEFAULT 15.0,
                wait_minutes INTEGER NOT NULL DEFAULT 15,
                check_interval_min INTEGER NOT NULL DEFAULT 5,
                timeout_min INTEGER NOT NULL DEFAULT 120,
                target_materials INTEGER NOT NULL DEFAULT 10,
                reuse_public_materials TEXT NOT NULL DEFAULT 'follow',
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS library_assets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                name TEXT NOT NULL,
                file_path TEXT NOT NULL DEFAULT '',
                tags TEXT NOT NULL DEFAULT '[]',
                meta_json TEXT NOT NULL DEFAULT '{}',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS kv_settings (
                key TEXT PRIMARY KEY,
                val TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            "#,
        )?;

        // Seed default 7 Qianchuan auto-rule categories if empty
        let now = now_iso();
        let default_rules: Vec<(&str, &str, Value)> = vec![
            (
                "loss_stop",
                "亏损关停",
                json!({
                    "max_roi": 1.2,
                    "min_spend": 100.0,
                    "action": "pause_and_notify",
                    "daily_limit_per_plan": 2,
                    "next_day_reopen": true,
                    "reopen_time": "08:00",
                    "monitor_start_hour": 0,
                    "monitor_end_hour": 24
                }),
            ),
            (
                "auto_delete",
                "自动删计划",
                json!({
                    "zero_spend_hours": 6.0,
                    "zero_order_spend": 150.0,
                    "action": "pause"
                }),
            ),
            (
                "budget_add",
                "自动加预算",
                json!({
                    "min_roi": 2.5,
                    "budget_usage_ratio": 0.8,
                    "add_amount": 300.0,
                    "max_daily_budget": 3000.0
                }),
            ),
            (
                "cost_query",
                "成本监控",
                json!({
                    "max_cpa_ratio": 1.3,
                    "min_spend": 80.0
                }),
            ),
            (
                "material_clean",
                "低效素材清理",
                json!({
                    "zero_order_spend": 120.0,
                    "remove_rejected": true
                }),
            ),
            (
                "plan_rebuild",
                "爆品计划重建",
                json!({
                    "roi_drop_pct": 10.0,
                    "max_materials": 20,
                    "name_template": "{日期10.24}(佣{佣金率}%--保本{结算保本ROI})"
                }),
            ),
            (
                "jian_plan",
                "自动建计划",
                json!({
                    "default_budget": 300.0,
                    "target_materials": 10,
                    "reuse_public_materials": true
                }),
            ),
        ];
        for (cat, name, cfg) in default_rules {
            conn.execute(
                "INSERT OR IGNORE INTO auto_rules (category, name, enabled, dry_run, account_scope, config_json, updated_at) VALUES (?1, ?2, 0, 1, '[]', ?3, ?4)",
                params![cat, name, cfg.to_string(), &now],
            )?;
        }

        // Seed built-in compliance blacklist words if empty
        let word_count: i64 = conn.query_row("SELECT COUNT(*) FROM blacklist_words", [], |r| r.get(0))?;
        if word_count == 0 {
            let defaults = [
                ("全网最低", "价格欺诈", "high"),
                ("第一品牌", "绝对化用语", "high"),
                ("国家级", "绝对化用语", "high"),
                ("根治", "医疗承诺", "high"),
                ("特效药", "医疗承诺", "high"),
                ("100%有效", "虚假宣传", "high"),
                ("0元购", "虚假宣传", "medium"),
                ("国家级专利", "绝对化用语", "medium"),
                ("永久有效", "虚假宣传", "medium"),
            ];
            for (w, cat, lvl) in defaults {
                conn.execute(
                    "INSERT OR IGNORE INTO blacklist_words (word, category, level, note, source, enabled, hidden, created_at) VALUES (?1, ?2, ?3, '内置基础合规词', 'base', 1, 0, ?4)",
                    params![w, cat, lvl, &now],
                )?;
            }
        }
        Ok(())
    }

    // ---------- Product Groups ----------
    pub fn list_groups(&self) -> Result<Vec<ProductGroup>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT g.id, g.name, g.color, g.created_at, COUNT(m.id) AS cnt
             FROM product_groups g
             LEFT JOIN my_products m ON m.group_id = g.id
             GROUP BY g.id ORDER BY g.id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ProductGroup {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                created_at: r.get(3)?,
                product_count: r.get(4)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn create_group(&self, name: &str, color: Option<&str>) -> Result<ProductGroup> {
        let now = now_iso();
        let col = color.unwrap_or("#4F46E5");
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO product_groups (name, color, created_at) VALUES (?1, ?2, ?3)",
            params![name.trim(), col, &now],
        )?;
        let id = conn.last_insert_rowid();
        Ok(ProductGroup {
            id,
            name: name.trim().to_string(),
            color: col.to_string(),
            product_count: 0,
            created_at: now,
        })
    }

    // ---------- Product Pool ----------
    pub fn upsert_pool_item(&self, item: &ProductPoolItem) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let channel_json = serde_json::to_string(&item.channel_tags)?;
        let topics_json = serde_json::to_string(&item.topics)?;
        conn.execute(
            r#"
            INSERT INTO product_pool (
                product_id, promotion_id, name, main_image_url, white_image, detail_url,
                price, regular_price, month_sale, commission_rate, cos_fee, ad_cos_ratio,
                good_ratio, cooper_author_num, category1, category2, category3,
                shop_name, shop_id, shop_score, channel_tags, topics, source, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25)
            ON CONFLICT(product_id) DO UPDATE SET
                promotion_id = COALESCE(excluded.promotion_id, product_pool.promotion_id),
                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE product_pool.name END,
                main_image_url = CASE WHEN excluded.main_image_url != '' THEN excluded.main_image_url ELSE product_pool.main_image_url END,
                white_image = CASE WHEN excluded.white_image != '' THEN excluded.white_image ELSE product_pool.white_image END,
                detail_url = CASE WHEN excluded.detail_url != '' THEN excluded.detail_url ELSE product_pool.detail_url END,
                price = CASE WHEN excluded.price > 0 THEN excluded.price ELSE product_pool.price END,
                regular_price = CASE WHEN excluded.regular_price > 0 THEN excluded.regular_price ELSE product_pool.regular_price END,
                month_sale = CASE WHEN excluded.month_sale > 0 THEN excluded.month_sale ELSE product_pool.month_sale END,
                commission_rate = CASE WHEN excluded.commission_rate > 0 THEN excluded.commission_rate ELSE product_pool.commission_rate END,
                cos_fee = CASE WHEN excluded.cos_fee > 0 THEN excluded.cos_fee ELSE product_pool.cos_fee END,
                ad_cos_ratio = CASE WHEN excluded.ad_cos_ratio > 0 THEN excluded.ad_cos_ratio ELSE product_pool.ad_cos_ratio END,
                good_ratio = CASE WHEN excluded.good_ratio > 0 THEN excluded.good_ratio ELSE product_pool.good_ratio END,
                cooper_author_num = CASE WHEN excluded.cooper_author_num > 0 THEN excluded.cooper_author_num ELSE product_pool.cooper_author_num END,
                category1 = CASE WHEN excluded.category1 != '' THEN excluded.category1 ELSE product_pool.category1 END,
                category2 = CASE WHEN excluded.category2 != '' THEN excluded.category2 ELSE product_pool.category2 END,
                category3 = CASE WHEN excluded.category3 != '' THEN excluded.category3 ELSE product_pool.category3 END,
                shop_name = CASE WHEN excluded.shop_name != '' THEN excluded.shop_name ELSE product_pool.shop_name END,
                shop_id = CASE WHEN excluded.shop_id != '' THEN excluded.shop_id ELSE product_pool.shop_id END,
                shop_score = CASE WHEN excluded.shop_score > 0 THEN excluded.shop_score ELSE product_pool.shop_score END,
                channel_tags = CASE WHEN excluded.channel_tags != '[]' THEN excluded.channel_tags ELSE product_pool.channel_tags END,
                topics = CASE WHEN excluded.topics != '[]' THEN excluded.topics ELSE product_pool.topics END,
                updated_at = excluded.updated_at
            "#,
            params![
                item.product_id,
                item.promotion_id,
                item.name,
                item.main_image_url,
                item.white_image,
                item.detail_url,
                item.price,
                item.regular_price,
                item.month_sale,
                item.commission_rate,
                item.cos_fee,
                item.ad_cos_ratio,
                item.good_ratio,
                item.cooper_author_num,
                item.category1,
                item.category2,
                item.category3,
                item.shop_name,
                item.shop_id,
                item.shop_score,
                channel_json,
                topics_json,
                item.source,
                &now,
                &now
            ],
        )?;
        let id: i64 = conn.query_row(
            "SELECT id FROM product_pool WHERE product_id = ?1",
            params![item.product_id],
            |r| r.get(0),
        )?;
        Ok(id)
    }

    pub fn list_pool(
        &self,
        keyword: Option<&str>,
        category: Option<&str>,
        min_commission: Option<f64>,
        page: usize,
        page_size: usize,
    ) -> Result<(Vec<ProductPoolItem>, i64)> {
        let conn = self.conn.lock().unwrap();
        let mut where_clauses = vec!["1=1".to_string()];
        let mut bind_vals: Vec<String> = Vec::new();
        if let Some(kw) = keyword.filter(|s| !s.trim().is_empty()) {
            where_clauses.push("(product_id LIKE ? OR name LIKE ? OR shop_name LIKE ?)".to_string());
            let pat = format!("%{}%", kw.trim());
            bind_vals.push(pat.clone());
            bind_vals.push(pat.clone());
            bind_vals.push(pat);
        }
        if let Some(cat) = category.filter(|s| !s.trim().is_empty()) {
            where_clauses.push("category1 = ?".to_string());
            bind_vals.push(cat.trim().to_string());
        }
        if let Some(mc) = min_commission {
            where_clauses.push(format!("commission_rate >= {}", mc));
        }
        let where_sql = where_clauses.join(" AND ");
        let count_sql = format!("SELECT COUNT(*) FROM product_pool WHERE {}", where_sql);
        let total: i64 = conn.query_row(
            &count_sql,
            rusqlite::params_from_iter(bind_vals.iter()),
            |r| r.get(0),
        )?;

        let offset = page.saturating_sub(1) * page_size;
        let query_sql = format!(
            "SELECT id, product_id, promotion_id, name, main_image_url, white_image, detail_url,
                    price, regular_price, month_sale, commission_rate, cos_fee, ad_cos_ratio,
                    good_ratio, cooper_author_num, category1, category2, category3,
                    shop_name, shop_id, shop_score, channel_tags, topics, source, created_at, updated_at
             FROM product_pool WHERE {} ORDER BY updated_at DESC LIMIT {} OFFSET {}",
            where_sql, page_size, offset
        );
        let mut stmt = conn.prepare(&query_sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), |r| {
            let ct: String = r.get(21)?;
            let tp: String = r.get(22)?;
            Ok(ProductPoolItem {
                id: r.get(0)?,
                product_id: r.get(1)?,
                promotion_id: r.get(2)?,
                name: r.get(3)?,
                main_image_url: r.get(4)?,
                white_image: r.get(5)?,
                detail_url: r.get(6)?,
                price: r.get(7)?,
                regular_price: r.get(8)?,
                month_sale: r.get(9)?,
                commission_rate: r.get(10)?,
                cos_fee: r.get(11)?,
                ad_cos_ratio: r.get(12)?,
                good_ratio: r.get(13)?,
                cooper_author_num: r.get(14)?,
                category1: r.get(15)?,
                category2: r.get(16)?,
                category3: r.get(17)?,
                shop_name: r.get(18)?,
                shop_id: r.get(19)?,
                shop_score: r.get(20)?,
                channel_tags: serde_json::from_str(&ct).unwrap_or_default(),
                topics: serde_json::from_str(&tp).unwrap_or_default(),
                source: r.get(23)?,
                created_at: r.get(24)?,
                updated_at: r.get(25)?,
            })
        })?;
        Ok((rows.collect::<std::result::Result<Vec<_>, _>>()?, total))
    }

    pub fn get_pool_by_product_id(&self, product_id: &str) -> Result<Option<ProductPoolItem>> {
        let (items, _) = self.list_pool(Some(product_id), None, None, 1, 20)?;
        Ok(items.into_iter().find(|p| p.product_id == product_id))
    }

    pub fn set_product_topics(&self, product_id: &str, topics: &[String]) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let json = serde_json::to_string(topics)?;
        conn.execute(
            "UPDATE product_pool SET topics = ?1, updated_at = ?2 WHERE product_id = ?3",
            params![json, now_iso(), product_id],
        )?;
        Ok(())
    }

    // ---------- My Products ----------
    pub fn add_my_product(
        &self,
        ext_product_id: &str,
        product_name: &str,
        main_image_url: &str,
        detail_url: &str,
        price: f64,
        commission_rate: f64,
        group_id: Option<i64>,
        assigned_account: &str,
        source: &str,
    ) -> Result<(i64, bool)> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let existing: Option<i64> = conn
            .query_row(
                "SELECT id FROM my_products WHERE ext_product_id = ?1",
                params![ext_product_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = existing {
            if let Some(gid) = group_id {
                conn.execute(
                    "UPDATE my_products SET group_id = ?1, updated_at = ?2 WHERE id = ?3",
                    params![gid, &now, id],
                )?;
            }
            if !assigned_account.is_empty() {
                conn.execute(
                    "UPDATE my_products SET assigned_account = ?1, updated_at = ?2 WHERE id = ?3",
                    params![assigned_account, &now, id],
                )?;
            }
            return Ok((id, false));
        }
        conn.execute(
            "INSERT INTO my_products (ext_product_id, product_name, main_image_url, detail_url, price, commission_rate, group_id, assigned_account, source, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                ext_product_id,
                product_name,
                main_image_url,
                detail_url,
                price,
                commission_rate,
                group_id,
                assigned_account,
                source,
                &now,
                &now
            ],
        )?;
        Ok((conn.last_insert_rowid(), true))
    }

    pub fn list_my_products(
        &self,
        group_id: Option<i64>,
        keyword: Option<&str>,
        push_status: Option<&str>,
        page: usize,
        page_size: usize,
    ) -> Result<(Vec<MyProduct>, i64)> {
        let conn = self.conn.lock().unwrap();
        let mut where_clauses = vec!["1=1".to_string()];
        if let Some(gid) = group_id {
            where_clauses.push(format!("m.group_id = {}", gid));
        }
        let mut binds: Vec<String> = Vec::new();
        if let Some(kw) = keyword.filter(|s| !s.trim().is_empty()) {
            where_clauses.push("(m.ext_product_id LIKE ? OR m.product_name LIKE ?)".to_string());
            let pat = format!("%{}%", kw.trim());
            binds.push(pat.clone());
            binds.push(pat);
        }
        if let Some(ps) = push_status.filter(|s| !s.trim().is_empty()) {
            where_clauses.push("m.push_status = ?".to_string());
            binds.push(ps.to_string());
        }
        let where_sql = where_clauses.join(" AND ");
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM my_products m WHERE {}", where_sql),
            rusqlite::params_from_iter(binds.iter()),
            |r| r.get(0),
        )?;
        let offset = page.saturating_sub(1) * page_size;
        let sql = format!(
            "SELECT m.id, m.ext_product_id, m.product_name, m.main_image_url, m.detail_url,
                    m.price, m.commission_rate, m.group_id, g.name, m.target_roi, m.push_status,
                    m.assigned_account, m.compose_count,
                    (SELECT COUNT(*) FROM materials mat WHERE mat.product_id = m.ext_product_id AND mat.status = 'active') AS mat_cnt,
                    m.source, m.created_at, m.updated_at
             FROM my_products m
             LEFT JOIN product_groups g ON g.id = m.group_id
             WHERE {} ORDER BY m.updated_at DESC LIMIT {} OFFSET {}",
            where_sql, page_size, offset
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(binds.iter()), |r| {
            Ok(MyProduct {
                id: r.get(0)?,
                ext_product_id: r.get(1)?,
                product_name: r.get(2)?,
                main_image_url: r.get(3)?,
                detail_url: r.get(4)?,
                price: r.get(5)?,
                commission_rate: r.get(6)?,
                group_id: r.get(7)?,
                group_name: r.get(8)?,
                target_roi: r.get(9)?,
                push_status: r.get(10)?,
                assigned_account: r.get(11)?,
                compose_count: r.get(12)?,
                material_count: r.get(13)?,
                source: r.get(14)?,
                created_at: r.get(15)?,
                updated_at: r.get(16)?,
            })
        })?;
        Ok((rows.collect::<std::result::Result<Vec<_>, _>>()?, total))
    }

    pub fn check_picked(&self, product_ids: &[String]) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut picked = Vec::new();
        let mut stmt = conn.prepare("SELECT ext_product_id FROM my_products WHERE ext_product_id = ?1")?;
        for pid in product_ids {
            if stmt.query_row(params![pid], |r| r.get::<_, String>(0)).optional()?.is_some() {
                picked.push(pid.clone());
            }
        }
        Ok(picked)
    }

    pub fn remove_my_product_by_id(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM my_products WHERE id = ?1", params![id])? > 0)
    }

    pub fn remove_my_product_by_ext_id(&self, ext_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM my_products WHERE ext_product_id = ?1", params![ext_id])? > 0)
    }

    pub fn update_my_product_roi(&self, id: i64, roi: Option<f64>) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE my_products SET target_roi = ?1, updated_at = ?2 WHERE id = ?3",
            params![roi, now_iso(), id],
        )? > 0)
    }

    pub fn mark_push_status(&self, ext_ids: &[String], status: &str) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let now = now_iso();
        let mut n = 0;
        for id in ext_ids {
            n += conn.execute(
                "UPDATE my_products SET push_status = ?1, updated_at = ?2 WHERE ext_product_id = ?3",
                params![status, &now, id],
            )?;
        }
        Ok(n)
    }

    pub fn claim_push_products(&self, limit: usize) -> Result<Vec<MyProduct>> {
        let (items, _) = self.list_my_products(None, None, Some("queued"), 1, limit)?;
        let ids: Vec<String> = items.iter().map(|i| i.ext_product_id.clone()).collect();
        self.mark_push_status(&ids, "claimed")?;
        Ok(items)
    }

    pub fn bump_compose_count(&self, ext_product_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE my_products SET compose_count = compose_count + 1, updated_at = ?1 WHERE ext_product_id = ?2",
            params![now_iso(), ext_product_id],
        )?;
        Ok(())
    }

    // ---------- Videos & Materials ----------
    pub fn upsert_product_video(&self, v: &ProductVideo) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO product_videos (
                product_id, vid, title, cover, author, publish_time,
                video_url, hd_url, share_url, duration_sec, size_bytes,
                width, height, compliance_status, compliance_reason, created_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
            ON CONFLICT(product_id, vid) DO UPDATE SET
                title = CASE WHEN excluded.title != '' THEN excluded.title ELSE product_videos.title END,
                cover = CASE WHEN excluded.cover != '' THEN excluded.cover ELSE product_videos.cover END,
                author = CASE WHEN excluded.author != '' THEN excluded.author ELSE product_videos.author END,
                video_url = CASE WHEN excluded.video_url != '' THEN excluded.video_url ELSE product_videos.video_url END,
                hd_url = CASE WHEN excluded.hd_url != '' THEN excluded.hd_url ELSE product_videos.hd_url END,
                share_url = CASE WHEN excluded.share_url != '' THEN excluded.share_url ELSE product_videos.share_url END,
                duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE product_videos.duration_sec END,
                size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE product_videos.size_bytes END,
                width = CASE WHEN excluded.width > 0 THEN excluded.width ELSE product_videos.width END,
                height = CASE WHEN excluded.height > 0 THEN excluded.height ELSE product_videos.height END,
                compliance_status = CASE WHEN excluded.compliance_status != 'unknown' THEN excluded.compliance_status ELSE product_videos.compliance_status END,
                compliance_reason = CASE WHEN excluded.compliance_reason != '' THEN excluded.compliance_reason ELSE product_videos.compliance_reason END
            "#,
            params![
                v.product_id,
                v.vid,
                v.title,
                v.cover,
                v.author,
                v.publish_time,
                v.video_url,
                v.hd_url,
                v.share_url,
                v.duration_sec,
                v.size_bytes as i64,
                v.width as i64,
                v.height as i64,
                v.compliance_status,
                v.compliance_reason,
                &now
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_product_videos(&self, product_id: &str, limit: usize) -> Result<Vec<ProductVideo>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, product_id, vid, title, cover, author, publish_time, video_url, hd_url,
                    share_url, duration_sec, size_bytes, width, height, compliance_status, compliance_reason, created_at
             FROM product_videos WHERE product_id = ?1 ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![product_id, limit as i64], |r| {
            Ok(ProductVideo {
                id: r.get(0)?,
                product_id: r.get(1)?,
                vid: r.get(2)?,
                title: r.get(3)?,
                cover: r.get(4)?,
                author: r.get(5)?,
                publish_time: r.get(6)?,
                video_url: r.get(7)?,
                hd_url: r.get(8)?,
                share_url: r.get(9)?,
                duration_sec: r.get(10)?,
                size_bytes: r.get::<_, i64>(11)? as u64,
                width: r.get::<_, i64>(12)? as u32,
                height: r.get::<_, i64>(13)? as u32,
                compliance_status: r.get(14)?,
                compliance_reason: r.get(15)?,
                created_at: r.get(16)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn add_material(&self, m: &MaterialItem) -> Result<(i64, bool)> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let existing: Option<i64> = conn
            .query_row(
                "SELECT id FROM materials WHERE product_id = ?1 AND url = ?2",
                params![m.product_id, m.url],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = existing {
            return Ok((id, false));
        }
        conn.execute(
            "INSERT INTO materials (product_id, vid, url, title, cover, duration_sec, size_bytes, width, height, status, reject_reason, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                m.product_id,
                m.vid,
                m.url,
                m.title,
                m.cover,
                m.duration_sec,
                m.size_bytes as i64,
                m.width as i64,
                m.height as i64,
                m.status,
                m.reject_reason,
                &now
            ],
        )?;
        Ok((conn.last_insert_rowid(), true))
    }

    pub fn list_materials(&self, product_id: Option<&str>, limit: usize) -> Result<Vec<MaterialItem>> {
        let conn = self.conn.lock().unwrap();
        let (sql, bind_pid): (&str, Option<String>) = if let Some(pid) = product_id.filter(|s| !s.is_empty()) {
            (
                "SELECT id, product_id, vid, url, title, cover, duration_sec, size_bytes, width, height, status, reject_reason, created_at
                 FROM materials WHERE product_id = ?1 ORDER BY id DESC LIMIT ?2",
                Some(pid.to_string()),
            )
        } else {
            (
                "SELECT id, product_id, vid, url, title, cover, duration_sec, size_bytes, width, height, status, reject_reason, created_at
                 FROM materials ORDER BY id DESC LIMIT ?1",
                None,
            )
        };
        let mut stmt = conn.prepare(sql)?;
        let mapper = |r: &rusqlite::Row| -> rusqlite::Result<MaterialItem> {
            Ok(MaterialItem {
                id: r.get(0)?,
                product_id: r.get(1)?,
                vid: r.get(2)?,
                url: r.get(3)?,
                title: r.get(4)?,
                cover: r.get(5)?,
                duration_sec: r.get(6)?,
                size_bytes: r.get::<_, i64>(7)? as u64,
                width: r.get::<_, i64>(8)? as u32,
                height: r.get::<_, i64>(9)? as u32,
                status: r.get(10)?,
                reject_reason: r.get(11)?,
                created_at: r.get(12)?,
            })
        };
        let rows = if let Some(pid) = bind_pid {
            stmt.query_map(params![pid, limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            stmt.query_map(params![limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    // ---------- Blacklists ----------
    pub fn add_blacklist_product(&self, product_id: &str, product_name: &str, level: &str, reason: &str) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO blacklist_products (product_id, product_name, level, reason, source, enabled, hidden, created_at)
             VALUES (?1,?2,?3,?4,'mine',1,0,?5)
             ON CONFLICT(product_id) DO UPDATE SET product_name=excluded.product_name, level=excluded.level, reason=excluded.reason, enabled=1",
            params![product_id, product_name, level, reason, &now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_blacklist_products(&self, only_enabled: bool) -> Result<Vec<BlacklistProduct>> {
        let conn = self.conn.lock().unwrap();
        let sql = if only_enabled {
            "SELECT id, product_id, product_name, level, reason, source, enabled, hidden, created_at FROM blacklist_products WHERE enabled = 1 AND hidden = 0 ORDER BY id DESC"
        } else {
            "SELECT id, product_id, product_name, level, reason, source, enabled, hidden, created_at FROM blacklist_products ORDER BY id DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok(BlacklistProduct {
                id: r.get(0)?,
                product_id: r.get(1)?,
                product_name: r.get(2)?,
                level: r.get(3)?,
                reason: r.get(4)?,
                source: r.get(5)?,
                enabled: r.get::<_, i64>(6)? != 0,
                hidden: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn add_blacklist_word(&self, word: &str, category: &str, level: &str, note: &str) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO blacklist_words (word, category, level, note, source, enabled, hidden, created_at)
             VALUES (?1,?2,?3,?4,'mine',1,0,?5)
             ON CONFLICT(word) DO UPDATE SET category=excluded.category, level=excluded.level, note=excluded.note, enabled=1",
            params![word.trim(), category, level, note, &now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_blacklist_words(&self, only_enabled: bool) -> Result<Vec<BlacklistWord>> {
        let conn = self.conn.lock().unwrap();
        let sql = if only_enabled {
            "SELECT id, word, category, level, note, source, enabled, hidden, created_at FROM blacklist_words WHERE enabled = 1 AND hidden = 0 ORDER BY id DESC"
        } else {
            "SELECT id, word, category, level, note, source, enabled, hidden, created_at FROM blacklist_words ORDER BY id DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok(BlacklistWord {
                id: r.get(0)?,
                word: r.get(1)?,
                category: r.get(2)?,
                level: r.get(3)?,
                note: r.get(4)?,
                source: r.get(5)?,
                enabled: r.get::<_, i64>(6)? != 0,
                hidden: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn add_blacklist_influencer(&self, name: &str, account: &str, level: &str, reason: &str) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO blacklist_influencers (name, account, level, reason, source, enabled, hidden, created_at)
             VALUES (?1,?2,?3,?4,'mine',1,0,?5)
             ON CONFLICT(name, account) DO UPDATE SET level=excluded.level, reason=excluded.reason, enabled=1",
            params![name.trim(), account.trim(), level, reason, &now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_blacklist_influencers(&self, only_enabled: bool) -> Result<Vec<BlacklistInfluencer>> {
        let conn = self.conn.lock().unwrap();
        let sql = if only_enabled {
            "SELECT id, name, account, level, reason, source, enabled, hidden, created_at FROM blacklist_influencers WHERE enabled = 1 AND hidden = 0 ORDER BY id DESC"
        } else {
            "SELECT id, name, account, level, reason, source, enabled, hidden, created_at FROM blacklist_influencers ORDER BY id DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| {
            Ok(BlacklistInfluencer {
                id: r.get(0)?,
                name: r.get(1)?,
                account: r.get(2)?,
                level: r.get(3)?,
                reason: r.get(4)?,
                source: r.get(5)?,
                enabled: r.get::<_, i64>(6)? != 0,
                hidden: r.get::<_, i64>(7)? != 0,
                created_at: r.get(8)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    // ---------- Qianchuan Accounts, Plans, Orders ----------
    pub fn upsert_account(&self, acc: &QianchuanAccount) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO qianchuan_accounts (
                advertiser_id, name, company, douyin_id, auth_status, balance,
                balance_threshold, enabled, daily_publish_limit, today_published,
                paused, risk_block_until, token_expires_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
            ON CONFLICT(advertiser_id) DO UPDATE SET
                name = excluded.name,
                company = CASE WHEN excluded.company != '' THEN excluded.company ELSE qianchuan_accounts.company END,
                douyin_id = CASE WHEN excluded.douyin_id != '' THEN excluded.douyin_id ELSE qianchuan_accounts.douyin_id END,
                auth_status = excluded.auth_status,
                balance = excluded.balance,
                balance_threshold = excluded.balance_threshold,
                enabled = excluded.enabled,
                daily_publish_limit = excluded.daily_publish_limit,
                paused = excluded.paused,
                updated_at = excluded.updated_at
            "#,
            params![
                acc.advertiser_id,
                acc.name,
                acc.company,
                acc.douyin_id,
                acc.auth_status,
                acc.balance,
                acc.balance_threshold,
                if acc.enabled { 1 } else { 0 },
                acc.daily_publish_limit,
                acc.today_published,
                if acc.paused { 1 } else { 0 },
                acc.risk_block_until,
                acc.token_expires_at,
                &now
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_accounts(&self) -> Result<Vec<QianchuanAccount>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, advertiser_id, name, company, douyin_id, auth_status, balance, balance_threshold,
                    enabled, daily_publish_limit, today_published, paused, risk_block_until, token_expires_at, updated_at
             FROM qianchuan_accounts ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(QianchuanAccount {
                id: r.get(0)?,
                advertiser_id: r.get(1)?,
                name: r.get(2)?,
                company: r.get(3)?,
                douyin_id: r.get(4)?,
                auth_status: r.get(5)?,
                balance: r.get(6)?,
                balance_threshold: r.get(7)?,
                enabled: r.get::<_, i64>(8)? != 0,
                daily_publish_limit: r.get(9)?,
                today_published: r.get(10)?,
                paused: r.get::<_, i64>(11)? != 0,
                risk_block_until: r.get(12)?,
                token_expires_at: r.get(13)?,
                updated_at: r.get(14)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn toggle_account(&self, advertiser_id: &str, enabled: bool) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE qianchuan_accounts SET enabled = ?1, updated_at = ?2 WHERE advertiser_id = ?3",
            params![if enabled { 1 } else { 0 }, now_iso(), advertiser_id],
        )? > 0)
    }

    pub fn increment_account_published(&self, advertiser_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE qianchuan_accounts SET today_published = today_published + 1, updated_at = ?1 WHERE advertiser_id = ?2 OR name = ?2",
            params![now_iso(), advertiser_id],
        )?;
        Ok(())
    }

    pub fn upsert_plan(&self, plan: &QianchuanPlan) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let mats = serde_json::to_string(&plan.material_ids)?;
        let actual_roi = if plan.spend > 0.0 {
            (plan.gmv / plan.spend * 100.0).round() / 100.0
        } else {
            plan.actual_roi
        };
        conn.execute(
            r#"
            INSERT INTO qianchuan_plans (
                ad_id, advertiser_id, account_name, product_id, product_name, plan_name,
                status, delivery_mode, budget, target_roi, spend, gmv, orders, commission,
                actual_roi, zero_spend_hours, material_ids, date, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)
            ON CONFLICT(ad_id) DO UPDATE SET
                plan_name = excluded.plan_name,
                status = excluded.status,
                budget = excluded.budget,
                target_roi = excluded.target_roi,
                spend = excluded.spend,
                gmv = excluded.gmv,
                orders = excluded.orders,
                commission = excluded.commission,
                actual_roi = excluded.actual_roi,
                zero_spend_hours = excluded.zero_spend_hours,
                material_ids = excluded.material_ids,
                date = excluded.date,
                updated_at = excluded.updated_at
            "#,
            params![
                plan.ad_id,
                plan.advertiser_id,
                plan.account_name,
                plan.product_id,
                plan.product_name,
                plan.plan_name,
                plan.status,
                plan.delivery_mode,
                plan.budget,
                plan.target_roi,
                plan.spend,
                plan.gmv,
                plan.orders,
                plan.commission,
                actual_roi,
                plan.zero_spend_hours,
                mats,
                plan.date,
                &now
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_plans(&self, advertiser_id: Option<&str>, date: Option<&str>, only_spent: bool) -> Result<Vec<QianchuanPlan>> {
        let conn = self.conn.lock().unwrap();
        let mut clauses = vec!["1=1".to_string()];
        let mut binds: Vec<String> = Vec::new();
        if let Some(aid) = advertiser_id.filter(|s| !s.is_empty()) {
            clauses.push("advertiser_id = ?".to_string());
            binds.push(aid.to_string());
        }
        if let Some(d) = date.filter(|s| !s.is_empty()) {
            clauses.push("date = ?".to_string());
            binds.push(d.to_string());
        }
        if only_spent {
            clauses.push("spend > 0".to_string());
        }
        let sql = format!(
            "SELECT id, ad_id, advertiser_id, account_name, product_id, product_name, plan_name,
                    status, delivery_mode, budget, target_roi, spend, gmv, orders, commission,
                    actual_roi, zero_spend_hours, material_ids, date, updated_at
             FROM qianchuan_plans WHERE {} ORDER BY spend DESC, id DESC",
            clauses.join(" AND ")
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(binds.iter()), |r| {
            let mats: String = r.get(17)?;
            Ok(QianchuanPlan {
                id: r.get(0)?,
                ad_id: r.get(1)?,
                advertiser_id: r.get(2)?,
                account_name: r.get(3)?,
                product_id: r.get(4)?,
                product_name: r.get(5)?,
                plan_name: r.get(6)?,
                status: r.get(7)?,
                delivery_mode: r.get(8)?,
                budget: r.get(9)?,
                target_roi: r.get(10)?,
                spend: r.get(11)?,
                gmv: r.get(12)?,
                orders: r.get(13)?,
                commission: r.get(14)?,
                actual_roi: r.get(15)?,
                zero_spend_hours: r.get(16)?,
                material_ids: serde_json::from_str(&mats).unwrap_or_default(),
                date: r.get(18)?,
                updated_at: r.get(19)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn update_plan_status(&self, ad_id: &str, status: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE qianchuan_plans SET status = ?1, updated_at = ?2 WHERE ad_id = ?3",
            params![status, now_iso(), ad_id],
        )? > 0)
    }

    pub fn update_plan_budget(&self, ad_id: &str, budget: f64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE qianchuan_plans SET budget = ?1, updated_at = ?2 WHERE ad_id = ?3",
            params![budget, now_iso(), ad_id],
        )? > 0)
    }

    pub fn upsert_order(&self, o: &OrderRecord) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO orders (
                order_no, advertiser_id, account_name, author_name, product_id, product_name,
                source_type, status, pay_amount, commission_rate, commission, tech_fee, net_commission, paid_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
            ON CONFLICT(order_no) DO UPDATE SET
                status = excluded.status,
                pay_amount = excluded.pay_amount,
                commission = excluded.commission,
                tech_fee = excluded.tech_fee,
                net_commission = excluded.net_commission
            "#,
            params![
                o.order_no,
                o.advertiser_id,
                o.account_name,
                o.author_name,
                o.product_id,
                o.product_name,
                o.source_type,
                o.status,
                o.pay_amount,
                o.commission_rate,
                o.commission,
                o.tech_fee,
                o.net_commission,
                o.paid_at
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_orders(
        &self,
        date_from: Option<&str>,
        date_to: Option<&str>,
        status: Option<&str>,
        source_type: Option<&str>,
        keyword: Option<&str>,
        limit: usize,
    ) -> Result<Vec<OrderRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut clauses = vec!["1=1".to_string()];
        let mut binds: Vec<String> = Vec::new();
        if let Some(df) = date_from.filter(|s| !s.is_empty()) {
            clauses.push("substr(paid_at, 1, 10) >= ?".to_string());
            binds.push(df.to_string());
        }
        if let Some(dt) = date_to.filter(|s| !s.is_empty()) {
            clauses.push("substr(paid_at, 1, 10) <= ?".to_string());
            binds.push(dt.to_string());
        }
        if let Some(st) = status.filter(|s| !s.is_empty() && *s != "all") {
            clauses.push("status = ?".to_string());
            binds.push(st.to_string());
        }
        if let Some(src) = source_type.filter(|s| !s.is_empty() && *s != "all") {
            clauses.push("source_type = ?".to_string());
            binds.push(src.to_string());
        }
        if let Some(kw) = keyword.filter(|s| !s.is_empty()) {
            clauses.push("(order_no LIKE ? OR product_id LIKE ? OR product_name LIKE ? OR author_name LIKE ?)".to_string());
            let pat = format!("%{}%", kw);
            for _ in 0..4 {
                binds.push(pat.clone());
            }
        }
        let sql = format!(
            "SELECT id, order_no, advertiser_id, account_name, author_name, product_id, product_name,
                    source_type, status, pay_amount, commission_rate, commission, tech_fee, net_commission, paid_at
             FROM orders WHERE {} ORDER BY paid_at DESC LIMIT {}",
            clauses.join(" AND "),
            limit
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(binds.iter()), |r| {
            Ok(OrderRecord {
                id: r.get(0)?,
                order_no: r.get(1)?,
                advertiser_id: r.get(2)?,
                account_name: r.get(3)?,
                author_name: r.get(4)?,
                product_id: r.get(5)?,
                product_name: r.get(6)?,
                source_type: r.get(7)?,
                status: r.get(8)?,
                pay_amount: r.get(9)?,
                commission_rate: r.get(10)?,
                commission: r.get(11)?,
                tech_fee: r.get(12)?,
                net_commission: r.get(13)?,
                paid_at: r.get(14)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    // ---------- Analytics: Overview, Account PnL, Product Ranking ----------
    pub fn dashboard_overview(&self, date_from: &str, date_to: &str) -> Result<DashboardOverview> {
        let conn = self.conn.lock().unwrap();
        let (spend, active_accounts): (f64, i64) = conn.query_row(
            "SELECT COALESCE(SUM(spend), 0), COUNT(DISTINCT CASE WHEN spend > 0 THEN advertiser_id END)
             FROM qianchuan_plans WHERE date >= ?1 AND date <= ?2",
            params![date_from, date_to],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let (gmv, valid_sales, total_orders, valid_orders, refund_orders, valid_commission, net_commission): (
            f64,
            f64,
            i64,
            i64,
            i64,
            f64,
            f64,
        ) = conn.query_row(
            "SELECT COALESCE(SUM(pay_amount), 0),
                    COALESCE(SUM(CASE WHEN status != 'refund' THEN pay_amount ELSE 0 END), 0),
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN status != 'refund' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status = 'refund' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status != 'refund' THEN commission ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN status != 'refund' THEN net_commission ELSE 0 END), 0)
             FROM orders WHERE substr(paid_at, 1, 10) >= ?1 AND substr(paid_at, 1, 10) <= ?2",
            params![date_from, date_to],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )?;

        let unread: i64 = conn.query_row(
            "SELECT COUNT(*) FROM notifications WHERE is_read = 0",
            [],
            |r| r.get(0),
        )?;

        let mut trend_stmt = conn.prepare(
            "SELECT d.dt,
                    COALESCE((SELECT SUM(spend) FROM qianchuan_plans p WHERE p.date = d.dt), 0) AS sp,
                    COALESCE((SELECT SUM(CASE WHEN status != 'refund' THEN pay_amount ELSE 0 END) FROM orders o WHERE substr(o.paid_at,1,10)=d.dt), 0) AS gmv,
                    COALESCE((SELECT SUM(CASE WHEN status != 'refund' THEN commission ELSE 0 END) FROM orders o WHERE substr(o.paid_at,1,10)=d.dt), 0) AS comm,
                    COALESCE((SELECT SUM(CASE WHEN status != 'refund' THEN net_commission ELSE 0 END) FROM orders o WHERE substr(o.paid_at,1,10)=d.dt), 0) AS net_c,
                    COALESCE((SELECT COUNT(*) FROM orders o WHERE substr(o.paid_at,1,10)=d.dt AND status != 'refund'), 0) AS ords
             FROM (
                SELECT date AS dt FROM qianchuan_plans
                UNION
                SELECT substr(paid_at, 1, 10) AS dt FROM orders
             ) d
             ORDER BY d.dt DESC LIMIT 30",
        )?;
        let mut trend: Vec<DailyTrendPoint> = trend_stmt
            .query_map([], |r| {
                let sp: f64 = r.get(1)?;
                let net_c: f64 = r.get(4)?;
                Ok(DailyTrendPoint {
                    date: r.get(0)?,
                    spend: round2(sp),
                    gmv: round2(r.get(2)?),
                    commission: round2(r.get(3)?),
                    net_commission: round2(net_c),
                    orders: r.get(5)?,
                    profit: round2(net_c - sp),
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        trend.reverse();

        let profit = round2(net_commission - spend);
        let cost_per_order = if valid_orders > 0 {
            Some(round2(spend / valid_orders as f64))
        } else {
            None
        };
        let roi = if spend > 0.0 { round2(valid_sales / spend) } else { 0.0 };

        Ok(DashboardOverview {
            date_from: date_from.to_string(),
            date_to: date_to.to_string(),
            active_accounts,
            spend: round2(spend),
            gmv: round2(gmv),
            valid_sales: round2(valid_sales),
            total_orders,
            valid_orders,
            refund_orders,
            valid_commission: round2(valid_commission),
            net_commission: round2(net_commission),
            profit,
            cost_per_order,
            roi,
            unread_notifications: unread,
            trend,
        })
    }

    pub fn account_pnl(&self, date_from: &str, date_to: &str) -> Result<Vec<AccountPnlRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT a.advertiser_id, a.name,
                    COALESCE((SELECT COUNT(*) FROM orders o WHERE o.advertiser_id = a.advertiser_id AND substr(o.paid_at,1,10) BETWEEN ?1 AND ?2), 0),
                    COALESCE((SELECT COUNT(*) FROM orders o WHERE o.advertiser_id = a.advertiser_id AND o.status != 'refund' AND substr(o.paid_at,1,10) BETWEEN ?1 AND ?2), 0),
                    COALESCE((SELECT SUM(CASE WHEN o.status != 'refund' THEN o.pay_amount ELSE 0 END) FROM orders o WHERE o.advertiser_id = a.advertiser_id AND substr(o.paid_at,1,10) BETWEEN ?1 AND ?2), 0),
                    COALESCE((SELECT SUM(CASE WHEN o.status != 'refund' THEN o.commission ELSE 0 END) FROM orders o WHERE o.advertiser_id = a.advertiser_id AND substr(o.paid_at,1,10) BETWEEN ?1 AND ?2), 0),
                    COALESCE((SELECT SUM(CASE WHEN o.status != 'refund' THEN o.net_commission ELSE 0 END) FROM orders o WHERE o.advertiser_id = a.advertiser_id AND substr(o.paid_at,1,10) BETWEEN ?1 AND ?2), 0),
                    COALESCE((SELECT SUM(p.spend) FROM qianchuan_plans p WHERE p.advertiser_id = a.advertiser_id AND p.date BETWEEN ?1 AND ?2), 0)
             FROM qianchuan_accounts a ORDER BY a.name ASC",
        )?;
        let rows = stmt.query_map(params![date_from, date_to], |r| {
            let gmv: f64 = r.get(4)?;
            let comm: f64 = r.get(5)?;
            let net_c: f64 = r.get(6)?;
            let spend: f64 = r.get(7)?;
            Ok(AccountPnlRow {
                advertiser_id: r.get(0)?,
                account_name: r.get(1)?,
                orders: r.get(2)?,
                valid_orders: r.get(3)?,
                gmv: round2(gmv),
                commission: round2(comm),
                net_commission: round2(net_c),
                spend: round2(spend),
                profit: round2(net_c - spend),
                roi: if spend > 0.0 { round2(gmv / spend) } else { 0.0 },
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn product_ranking(&self, date_from: &str, date_to: &str, limit: usize) -> Result<Vec<ProductRankRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT o.product_id, MAX(o.product_name),
                    COUNT(*),
                    SUM(CASE WHEN o.status != 'refund' THEN 1 ELSE 0 END),
                    COALESCE(SUM(CASE WHEN o.status != 'refund' THEN o.pay_amount ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN o.status != 'refund' THEN o.commission ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN o.status != 'refund' THEN o.net_commission ELSE 0 END), 0),
                    COALESCE((SELECT SUM(p.spend) FROM qianchuan_plans p WHERE p.product_id = o.product_id AND p.date BETWEEN ?1 AND ?2), 0)
             FROM orders o
             WHERE substr(o.paid_at,1,10) BETWEEN ?1 AND ?2
             GROUP BY o.product_id
             ORDER BY SUM(CASE WHEN o.status != 'refund' THEN o.net_commission ELSE 0 END) DESC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![date_from, date_to, limit as i64], |r| {
            let gmv: f64 = r.get(4)?;
            let comm: f64 = r.get(5)?;
            let net_c: f64 = r.get(6)?;
            let spend: f64 = r.get(7)?;
            Ok(ProductRankRow {
                product_id: r.get(0)?,
                product_name: r.get(1)?,
                orders: r.get(2)?,
                valid_orders: r.get(3)?,
                gmv: round2(gmv),
                commission: round2(comm),
                net_commission: round2(net_c),
                spend: round2(spend),
                profit: round2(net_c - spend),
                roi: if spend > 0.0 { round2(gmv / spend) } else { 0.0 },
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    // ---------- Auto Rules & Actions & Alerts & Notifications ----------
    pub fn list_auto_rules(&self) -> Result<Vec<AutoRule>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, category, name, enabled, dry_run, account_scope, config_json, updated_at
             FROM auto_rules ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let scope: String = r.get(5)?;
            let cfg: String = r.get(6)?;
            Ok(AutoRule {
                id: r.get(0)?,
                category: r.get(1)?,
                name: r.get(2)?,
                enabled: r.get::<_, i64>(3)? != 0,
                dry_run: r.get::<_, i64>(4)? != 0,
                account_scope: serde_json::from_str(&scope).unwrap_or_default(),
                config_json: serde_json::from_str(&cfg).unwrap_or_else(|_| json!({})),
                updated_at: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn update_auto_rule(
        &self,
        category: &str,
        enabled: Option<bool>,
        dry_run: Option<bool>,
        config_patch: Option<Value>,
    ) -> Result<AutoRule> {
        let now = now_iso();
        let mut rules = self.list_auto_rules()?;
        let rule = rules
            .iter_mut()
            .find(|r| r.category == category)
            .with_context(|| format!("Unknown auto rule category: {}", category))?;
        if let Some(en) = enabled {
            rule.enabled = en;
        }
        if let Some(dr) = dry_run {
            rule.dry_run = dr;
        }
        if let Some(Value::Object(patch_map)) = config_patch {
            if let Value::Object(base_map) = &mut rule.config_json {
                for (k, v) in patch_map {
                    base_map.insert(k, v);
                }
            }
        }
        rule.updated_at = now.clone();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE auto_rules SET enabled=?1, dry_run=?2, config_json=?3, updated_at=?4 WHERE category=?5",
            params![
                if rule.enabled { 1 } else { 0 },
                if rule.dry_run { 1 } else { 0 },
                rule.config_json.to_string(),
                &now,
                category
            ],
        )?;
        Ok(rule.clone())
    }

    pub fn record_rule_action(&self, log: &RuleActionLog) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO rule_actions (rule_id, category, advertiser_id, ad_id, action, reason, dry_run, result, detail_json, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                log.rule_id,
                log.category,
                log.advertiser_id,
                log.ad_id,
                log.action,
                log.reason,
                if log.dry_run { 1 } else { 0 },
                log.result,
                log.detail_json.to_string(),
                &now
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_rule_actions(&self, category: Option<&str>, limit: usize) -> Result<Vec<RuleActionLog>> {
        let conn = self.conn.lock().unwrap();
        let (sql, bind_cat) = if let Some(cat) = category.filter(|s| !s.is_empty()) {
            (
                "SELECT id, rule_id, category, advertiser_id, ad_id, action, reason, dry_run, result, detail_json, created_at
                 FROM rule_actions WHERE category = ?1 ORDER BY id DESC LIMIT ?2",
                Some(cat.to_string()),
            )
        } else {
            (
                "SELECT id, rule_id, category, advertiser_id, ad_id, action, reason, dry_run, result, detail_json, created_at
                 FROM rule_actions ORDER BY id DESC LIMIT ?1",
                None,
            )
        };
        let mut stmt = conn.prepare(sql)?;
        let mapper = |r: &rusqlite::Row| -> rusqlite::Result<RuleActionLog> {
            let dj: String = r.get(9)?;
            Ok(RuleActionLog {
                id: r.get(0)?,
                rule_id: r.get(1)?,
                category: r.get(2)?,
                advertiser_id: r.get(3)?,
                ad_id: r.get(4)?,
                action: r.get(5)?,
                reason: r.get(6)?,
                dry_run: r.get::<_, i64>(7)? != 0,
                result: r.get(8)?,
                detail_json: serde_json::from_str(&dj).unwrap_or_else(|_| json!({})),
                created_at: r.get(10)?,
            })
        };
        let rows = if let Some(cat) = bind_cat {
            stmt.query_map(params![cat, limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            stmt.query_map(params![limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    pub fn add_notification(&self, group_name: &str, level: &str, title: &str, body: &str) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO notifications (group_name, level, title, body, is_read, created_at) VALUES (?1,?2,?3,?4,0,?5)",
            params![group_name, level, title, body, &now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_notifications(&self, group: Option<&str>, limit: usize) -> Result<Vec<NotificationItem>> {
        let conn = self.conn.lock().unwrap();
        let (sql, bind_g) = if let Some(g) = group.filter(|s| !s.is_empty() && *s != "all") {
            (
                "SELECT id, group_name, level, title, body, is_read, created_at FROM notifications WHERE group_name = ?1 ORDER BY id DESC LIMIT ?2",
                Some(g.to_string()),
            )
        } else {
            (
                "SELECT id, group_name, level, title, body, is_read, created_at FROM notifications ORDER BY id DESC LIMIT ?1",
                None,
            )
        };
        let mut stmt = conn.prepare(sql)?;
        let mapper = |r: &rusqlite::Row| -> rusqlite::Result<NotificationItem> {
            Ok(NotificationItem {
                id: r.get(0)?,
                group_name: r.get(1)?,
                level: r.get(2)?,
                title: r.get(3)?,
                body: r.get(4)?,
                is_read: r.get::<_, i64>(5)? != 0,
                created_at: r.get(6)?,
            })
        };
        let rows = if let Some(g) = bind_g {
            stmt.query_map(params![g, limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            stmt.query_map(params![limit as i64], mapper)?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    pub fn mark_notifications_read(&self, ids: Option<&[i64]>) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        if let Some(list) = ids {
            let mut n = 0;
            for id in list {
                n += conn.execute("UPDATE notifications SET is_read = 1 WHERE id = ?1", params![id])?;
            }
            Ok(n)
        } else {
            Ok(conn.execute("UPDATE notifications SET is_read = 1 WHERE is_read = 0", [])?)
        }
    }

    pub fn add_publish_record(&self, rec: &PublishRecord) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let tags_json = serde_json::to_string(&rec.tags)?;
        conn.execute(
            "INSERT INTO publish_records (account_name, douyin_id, product_id, video_path, title, tags, aweme_id, status, error_msg, published_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                rec.account_name,
                rec.douyin_id,
                rec.product_id,
                rec.video_path,
                rec.title,
                tags_json,
                rec.aweme_id,
                rec.status,
                rec.error_msg,
                if rec.published_at.is_empty() { &now } else { &rec.published_at }
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn list_publish_records(&self, limit: usize) -> Result<Vec<PublishRecord>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, account_name, douyin_id, product_id, video_path, title, tags, aweme_id, status, error_msg, published_at
             FROM publish_records ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            let tj: String = r.get(6)?;
            Ok(PublishRecord {
                id: r.get(0)?,
                account_name: r.get(1)?,
                douyin_id: r.get(2)?,
                product_id: r.get(3)?,
                video_path: r.get(4)?,
                title: r.get(5)?,
                tags: serde_json::from_str(&tj).unwrap_or_default(),
                aweme_id: r.get(7)?,
                status: r.get(8)?,
                error_msg: r.get(9)?,
                published_at: r.get(10)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn record_daily_stat(&self, day: &str, product_id: &str, product_name: &str, kind: &str, inc: i64) -> Result<()> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        let (m_inc, d_inc) = if kind == "materials" { (inc, 0) } else { (0, inc) };
        conn.execute(
            "INSERT INTO daily_stats (day, product_id, product_name, materials, downloads, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6)
             ON CONFLICT(day, product_id) DO UPDATE SET
                product_name = CASE WHEN excluded.product_name != '' THEN excluded.product_name ELSE daily_stats.product_name END,
                materials = daily_stats.materials + excluded.materials,
                downloads = daily_stats.downloads + excluded.downloads,
                updated_at = excluded.updated_at",
            params![day, product_id, product_name, m_inc, d_inc, &now],
        )?;
        Ok(())
    }

    pub fn seed_demo_data(&self) -> Result<Value> {
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let g = self.create_group("爆款精选", Some("#FF3D6E")).ok();
        let gid = g.map(|x| x.id);

        let demo_products = [
            ("3701001001001", "便携无线高速吹风机 负离子恒温护发", 129.0, 0.25, "家用电器", "星辰优选小店"),
            ("3701001001002", "冰丝凉感防晒衣 UPF50+ 透气轻薄", 79.9, 0.30, "服饰内衣", "轻风户外旗舰店"),
            ("3701001001003", "宠物免洗泡沫干洗剂 除臭留香 200ml", 39.9, 0.35, "宠物生活", "毛孩子星球"),
        ];
        for (pid, name, price, comm, cat, shop) in demo_products {
            let item = ProductPoolItem {
                id: 0,
                product_id: pid.into(),
                promotion_id: Some(format!("promo_{}", pid)),
                name: name.into(),
                main_image_url: String::new(),
                white_image: String::new(),
                detail_url: format!("https://haohuo.jinritemai.com/ecommerce/trade/detail/index.html?id={}", pid),
                price,
                regular_price: price * 1.3,
                month_sale: 12500,
                commission_rate: comm,
                cos_fee: round2(price * comm),
                ad_cos_ratio: comm,
                good_ratio: 96.8,
                cooper_author_num: 420,
                category1: cat.into(),
                category2: String::new(),
                category3: String::new(),
                shop_name: shop.into(),
                shop_id: format!("shop_{}", &pid[pid.len() - 4..]),
                shop_score: 4.91,
                channel_tags: vec!["达人带货".into()],
                topics: vec!["#好物推荐".into(), "#性价比好物".into(), "#真实测评".into()],
                source: "demo-seed".into(),
                created_at: String::new(),
                updated_at: String::new(),
            };
            self.upsert_pool_item(&item)?;
            self.add_my_product(pid, name, "", &item.detail_url, price, comm, gid, "主力账户A", "demo-seed")?;
        }

        self.upsert_account(&QianchuanAccount {
            id: 0,
            advertiser_id: "1800010001".into(),
            name: "主力账户A".into(),
            company: "星辰电商科技有限公司".into(),
            douyin_id: "dy_main_001".into(),
            auth_status: "authorized".into(),
            balance: 4820.50,
            balance_threshold: 500.0,
            enabled: true,
            daily_publish_limit: 15,
            today_published: 3,
            paused: false,
            risk_block_until: None,
            token_expires_at: Some("2027-06-01T00:00:00Z".into()),
            updated_at: String::new(),
        })?;
        self.upsert_account(&QianchuanAccount {
            id: 0,
            advertiser_id: "1800010002".into(),
            name: "测品账户B".into(),
            company: "星辰电商科技有限公司".into(),
            douyin_id: "dy_test_002".into(),
            auth_status: "authorized".into(),
            balance: 380.00,
            balance_threshold: 500.0,
            enabled: true,
            daily_publish_limit: 10,
            today_published: 1,
            paused: false,
            risk_block_until: None,
            token_expires_at: Some("2027-06-01T00:00:00Z".into()),
            updated_at: String::new(),
        })?;

        self.upsert_plan(&QianchuanPlan {
            id: 0,
            ad_id: "790001001".into(),
            advertiser_id: "1800010001".into(),
            account_name: "主力账户A".into(),
            product_id: "3701001001001".into(),
            product_name: "便携无线高速吹风机 负离子恒温护发".into(),
            plan_name: "12.23(佣25%--保本5.23)".into(),
            status: "delivering".into(),
            delivery_mode: "standard".into(),
            budget: 500.0,
            target_roi: 5.23,
            spend: 265.0,
            gmv: 1935.0,
            orders: 15,
            commission: 483.75,
            actual_roi: 7.30,
            zero_spend_hours: 0.0,
            material_ids: vec!["7410010010010010001".into()],
            date: today.clone(),
            updated_at: String::new(),
        })?;
        self.upsert_plan(&QianchuanPlan {
            id: 0,
            ad_id: "790001002".into(),
            advertiser_id: "1800010002".into(),
            account_name: "测品账户B".into(),
            product_id: "3701001001002".into(),
            product_name: "冰丝凉感防晒衣 UPF50+ 透气轻薄".into(),
            plan_name: "12.23(佣30%--保本4.36)".into(),
            status: "delivering".into(),
            delivery_mode: "standard".into(),
            budget: 300.0,
            target_roi: 4.36,
            spend: 185.0,
            gmv: 159.8,
            orders: 2,
            commission: 47.94,
            actual_roi: 0.86,
            zero_spend_hours: 0.0,
            material_ids: vec!["7410010010010010002".into()],
            date: today.clone(),
            updated_at: String::new(),
        })?;

        for i in 1..=5 {
            let pay = 129.0;
            let comm = round2(pay * 0.25);
            let tech = round2(comm * 0.10);
            self.upsert_order(&OrderRecord {
                id: 0,
                order_no: format!("ORD-{}-00{}", today.replace('-', ""), i),
                advertiser_id: "1800010001".into(),
                account_name: "主力账户A".into(),
                author_name: "星辰优选达人".into(),
                product_id: "3701001001001".into(),
                product_name: "便携无线高速吹风机 负离子恒温护发".into(),
                source_type: "video".into(),
                status: if i == 5 { "refund".into() } else { "paid".into() },
                pay_amount: pay,
                commission_rate: 0.25,
                commission: comm,
                tech_fee: tech,
                net_commission: round2(comm - tech),
                paid_at: format!("{}T10:0{}:00Z", today, i),
            })?;
        }

        self.add_notification("balance", "warning", "测品账户B 余额低于预警阈值", "当前余额 ¥380.00 < 阈值 ¥500.00")?;
        Ok(json!({ "seeded": true, "date": today, "products": 3, "accounts": 2, "plans": 2, "orders": 5 }))
    }

    // ---------- Auto Plan Groups ----------
    pub fn list_auto_plan_groups(&self) -> Result<Vec<AutoPlanGroup>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, enabled, account_ids, roi_multiplier, return_rate_pct, wait_minutes,
                    check_interval_min, timeout_min, target_materials, reuse_public_materials, updated_at
             FROM auto_plan_groups ORDER BY id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let aids: String = r.get(3)?;
            Ok(AutoPlanGroup {
                id: r.get(0)?,
                name: r.get(1)?,
                enabled: r.get::<_, i64>(2)? != 0,
                account_ids: serde_json::from_str(&aids).unwrap_or_default(),
                roi_multiplier: r.get(4)?,
                return_rate_pct: r.get(5)?,
                wait_minutes: r.get(6)?,
                check_interval_min: r.get(7)?,
                timeout_min: r.get(8)?,
                target_materials: r.get(9)?,
                reuse_public_materials: r.get(10)?,
                updated_at: r.get(11)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn upsert_auto_plan_group(&self, g: &AutoPlanGroup) -> Result<i64> {
        let now = now_iso();
        let aids = serde_json::to_string(&g.account_ids)?;
        let conn = self.conn.lock().unwrap();
        if g.id > 0 {
            conn.execute(
                "UPDATE auto_plan_groups SET name=?1, enabled=?2, account_ids=?3, roi_multiplier=?4, return_rate_pct=?5,
                        wait_minutes=?6, check_interval_min=?7, timeout_min=?8, target_materials=?9, reuse_public_materials=?10, updated_at=?11
                 WHERE id=?12",
                params![
                    g.name, if g.enabled { 1 } else { 0 }, aids, g.roi_multiplier, g.return_rate_pct,
                    g.wait_minutes, g.check_interval_min, g.timeout_min, g.target_materials,
                    g.reuse_public_materials, &now, g.id
                ],
            )?;
            Ok(g.id)
        } else {
            conn.execute(
                "INSERT INTO auto_plan_groups (name, enabled, account_ids, roi_multiplier, return_rate_pct, wait_minutes,
                        check_interval_min, timeout_min, target_materials, reuse_public_materials, updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    g.name, if g.enabled { 1 } else { 0 }, aids, g.roi_multiplier, g.return_rate_pct,
                    g.wait_minutes, g.check_interval_min, g.timeout_min, g.target_materials,
                    g.reuse_public_materials, &now
                ],
            )?;
            Ok(conn.last_insert_rowid())
        }
    }

    pub fn delete_auto_plan_group(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM auto_plan_groups WHERE id = ?1", params![id])? > 0)
    }

    // ---------- Alert Rules ----------
    pub fn list_alert_rules(&self) -> Result<Vec<AlertRule>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name, rule_type, level, window, silence_minutes, enabled, params_json, hit_count, updated_at
             FROM alert_rules ORDER BY id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let pj: String = r.get(7)?;
            Ok(AlertRule {
                id: r.get(0)?,
                name: r.get(1)?,
                rule_type: r.get(2)?,
                level: r.get(3)?,
                window: r.get(4)?,
                silence_minutes: r.get(5)?,
                enabled: r.get::<_, i64>(6)? != 0,
                params_json: serde_json::from_str(&pj).unwrap_or_else(|_| json!({})),
                hit_count: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn upsert_alert_rule(&self, r: &AlertRule) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        if r.id > 0 {
            conn.execute(
                "UPDATE alert_rules SET name=?1, rule_type=?2, level=?3, window=?4, silence_minutes=?5, enabled=?6, params_json=?7, updated_at=?8 WHERE id=?9",
                params![r.name, r.rule_type, r.level, r.window, r.silence_minutes, if r.enabled { 1 } else { 0 }, r.params_json.to_string(), &now, r.id],
            )?;
            Ok(r.id)
        } else {
            conn.execute(
                "INSERT INTO alert_rules (name, rule_type, level, window, silence_minutes, enabled, params_json, hit_count, updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,0,?8)",
                params![r.name, r.rule_type, r.level, r.window, r.silence_minutes, if r.enabled { 1 } else { 0 }, r.params_json.to_string(), &now],
            )?;
            Ok(conn.last_insert_rowid())
        }
    }

    pub fn toggle_alert_rule(&self, id: i64, enabled: bool) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE alert_rules SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![if enabled { 1 } else { 0 }, now_iso(), id],
        )? > 0)
    }

    pub fn delete_alert_rule(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM alert_rules WHERE id = ?1", params![id])? > 0)
    }

    // ---------- Material Library (Models / Scenes / Music / Templates / Stickers / Scenery) ----------
    pub fn list_library_assets(&self, kind: Option<&str>) -> Result<Vec<LibraryAsset>> {
        let conn = self.conn.lock().unwrap();
        let (sql, bind_k) = if let Some(k) = kind.filter(|s| !s.is_empty() && *s != "all") {
            ("SELECT id, kind, name, file_path, tags, meta_json, created_at FROM library_assets WHERE kind = ?1 ORDER BY id DESC", Some(k.to_string()))
        } else {
            ("SELECT id, kind, name, file_path, tags, meta_json, created_at FROM library_assets ORDER BY id DESC", None)
        };
        let mut stmt = conn.prepare(sql)?;
        let mapper = |r: &rusqlite::Row| -> rusqlite::Result<LibraryAsset> {
            let tj: String = r.get(4)?;
            let mj: String = r.get(5)?;
            Ok(LibraryAsset {
                id: r.get(0)?,
                kind: r.get(1)?,
                name: r.get(2)?,
                file_path: r.get(3)?,
                tags: serde_json::from_str(&tj).unwrap_or_default(),
                meta_json: serde_json::from_str(&mj).unwrap_or_else(|_| json!({})),
                created_at: r.get(6)?,
            })
        };
        let rows = if let Some(k) = bind_k {
            stmt.query_map(params![k], mapper)?.collect::<std::result::Result<Vec<_>, _>>()?
        } else {
            stmt.query_map([], mapper)?.collect::<std::result::Result<Vec<_>, _>>()?
        };
        Ok(rows)
    }

    pub fn add_library_asset(&self, a: &LibraryAsset) -> Result<i64> {
        let now = now_iso();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO library_assets (kind, name, file_path, tags, meta_json, created_at) VALUES (?1,?2,?3,?4,?5,?6)",
            params![a.kind, a.name, a.file_path, serde_json::to_string(&a.tags)?, a.meta_json.to_string(), &now],
        )?;
        Ok(conn.last_insert_rowid())
    }

    pub fn delete_library_asset(&self, id: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute("DELETE FROM library_assets WHERE id = ?1", params![id])? > 0)
    }

    // ---------- Blacklist Delete / Toggle ----------
    pub fn delete_blacklist_item(&self, kind: &str, id: i64) -> Result<bool> {
        let table = match kind {
            "products" => "blacklist_products",
            "words" => "blacklist_words",
            "influencers" => "blacklist_influencers",
            _ => anyhow::bail!("Unknown blacklist kind: {}", kind),
        };
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(&format!("DELETE FROM {} WHERE id = ?1", table), params![id])? > 0)
    }

    pub fn toggle_blacklist_item(&self, kind: &str, id: i64, enabled: bool) -> Result<bool> {
        let table = match kind {
            "products" => "blacklist_products",
            "words" => "blacklist_words",
            "influencers" => "blacklist_influencers",
            _ => anyhow::bail!("Unknown blacklist kind: {}", kind),
        };
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            &format!("UPDATE {} SET enabled = ?1 WHERE id = ?2", table),
            params![if enabled { 1 } else { 0 }, id],
        )? > 0)
    }

    // ---------- Key-Value Settings (e.g. Qianchuan OpenAPI credentials) ----------
    pub fn get_kv(&self, key: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .query_row("SELECT val FROM kv_settings WHERE key = ?1", params![key], |r| r.get(0))
            .optional()?)
    }

    pub fn set_kv(&self, key: &str, val: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO kv_settings (key, val, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET val = excluded.val, updated_at = excluded.updated_at",
            params![key, val, now_iso()],
        )?;
        Ok(())
    }

    pub fn update_account_balance(&self, advertiser_id: &str, balance: f64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "UPDATE qianchuan_accounts SET balance = ?1, updated_at = ?2 WHERE advertiser_id = ?3",
            params![balance, now_iso(), advertiser_id],
        )? > 0)
    }
}

pub fn now_iso() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string()
}

pub fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
