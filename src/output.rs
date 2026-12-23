use serde::Serialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize)]
pub struct Envelope<T: Serialize> {
    pub ok: bool,
    pub command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
}

pub fn emit_ok<T: Serialize>(command: &str, data: &T, json_mode: bool, human: impl FnOnce(&T) -> String) {
    if json_mode {
        let env = Envelope {
            ok: true,
            command: command.to_string(),
            data: Some(data),
            error: None,
        };
        println!("{}", serde_json::to_string_pretty(&env).unwrap_or_else(|_| "{}".into()));
    } else {
        println!("{}", human(data));
    }
}

pub fn emit_err(command: &str, code: &str, message: &str, json_mode: bool) {
    if json_mode {
        let env: Envelope<Value> = Envelope {
            ok: false,
            command: command.to_string(),
            data: None,
            error: Some(ErrorBody {
                code: code.to_string(),
                message: message.to_string(),
            }),
        };
        println!("{}", serde_json::to_string_pretty(&env).unwrap_or_else(|_| "{}".into()));
    } else {
        eprintln!("[ERROR] {}: {} ({})", command, message, code);
    }
}

pub fn api_ok<T: Serialize>(data: T) -> Value {
    json!({
        "code": 0,
        "msg": "ok",
        "data": data
    })
}

pub fn api_err(code: i32, msg: &str) -> Value {
    json!({
        "code": code,
        "msg": msg,
        "data": Value::Null
    })
}
