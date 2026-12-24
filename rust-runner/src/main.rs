use forkscript::{Limits, Runtime};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, Read};
use std::num::{NonZeroU64, NonZeroUsize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    source: String,
    options: Options,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Options {
    timeout_ms: NonZeroU64,
    max_live_objects: Option<NonZeroUsize>,
    #[serde(default)]
    now_ms: i64,
    #[serde(default)]
    seed: u64,
}

fn diagnostic(error: &forkscript::Diagnostic) -> serde_json::Value {
    let mut value = json!({ "kind": error.kind.name(), "message": error.message_lossy() });
    if let Some((line, column)) = error.location {
        value["location"] = json!({ "line": line, "column": column });
    }
    value
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Decode directly from a contiguous buffer instead of iterating stdin byte by byte.
    let mut input = Vec::new();
    io::stdin().lock().read_to_end(&mut input)?;
    let request: Request = serde_json::from_slice(&input)?;
    let max_objects = request.options.max_live_objects.map(NonZeroUsize::get);
    if max_objects.is_some_and(|limit| limit > forkscript::LIMIT_CEILING) {
        return Err("maxLiveObjects exceeds the ForkScript limit".into());
    }
    let Options { now_ms, seed, .. } = request.options;
    if now_ms.unsigned_abs() > 8_640_000_000_000_000 || seed > 9_007_199_254_740_991 {
        return Err("nowMs must be in the Date range and seed must be a safe integer".into());
    }
    let outcome = Runtime::make()
        .deterministic(now_ms, seed)
        .limits(Limits {
            max_objects,
            timeout_ms: Some(request.options.timeout_ms.get()),
            ..Default::default()
        })
        .execute(request.source.as_str());
    match outcome.result {
        Ok(value) => println!(
            "{{\"ok\":true,\"valueTruncated\":{},\"warnings\":{},\"value\":{}}}",
            outcome.value_truncated,
            json!(outcome.warnings.iter().map(diagnostic).collect::<Vec<_>>()),
            value.to_json_string()
        ),
        Err(error) => {
            println!("{}", json!({ "ok": false, "error": diagnostic(&error) }));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_request_keeps_the_default_object_limit() {
        let request: Request =
            serde_json::from_str(r#"{"source":"return 1","options":{"timeoutMs":100}}"#).unwrap();
        assert!(request.options.max_live_objects.is_none());
        assert_eq!((request.options.now_ms, request.options.seed), (0, 0));
    }

    #[test]
    fn accepts_only_positive_integer_object_limits() {
        let options: Options =
            serde_json::from_str(r#"{"timeoutMs":100,"maxLiveObjects":12345}"#).unwrap();
        assert_eq!(options.max_live_objects.unwrap().get(), 12345);
        for value in ["0", "-1", "1.5"] {
            let json = format!(r#"{{"timeoutMs":100,"maxLiveObjects":{value}}}"#);
            assert!(serde_json::from_str::<Options>(&json).is_err());
        }
    }
}
