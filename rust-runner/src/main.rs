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
    let outcome = Runtime::make()
        .limits(Limits {
            max_objects,
            timeout_ms: Some(request.options.timeout_ms.get()),
            ..Default::default()
        })
        .execute(request.source.as_str());
    match outcome.result {
        Ok(value) => println!(
            "{{\"ok\":true,\"valueTruncated\":{},\"value\":{}}}",
            outcome.value_truncated,
            value.to_json_string()
        ),
        Err(error) => {
            let mut diagnostic =
                json!({ "kind": error.kind.name(), "message": error.message_lossy() });
            if let Some((line, column)) = error.location {
                diagnostic["location"] = json!({ "line": line, "column": column });
            }
            println!("{}", json!({ "ok": false, "error": diagnostic }));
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
