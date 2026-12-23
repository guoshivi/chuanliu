use clap::Parser;
use cli_anything_doubao::cli::{dispatch, Cli};
use cli_anything_doubao::output::emit_err;
use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    let raw_args: Vec<String> = std::env::args().collect();
    let json_flag = raw_args.iter().any(|a| a == "--json" || a == "-j");

    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(e) => {
            if e.use_stderr() {
                if json_flag {
                    emit_err("cli", "USAGE_ERROR", &e.to_string(), true);
                } else {
                    eprintln!("{}", e);
                }
                return ExitCode::from(2);
            } else {
                println!("{}", e);
                return ExitCode::SUCCESS;
            }
        }
    };

    if let Err(err) = dispatch(cli).await {
        emit_err("cli", "RUNTIME_ERROR", &err.to_string(), json_flag);
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
