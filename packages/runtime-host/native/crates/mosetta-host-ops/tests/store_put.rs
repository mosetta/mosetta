use mosetta_host_api::{
    EngineError, HostOpRequest, HostOpResponse, HostOps, InvocationGrant, MockHostOps,
};
use mosetta_host_ops::{RealHostOps, RealHostOpsConfig};
use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{
    ObjectStore, ObjectStoreConfig, PutOptions, ReadOptions, SqlMutableObjects, StorageError,
    WriteMutableObject,
};
use serde_json::{Value, json};
use std::sync::Arc;
use tempfile::TempDir;

const FILE: &str = "projects/demo/release.js";
const POINTER: &str = "projects/demo/index.json";

struct Fixture {
    host: Arc<RealHostOps>,
    store: Arc<ObjectStore>,
    sql: Arc<SqlEngine>,
    grant: Arc<InvocationGrant>,
    _dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path().join("sql"))).unwrap();
        let store = ObjectStore::open(ObjectStoreConfig::new(dir.path().join("store"))).unwrap();
        let host = RealHostOps::new(sql.clone(), store.clone(), Default::default()).unwrap();
        Self {
            host,
            store,
            sql,
            grant: InvocationGrant::for_project("demo", 100),
            _dir: dir,
        }
    }

    fn pointers(&self) -> SqlMutableObjects {
        SqlMutableObjects::new(self.sql.clone(), "registry")
    }

    async fn call(&self, request: HostOpRequest) -> Value {
        let HostOpResponse::Json(value) = self.host.invoke(&self.grant, request).await.unwrap()
        else {
            panic!("expected JSON")
        };
        value
    }

    async fn get(&self, key: &str) -> Value {
        self.call(HostOpRequest::StoreGet {
            bucket: None,
            key: key.into(),
        })
        .await
    }
}

fn put(key: &str, value: &str, etag: Option<&str>, create: Option<&str>) -> HostOpRequest {
    HostOpRequest::StorePut {
        bucket: None,
        key: key.into(),
        body: value.as_bytes().to_vec(),
        content_type: Some("application/json".into()),
        if_match: etag.map(String::from),
        if_none_match: create.map(String::from),
        cache_control: Some("private, max-age=3".into()),
    }
}

fn conflict() -> Value {
    json!({"ok": false, "preconditionFailed": true, "size": 0})
}

#[tokio::test]
async fn put_checks_conditions_and_metadata_without_changing_conflicting_objects() {
    let f = Fixture::new();
    for key in [FILE, POINTER] {
        assert_eq!(
            f.call(put(key, "missing", Some("*"), None)).await,
            conflict()
        );
        let inserted = f.call(put(key, "first", None, Some("*"))).await;
        assert_eq!(inserted["ok"], true);
        let etag = inserted["etag"].as_str().unwrap();
        assert_eq!(f.call(put(key, "again", None, Some("*"))).await, conflict());
        assert_eq!(
            f.call(put(key, "stale", Some("\"wrong\""), None)).await,
            conflict()
        );
        assert_eq!(f.get(key).await["body"], "first");
        let next = f.call(put(key, "next", Some(etag), None)).await;
        assert_eq!(next["ok"], true);
        assert_ne!(next["etag"], etag);
        assert_eq!(
            f.call(put(key, "stale", Some(etag), None)).await,
            conflict()
        );
        assert_eq!(f.get(key).await["body"], "next");
        assert_eq!(f.call(put(key, "last", Some("*"), None)).await["ok"], true);
    }
    let file = f
        .store
        .head("code", FILE, ReadOptions::default())
        .await
        .unwrap();
    let pointer = f.pointers().read("code", POINTER).await.unwrap().unwrap();
    assert_eq!(file.cache_control, "private, max-age=3");
    assert_eq!(pointer.cache_control.as_deref(), Some("private, max-age=3"));
}

