//! Qianchuan Break-Even ROI Calculator & Official Plan Naming Engine.
//! Strictly aligned with `extension-2.9.19/src/qianchuan-roi.js` and `QianchuanAutoRules.js`.

use anyhow::{bail, Result};
use chrono::Local;
use rand::Rng;
use serde::{Deserialize, Serialize};

pub const DEFAULT_PLATFORM_FEE: f64 = 0.10;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoiResult {
    pub commission_rate_pct: f64,
    pub platform_fee_pct: f64,
    pub return_rate_pct: f64,
    pub multiplier: f64,
    pub base_roi: f64,
    pub target_roi: f64,
    pub net_commission_per_order: Option<f64>,
    pub default_plan_name: String,
    pub rendered_plan_name: String,
}

pub fn calculate_roi(
    commission_rate_input: f64,
    return_rate_pct: f64,
    multiplier: f64,
    platform_fee: f64,
    price: Option<f64>,
    product_id: Option<&str>,
    name_template: Option<&str>,
) -> Result<RoiResult> {
    let rate = if commission_rate_input > 1.0 {
        commission_rate_input / 100.0
    } else {
        commission_rate_input
    };
    let rate_pct = (rate * 10000.0).round() / 100.0;
    let ret = return_rate_pct / 100.0;

    if rate <= 0.0 || rate > 1.0 {
        bail!("Commission rate must be in (0, 100]%, got {}", commission_rate_input);
    }
    if !(0.0..1.0).contains(&ret) {
        bail!("Return rate must be in [0, 100)%, got {}", return_rate_pct);
    }
    if multiplier <= 0.0 {
        bail!("Multiplier must be > 0, got {}", multiplier);
    }

    let base_roi_raw = 1.0 / (rate * (1.0 - platform_fee) * (1.0 - ret));
    let target_roi_raw = base_roi_raw * multiplier;
    let base_roi = (base_roi_raw * 100.0).round() / 100.0;
    let target_roi = (target_roi_raw * 100.0).round() / 100.0;

    let net_comm = price.map(|p| ((p * rate * (1.0 - platform_fee)) * 100.0).round() / 100.0);

    let now = Local::now();
    let short_date = now.format("%m.%d").to_string();
    let long_date = now.format("%Y%m%d").to_string();
    let hm = now.format("%H%M").to_string();
    let rate_str = format_compact(rate_pct);
    let default_plan_name = format!("{}(佣{}%--保本{:.2})", short_date, rate_str, base_roi);

    let rendered = if let Some(tpl) = name_template.filter(|s| !s.trim().is_empty()) {
        let rand_num: u32 = rand::thread_rng().gen_range(1000..9999);
        tpl.replace("{日期10.24}", &short_date)
            .replace("{日期20261024}", &long_date)
            .replace("{长日期}", &long_date)
            .replace("{时1950}", &hm)
            .replace("{商品ID}", product_id.unwrap_or(""))
            .replace("{佣金率}", &rate_str)
            .replace("{结算保本ROI}", &format!("{:.2}", base_roi))
            .replace("{倍数}", &format_compact(multiplier))
            .replace("{倍数1}", &format_compact(multiplier))
            .replace("{退货率}", &format_compact(return_rate_pct))
            .replace("{客单价}", &price.map(|p| format!("{:.2}", p)).unwrap_or_default())
            .replace("{每单净佣金}", &net_comm.map(|c| format!("{:.2}", c)).unwrap_or_default())
            .replace("{随机数}", &rand_num.to_string())
    } else {
        default_plan_name.clone()
    };

    Ok(RoiResult {
        commission_rate_pct: rate_pct,
        platform_fee_pct: (platform_fee * 10000.0).round() / 100.0,
        return_rate_pct,
        multiplier,
        base_roi,
        target_roi,
        net_commission_per_order: net_comm,
        default_plan_name,
        rendered_plan_name: rendered,
    })
}

fn format_compact(v: f64) -> String {
    let s = format!("{:.2}", v);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}
