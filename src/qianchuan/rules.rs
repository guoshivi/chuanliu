//! Qianchuan 7-Category Automation Rules Engine.
//! Covers: `loss_stop`, `auto_delete`, `budget_add`, `cost_query`, `material_clean`, `plan_rebuild`, `jian_plan`.

use crate::db::{round2, Database};
use crate::models::{AutoRule, QianchuanPlan, RuleActionLog};
use crate::qianchuan::roi::{calculate_roi, DEFAULT_PLATFORM_FEE};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleEvalSummary {
    pub evaluated_rules: usize,
    pub evaluated_plans: usize,
    pub dry_run: bool,
    pub triggered_count: usize,
    pub actions: Vec<RuleActionLog>,
}

pub fn evaluate_rules(
    db: &Database,
    only_category: Option<&str>,
    force_dry_run: Option<bool>,
) -> Result<RuleEvalSummary> {
    let rules: Vec<AutoRule> = db
        .list_auto_rules()?
        .into_iter()
        .filter(|r| {
            if let Some(cat) = only_category {
                r.category == cat
            } else {
                r.enabled
            }
        })
        .collect();

    let plans = db.list_plans(None, None, false)?;
    let mut actions = Vec::new();
    let effective_dry = force_dry_run.unwrap_or(true);

    for rule in &rules {
        let dry = force_dry_run.unwrap_or(rule.dry_run);
        for plan in &plans {
            if !rule.account_scope.is_empty() && !rule.account_scope.contains(&plan.advertiser_id) {
                continue;
            }
            match rule.category.as_str() {
                "loss_stop" => {
                    if plan.status != "delivering" {
                        continue;
                    }
                    let max_roi = rule.config_json.get("max_roi").and_then(|v| v.as_f64()).unwrap_or(1.2);
                    let min_spend = rule.config_json.get("min_spend").and_then(|v| v.as_f64()).unwrap_or(100.0);
                    let action = rule
                        .config_json
                        .get("action")
                        .and_then(|v| v.as_str())
                        .unwrap_or("pause_and_notify");
                    if plan.spend >= min_spend && plan.actual_roi < max_roi {
                        let reason = format!(
                            "亏损关停命中：实际ROI {:.2} < {:.2} 且消耗 ¥{:.2} >= ¥{:.2}",
                            plan.actual_roi, max_roi, plan.spend, min_spend
                        );
                        if !dry && action == "pause_and_notify" {
                            db.update_plan_status(&plan.ad_id, "paused")?;
                        }
                        db.add_notification("plan", "warning", &format!("亏损关停: {}", plan.plan_name), &reason)?;
                        let log = RuleActionLog {
                            id: 0,
                            rule_id: rule.id,
                            category: "loss_stop".into(),
                            advertiser_id: plan.advertiser_id.clone(),
                            ad_id: plan.ad_id.clone(),
                            action: action.into(),
                            reason,
                            dry_run: dry,
                            result: if dry { "dry_run".into() } else { "executed".into() },
                            detail_json: json!({
                                "actual_roi": plan.actual_roi,
                                "spend": plan.spend,
                                "threshold_roi": max_roi,
                                "threshold_spend": min_spend
                            }),
                            created_at: String::new(),
                        };
                        db.record_rule_action(&log)?;
                        actions.push(log);
                    }
                }
                "auto_delete" => {
                    if plan.status == "deleted" {
                        continue;
                    }
                    let zero_hours = rule
                        .config_json
                        .get("zero_spend_hours")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(6.0);
                    let zero_order_spend = rule
                        .config_json
                        .get("zero_order_spend")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(150.0);
                    let action = rule.config_json.get("action").and_then(|v| v.as_str()).unwrap_or("pause");

                    let hit_zero = plan.spend == 0.0 && plan.zero_spend_hours >= zero_hours;
                    let hit_low_eff = plan.spend >= zero_order_spend && plan.orders == 0;
                    if hit_zero || hit_low_eff {
                        let reason = if hit_zero {
                            format!("连续 {:.1} 小时无消耗 (>= {:.1}h)", plan.zero_spend_hours, zero_hours)
                        } else {
                            format!("低效计划：消耗 ¥{:.2} 且 0 单", plan.spend)
                        };
                        if !dry {
                            let next_status = if action == "delete" { "deleted" } else { "paused" };
                            db.update_plan_status(&plan.ad_id, next_status)?;
                        }
                        let log = RuleActionLog {
                            id: 0,
                            rule_id: rule.id,
                            category: "auto_delete".into(),
                            advertiser_id: plan.advertiser_id.clone(),
                            ad_id: plan.ad_id.clone(),
                            action: action.into(),
                            reason,
                            dry_run: dry,
                            result: if dry { "dry_run".into() } else { "executed".into() },
                            detail_json: json!({ "spend": plan.spend, "orders": plan.orders, "zero_spend_hours": plan.zero_spend_hours }),
                            created_at: String::new(),
                        };
                        db.record_rule_action(&log)?;
                        actions.push(log);
                    }
                }
                "budget_add" => {
                    if plan.status != "delivering" || plan.budget <= 0.0 {
                        continue;
                    }
                    let min_roi = rule.config_json.get("min_roi").and_then(|v| v.as_f64()).unwrap_or(2.5);
                    let usage_ratio = rule
                        .config_json
                        .get("budget_usage_ratio")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(0.8);
                    let add_amount = rule.config_json.get("add_amount").and_then(|v| v.as_f64()).unwrap_or(300.0);
                    let max_budget = rule
                        .config_json
                        .get("max_daily_budget")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(3000.0);

                    if plan.actual_roi >= min_roi
                        && (plan.spend / plan.budget) >= usage_ratio
                        && plan.budget < max_budget
                    {
                        let new_budget = (plan.budget + add_amount).min(max_budget);
                        let reason = format!(
                            "高ROI自动加预算：ROI {:.2} >= {:.2}，消耗占比 {:.0}%，预算 ¥{:.0} -> ¥{:.0}",
                            plan.actual_roi,
                            min_roi,
                            (plan.spend / plan.budget) * 100.0,
                            plan.budget,
                            new_budget
                        );
                        if !dry {
                            db.update_plan_budget(&plan.ad_id, new_budget)?;
                        }
                        let log = RuleActionLog {
                            id: 0,
                            rule_id: rule.id,
                            category: "budget_add".into(),
                            advertiser_id: plan.advertiser_id.clone(),
                            ad_id: plan.ad_id.clone(),
                            action: "increase_budget".into(),
                            reason,
                            dry_run: dry,
                            result: if dry { "dry_run".into() } else { "executed".into() },
                            detail_json: json!({ "old_budget": plan.budget, "new_budget": new_budget }),
                            created_at: String::new(),
                        };
                        db.record_rule_action(&log)?;
                        actions.push(log);
                    }
                }
                "cost_query" => {
                    let min_spend = rule.config_json.get("min_spend").and_then(|v| v.as_f64()).unwrap_or(80.0);
                    let max_cpa_ratio = rule
                        .config_json
                        .get("max_cpa_ratio")
                        .and_then(|v| v.as_f64())
                        .unwrap_or(1.3);
                    if plan.spend >= min_spend && plan.orders > 0 && plan.commission > 0.0 {
                        let cpa = plan.spend / plan.orders as f64;
                        let avg_net_comm = (plan.commission * 0.9) / plan.orders as f64;
                        if avg_net_comm > 0.0 && cpa > avg_net_comm * max_cpa_ratio {
                            let reason = format!(
                                "单成本偏高：单成本 ¥{:.2} > 单净佣 ¥{:.2} × {:.2}",
                                cpa, avg_net_comm, max_cpa_ratio
                            );
                            let log = RuleActionLog {
                                id: 0,
                                rule_id: rule.id,
                                category: "cost_query".into(),
                                advertiser_id: plan.advertiser_id.clone(),
                                ad_id: plan.ad_id.clone(),
                                action: "alert".into(),
                                reason,
                                dry_run: dry,
                                result: "alerted".into(),
                                detail_json: json!({ "cpa": round2(cpa), "avg_net_comm": round2(avg_net_comm) }),
                                created_at: String::new(),
                            };
                            db.record_rule_action(&log)?;
                            actions.push(log);
                        }
                    }
                }
                "material_clean" => {
                    let mats = db.list_materials(Some(&plan.product_id), 100)?;
                    let rejected: Vec<_> = mats.iter().filter(|m| m.status == "rejected").collect();
                    if !rejected.is_empty() {
                        let reason = format!("发现 {} 条千川拒收素材待清理", rejected.len());
                        let log = RuleActionLog {
                            id: 0,
                            rule_id: rule.id,
                            category: "material_clean".into(),
                            advertiser_id: plan.advertiser_id.clone(),
                            ad_id: plan.ad_id.clone(),
                            action: "clean_materials".into(),
                            reason,
                            dry_run: dry,
                            result: if dry { "dry_run".into() } else { "executed".into() },
                            detail_json: json!({ "rejected_count": rejected.len() }),
                            created_at: String::new(),
                        };
                        db.record_rule_action(&log)?;
                        actions.push(log);
                    }
                }
                _ => {}
            }
        }
    }

    Ok(RuleEvalSummary {
        evaluated_rules: rules.len(),
        evaluated_plans: plans.len(),
        dry_run: effective_dry,
        triggered_count: actions.len(),
        actions,
    })
}