#[tokio::test]
async fn legacy_file_is_a_fallback_only_until_sql_has_a_row_even_a_tombstone() {
    let f = Fixture::new();
    let legacy = f
        .store
        .put_bytes("code", POINTER, b"old", PutOptions::default())
        .await
        .unwrap();
    for request in [
        put(POINTER, "a", None, Some("*")),
        put(POINTER, "b", Some("stale"), None),
    ] {
        assert_eq!(f.call(request).await, conflict());
        assert!(f.pointers().read("code", POINTER).await.unwrap().is_none());
        assert_eq!(f.get(POINTER).await["body"], "old");
    }
    let migrated = f.call(put(POINTER, "sql", Some(&legacy.etag), None)).await;
    assert_eq!(migrated["ok"], true);
    assert!(matches!(
        f.store.head("code", POINTER, ReadOptions::default()).await,
        Err(StorageError::NotFound)
    ));
    f.store
        .put_bytes("code", POINTER, b"old", PutOptions::default())
        .await
        .unwrap();
    assert_eq!(
        f.call(put(POINTER, "a", Some(&legacy.etag), None)).await,
        conflict()
    );
    assert_eq!(f.get(POINTER).await["body"], "sql");
    f.pointers()
        .write("code", POINTER, WriteMutableObject::default())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        f.call(put(POINTER, "b", Some(&legacy.etag), None)).await,
        conflict()
    );
    assert_eq!(f.get(POINTER).await["found"], false);
    assert_eq!(
        f.store
            .head("code", POINTER, ReadOptions::default())
            .await
            .unwrap()
            .etag,
        legacy.etag
    );
    assert_eq!(
        f.call(put(POINTER, "new", None, Some("*"))).await["ok"],
        true
    );
    assert_eq!(f.get(POINTER).await["body"], "new");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn competing_creates_and_replacements_each_have_one_winner() {
    let f = Arc::new(Fixture::new());
    for key in [FILE, POINTER] {
        let mut etag: Option<String> = None;
        for round in 0..2 {
            let barrier = Arc::new(tokio::sync::Barrier::new(8));
            let mut writers = Vec::new();
            for i in 0..8 {
                let f = f.clone();
                let barrier = barrier.clone();
                let value = format!("{round}-{i}");
                let request = put(key, &value, etag.as_deref(), etag.is_none().then_some("*"));
                writers.push(tokio::spawn(async move {
                    barrier.wait().await;
                    (value, f.call(request).await)
                }));
            }
            let mut winners = Vec::new();
            for writer in writers {
                let (value, result) = writer.await.unwrap();
                if result["ok"] == true {
                    winners.push(value);
                    etag = Some(result["etag"].as_str().unwrap().to_owned());
                } else {
                    assert_eq!(result, conflict());
                }
            }
            assert_eq!(winners.len(), 1);
            assert_eq!(f.get(key).await["body"], winners[0]);
        }
    }
}

#[tokio::test]
async fn unsupported_conditions_and_read_only_grants_fail_closed() {
    let f = Fixture::new();
    let replica = RealHostOps::new(
        f.sql.clone(),
        f.store.clone(),
        RealHostOpsConfig {
            replica: true,
            ..Default::default()
        },
    )
    .unwrap();
    let mock = MockHostOps::new();
    for key in [FILE, POINTER] {
        for (tag, absent) in [
            (Some("etag"), Some("*")),
            (Some(""), None),
            (Some("\"\""), None),
            (Some("W/\"etag\""), None),
            (Some("\"a\",\"b\""), None),
            (None, Some("etag")),
            (None, Some("")),
        ] {
            assert!(matches!(
                f.host.invoke(&f.grant, put(key, "bad", tag, absent)).await,
                Err(EngineError::HostOpError(_))
            ));
        }
        let create = put(key, "bad", None, Some("*"));
        assert!(matches!(
            replica.invoke(&f.grant, create.clone()).await,
            Err(EngineError::CapabilityRevoked { .. })
        ));
        assert!(mock.invoke(&f.grant, create).await.is_err());
        assert_eq!(f.get(key).await["found"], false);
        let old_shape = serde_json::from_value(json!({
            "op":"store_put", "payload": {"bucket":null,"key":key,"body":[65],"content_type":null}
        }))
        .unwrap();
        assert_eq!(f.call(old_shape).await["ok"], true);
    }
}
