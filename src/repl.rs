//! Interactive CLI-Anything REPL for `cli-anything-doubao`.

use crate::cli::{dispatch, Cli};
use anyhow::Result;
use clap::Parser;
use rustyline::error::ReadlineError;
use rustyline::DefaultEditor;
use std::path::PathBuf;

pub async fn run_repl(
    config: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    initial_json: bool,
) -> Result<()> {
    let mut rl = DefaultEditor::new()?;
    let mut json_mode = initial_json;

    println!("============================================================");
    println!("  cli-anything-doubao v{} (Rust Agent-Native Harness)", env!("CARGO_PKG_VERSION"));
    println!("  Type 'help' for commands, 'json on|off' to toggle JSON, 'exit' to quit.");
    println!("============================================================");

    loop {
        let prompt = if json_mode { "doubao[json]> " } else { "doubao> " };
        match rl.readline(prompt) {
            Ok(line) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let _ = rl.add_history_entry(trimmed);
                match trimmed {
                    "exit" | "quit" | "q" => break,
                    "json on" => {
                        json_mode = true;
                        println!("JSON output enabled.");
                        continue;
                    }
                    "json off" => {
                        json_mode = false;
                        println!("Human output enabled.");
                        continue;
                    }
                    "help" => {
                        print_repl_help();
                        continue;
                    }
                    _ => {}
                }

                let mut argv = vec!["cli-anything-doubao".to_string()];
                if json_mode {
                    argv.push("--json".to_string());
                }
                if let Some(ref c) = config {
                    argv.push("--config".to_string());
                    argv.push(c.to_string_lossy().to_string());
                }
                if let Some(ref d) = data_dir {
                    argv.push("--data-dir".to_string());
                    argv.push(d.to_string_lossy().to_string());
                }
                argv.extend(split_shell_args(trimmed));

                match Cli::try_parse_from(&argv) {
                    Ok(parsed) => {
                        if let Err(e) = Box::pin(dispatch(parsed)).await {
                            crate::output::emit_err("repl", "RUNTIME_ERROR", &e.to_string(), json_mode);
                        }
                    }
                    Err(e) => {
                        eprintln!("{}", e);
                    }
                }
            }
            Err(ReadlineError::Interrupted) | Err(ReadlineError::Eof) => break,
            Err(e) => {
                eprintln!("REPL error: {}", e);
                break;
            }
        }
    }
    Ok(())
}

fn split_shell_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut quote_char = '"';
    for ch in input.chars() {
        if in_quotes {
            if ch == quote_char {
                in_quotes = false;
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            in_quotes = true;
            quote_char = ch;
        } else if ch.is_whitespace() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn print_repl_help() {
    println!(
        r#"Command Groups:
  config     show | init | set <dot.key> <val> | check-deps
  dashboard  overview | pnl | ranking | orders | seed-demo
  product    pool-list | pool-add | mine-list | mine-add | mine-remove | group-list | group-create | import | push-mark | push-claim
  blacklist  product-list | product-add | word-list | word-add | word-scan <text> | influencer-list | influencer-add | influencer-check <names...>
  qianchuan  roi --commission 25 | accounts | account-add | plans | rules | rule-set | rule-eval | plan-rebuild | notifications
  media      textclean <path> | p2v <dir> -o out.mp4 | mosaic <dir> -o out.mp4 | mix-audio <vid> -o out.mp4 | probe <file>
  publish    login | login-status | upload <mp4> | quotas | plan <dir> | records
  serve      --host 127.0.0.1 --port 8765
  json on|off | exit"#
    );
}
