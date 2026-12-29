//! Validate the actual operation against the descriptor issued at dispatch.
//! Never accept a capability from guest headers or replay a previous grant.
use mosetta_host_api::{HttpRequest, InvocationGrant};
use serde_json::Value;

pub(super) fn header<'a>(req: &'a HttpRequest, key: &str) -> Option<&'a str> {
    let mut values = req
        .headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case(key));
    let first = values.next()?.1.as_str();
    values.next().is_none().then_some(first)
}

pub fn allows(grant: &InvocationGrant, target: &str, req: &HttpRequest) -> bool {
    if grant
        .spec()
        .allowed_bindings
        .iter()
        .any(|b| b.strip_prefix("INVOKE:") == Some(target))
    {
        return true;
    }
    matched(&grant.scope().delegations, target, req).is_some()
}

pub(super) fn matched<'a>(
    issued: &'a [Value],
    target: &str,
    req: &HttpRequest,
) -> Option<&'a Value> {
    let kind = req
        .url
        .strip_prefix("https://cap.internal/__mosetta_rt_cap__/")?;
    let read_json = |name| header(req, name).and_then(|s| serde_json::from_str::<Value>(s).ok());
    let payload = match kind {
        "store" if req.method == "POST" => read_json("x-mosetta-cap-grant"),
        "fetcher" => read_json("x-mosetta-cap-props"),
        "secrets" | "telemetry" if req.method == "POST" => {
            // The body and the receiving JS must agree on the exact properties.
            serde_json::from_slice::<Value>(&req.body)
                .ok()
                .map(|v| v["props"].clone())
        }
        _ => None,
    };
    let props = payload?;
    issued.iter().find(|cap| {
        cap["target"] == target
            && cap["__mosettaCap"] == kind
            && match kind {
                "store" => cap["grant"] == props && !props.is_null(),
                "fetcher" => {
                    cap["props"] == props
                        && cap["service"]
                            .as_str()
                            .is_some_and(|s| Some(s) == header(req, "x-mosetta-cap-kind"))
                }
                _ => cap["props"] == props,
            }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosetta_host_api::{CallScope, GrantSpec};
    use serde_json::json;

    #[test]
    fn delegates_only_the_issued_target_operation_and_arguments() {
        let scope = CallScope {
            delegations: vec![
                json!({"target":"bridge","__mosettaCap":"store","grant":{"project":"a"}}),
                json!({"target":"bridge","__mosettaCap":"secrets","props":{"project":"a"}}),
                json!({"target":"bridge","__mosettaCap":"fetcher","service":"Allowed","props":{}}),
            ]
            .into(),
            ..Default::default()
        };
        let grant = InvocationGrant::scoped(GrantSpec::default(), scope);
        let mut request = HttpRequest::get("https://cap.internal/__mosetta_rt_cap__/store");
        request.method = "POST".into();
        request
            .headers
            .push(("X-Mosetta-Cap-Grant".into(), r#"{"project":"a"}"#.into()));
        assert!(allows(&grant, "bridge", &request));
        assert!(!allows(&grant, "other", &request));
        request
            .headers
            .push(("x-mosetta-cap-grant".into(), r#"{"project":"b"}"#.into()));
        assert!(!allows(&grant, "bridge", &request));
        request.headers.remove(0);
        assert!(!allows(&grant, "bridge", &request));
        request.url = "https://cap.internal/__mosetta_rt_cap__/secrets".into();
        request.body = br#"{"props":{"project":"a"}}"#.to_vec();
        assert!(allows(&grant, "bridge", &request));
        request.body = br#"{"props":{"project":"b"}}"#.to_vec();
        assert!(!allows(&grant, "bridge", &request));
        request.url = "https://cap.internal/__mosetta_rt_cap__/fetcher".into();
        request.headers = vec![
            ("x-mosetta-cap-kind".into(), "Allowed".into()),
            ("x-mosetta-cap-props".into(), "{}".into()),
        ];
        assert!(allows(&grant, "bridge", &request));
        request.headers[0].1 = "Other".into();
        assert!(!allows(&grant, "bridge", &request));
    }
}
