//! Excel (`.xlsx`/`.xls`) & CSV product importer (aligned with `DoubaoEXE/app/core/product_import.pyc`).
//! Template columns: `商品ID` (or `product_id`), `千川账户名` (or `account_name`), optional `商品名` / `佣金率` / `价格`.

use crate::db::Database;
use anyhow::{bail, Context, Result};
use calamine::{open_workbook_auto, Reader};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportRow {
    pub product_id: String,
    pub account_name: String,
    pub product_name: String,
    pub price: f64,
    pub commission_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSummary {
    pub file: String,
    pub parsed_rows: usize,
    pub inserted: usize,
    pub skipped: usize,
    pub invalid: usize,
}

pub fn import_products_file(db: &Database, path: &Path, group_id: Option<i64>) -> Result<ImportSummary> {
    if !path.is_file() {
        bail!("Import file does not exist: {}", path.display());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let rows = match ext.as_str() {
        "csv" | "tsv" => parse_csv(path)?,
        "xlsx" | "xls" | "ods" => parse_excel(path)?,
        _ => bail!("Unsupported import file format '.{}' (use .csv or .xlsx)", ext),
    };

    let mut inserted = 0usize;
    let mut skipped = 0usize;
    let mut invalid = 0usize;

    for row in &rows {
        let pid = clean_pid(&row.product_id);
        if pid.len() < 6 {
            invalid += 1;
            continue;
        }
        let (_, is_new) = db.add_my_product(
            &pid,
            &row.product_name,
            "",
            "",
            row.price,
            row.commission_rate,
            group_id,
            &row.account_name,
            "file-import",
        )?;
        if is_new {
            inserted += 1;
        } else {
            skipped += 1;
        }
    }

    Ok(ImportSummary {
        file: path.to_string_lossy().to_string(),
        parsed_rows: rows.len(),
        inserted,
        skipped,
        invalid,
    })
}

fn clean_pid(raw: &str) -> String {
    raw.trim()
        .trim_end_matches(".0")
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect()
}

fn parse_csv(path: &Path) -> Result<Vec<ImportRow>> {
    let mut rdr = csv::ReaderBuilder::new()
        .flexible(true)
        .from_path(path)
        .with_context(|| format!("Failed to open CSV: {}", path.display()))?;
    let headers = rdr.headers()?.clone();
    let (pid_idx, acc_idx, name_idx, price_idx, comm_idx) = map_headers(&headers.iter().collect::<Vec<_>>());
    let mut out = Vec::new();
    for rec in rdr.records() {
        let r = rec?;
        let pid = r.get(pid_idx).unwrap_or("").trim().to_string();
        if pid.is_empty() {
            continue;
        }
        let acc = acc_idx.and_then(|i| r.get(i)).unwrap_or("").trim().to_string();
        let name = name_idx.and_then(|i| r.get(i)).unwrap_or("").trim().to_string();
        let price = price_idx
            .and_then(|i| r.get(i))
            .and_then(|s| s.trim().parse::<f64>().ok())
            .unwrap_or(0.0);
        let comm = comm_idx
            .and_then(|i| r.get(i))
            .and_then(|s| s.trim().trim_end_matches('%').parse::<f64>().ok())
            .map(|c| if c > 1.0 { c / 100.0 } else { c })
            .unwrap_or(0.0);
        out.push(ImportRow {
            product_id: pid,
            account_name: acc,
            product_name: name,
            price,
            commission_rate: comm,
        });
    }
    Ok(out)
}

fn parse_excel(path: &Path) -> Result<Vec<ImportRow>> {
    let mut wb = open_workbook_auto(path)
        .with_context(|| format!("Failed to open workbook: {}", path.display()))?;
    let sheet = wb
        .sheet_names()
        .first()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("Workbook has no sheets"))?;
    let range = wb.worksheet_range(&sheet)?;
    let mut rows_iter = range.rows();
    let header_row = match rows_iter.next() {
        Some(r) => r,
        None => return Ok(vec![]),
    };
    let header_strs: Vec<String> = header_row.iter().map(|c| c.to_string()).collect();
    let header_refs: Vec<&str> = header_strs.iter().map(|s| s.as_str()).collect();
    let (pid_idx, acc_idx, name_idx, price_idx, comm_idx) = map_headers(&header_refs);

    let mut out = Vec::new();
    for r in rows_iter {
        let pid = r.get(pid_idx).map(|c| c.to_string()).unwrap_or_default();
        if pid.trim().is_empty() {
            continue;
        }
        let acc = acc_idx.and_then(|i| r.get(i)).map(|c| c.to_string()).unwrap_or_default();
        let name = name_idx.and_then(|i| r.get(i)).map(|c| c.to_string()).unwrap_or_default();
        let price = price_idx
            .and_then(|i| r.get(i))
            .and_then(|c| c.to_string().trim().parse::<f64>().ok())
            .unwrap_or(0.0);
        let comm = comm_idx
            .and_then(|i| r.get(i))
            .and_then(|c| c.to_string().trim().trim_end_matches('%').parse::<f64>().ok())
            .map(|c| if c > 1.0 { c / 100.0 } else { c })
            .unwrap_or(0.0);
        out.push(ImportRow {
            product_id: pid,
            account_name: acc.trim().to_string(),
            product_name: name.trim().to_string(),
            price,
            commission_rate: comm,
        });
    }
    Ok(out)
}

fn map_headers(headers: &[&str]) -> (usize, Option<usize>, Option<usize>, Option<usize>, Option<usize>) {
    let mut pid = 0usize;
    let mut acc = None;
    let mut name = None;
    let mut price = None;
    let mut comm = None;
    for (i, h) in headers.iter().enumerate() {
        let k = h.trim().to_lowercase();
        if k.contains("商品id") || k == "product_id" || k == "productid" || k == "id" {
            pid = i;
        } else if k.contains("账户") || k.contains("account") {
            acc = Some(i);
        } else if k.contains("商品名") || k.contains("名称") || k == "name" || k == "title" {
            name = Some(i);
        } else if k.contains("价") || k == "price" {
            price = Some(i);
        } else if k.contains("佣金") || k.contains("commission") {
            comm = Some(i);
        }
    }
    (pid, acc, name, price, comm)
}
