use mosetta_sql::{SqlEngine, SqlEngineConfig};
use mosetta_storage::{SqlMutableObjects, WriteMutableObject};
use std::sync::Arc;
use tempfile::TempDir;

const KEY: &str = "projects/cas/index.json";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn independent_sql_writers_respect_existence_and_version_even_after_purge() {
    let dir = TempDir::new().unwrap();
    let sql = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
    let pointers = SqlMutableObjects::new(sql.clone(), "registry");
    pointers.ensure_schema().await.unwrap();
    let mut previous: Option<String> = None;
    for rev in 0..2 {
        let start = Arc::new(tokio::sync::Barrier::new(8));
        let mut writers = Vec::new();
        for id in 0..8 {
            let client = SqlMutableObjects::new(sql.clone(), "registry");
            let start = start.clone();
            let data = WriteMutableObject {
                body: Some(vec![rev, id]),
                if_match: previous.clone(),
                if_none_match: previous.is_none().then(|| "*".into()),
                ..Default::default()
            };
            writers.push(tokio::spawn(async move {
                start.wait().await;
                client.write("code", KEY, data).await.unwrap()
            }));
        }
        let mut winners = Vec::new();
        for writer in writers {
            if let Some(written) = writer.await.unwrap() {
                winners.push(written);
            }
        }
        assert_eq!(winners.len(), 1);
        assert_eq!(
            pointers.read("code", KEY).await.unwrap().as_ref(),
            winners.first()
        );
        previous = winners[0].etag.clone();
    }

    // A stale update must never resurrect a purged pointer.
    assert_eq!(pointers.purge_glob("code", KEY).await.unwrap(), 1);
    let stale = WriteMutableObject {
        body: Some(b"stale".to_vec()),
        if_match: previous,
        ..Default::default()
    };
    assert!(pointers.write("code", KEY, stale).await.unwrap().is_none());
    assert!(pointers.read("code", KEY).await.unwrap().is_none());
}