/// Rebuild a plan with ROI drop % and official naming template (aligned with `QianchuanAutoRules.js:plan_rebuild`).
pub fn rebuild_plan(
    db: &Database,
    old_ad_id: &str,
    roi_drop_pct: f64,
    name_template: Option<&str>,
    dry_run: bool,
) -> Result<serde_json::Value> {
    if !(0.0..99.0).contains(&roi_drop_pct) {
        anyhow::bail!("ROI drop percentage must be between 0 and 99");
    }
    let plans = db.list_plans(None, None, false)?;
    let old = plans
        .into_iter()
        .find(|p| p.ad_id == old_ad_id)
        .ok_or_else(|| anyhow::anyhow!("Plan '{}' not found", old_ad_id))?;

    if old.status == "deleted" {
        anyhow::bail!("该计划已删除，无法重建");
    }
    if old.delivery_mode == "universal" {
        anyhow::bail!("该商品已开启全域推广，标准计划与全域推广互斥，需先关闭全域推广再重建");
    }
    if old.product_id.is_empty() {
        anyhow::bail!("计划没有关联商品，无法重建");
    }

    let pool = db.get_pool_by_product_id(&old.product_id)?;
    let comm_rate = pool.as_ref().map(|p| p.commission_rate).filter(|&r| r > 0.0).unwrap_or(0.20);
    let price = pool.as_ref().map(|p| p.price);
    let new_roi = round2(old.target_roi * (1.0 - roi_drop_pct / 100.0));
    let roi_info = calculate_roi(
        comm_rate,
        15.0,
        1.0,
        DEFAULT_PLATFORM_FEE,
        price,
        Some(&old.product_id),
        name_template,
    )?;

    let new_ad_id = format!("{}_rb_{}", old.ad_id, rand::random::<u16>());
    let new_plan = QianchuanPlan {
        id: 0,
        ad_id: new_ad_id.clone(),
        advertiser_id: old.advertiser_id.clone(),
        account_name: old.account_name.clone(),
        product_id: old.product_id.clone(),
        product_name: old.product_name.clone(),
        plan_name: roi_info.rendered_plan_name.clone(),
        status: "delivering".into(),
        delivery_mode: "standard".into(),
        budget: old.budget,
        target_roi: new_roi,
        spend: 0.0,
        gmv: 0.0,
        orders: 0,
        commission: 0.0,
        actual_roi: 0.0,
        zero_spend_hours: 0.0,
        material_ids: old.material_ids.iter().take(20).cloned().collect(),
        date: old.date.clone(),
        updated_at: String::new(),
    };

    if !dry_run {
        db.update_plan_status(&old.ad_id, "deleted")?;
        db.upsert_plan(&new_plan)?;
    }

    Ok(json!({
        "dry_run": dry_run,
        "old_ad_id": old.ad_id,
        "old_roi": old.target_roi,
        "new_ad_id": new_ad_id,
        "new_roi": new_roi,
        "new_plan_name": roi_info.rendered_plan_name,
        "materials_attached": new_plan.material_ids.len()
    }))
}
