use forkscript::{Limits, Runtime};
use serde::Deserialize;
use serde_json::json;
use std::io;
use std::num::NonZeroU64;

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
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let request: Request = serde_json::from_reader(io::stdin().lock())?;
    let outcome = Runtime::make()
        .limits(Limits {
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
