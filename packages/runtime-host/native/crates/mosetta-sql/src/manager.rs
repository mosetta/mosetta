use crate::budget::{Capacity, Scope, SqlRequest, input_cost};
use crate::db::{DbRole, NamespaceDb, SharedSqlMetrics, WalHistoryBudget};
use crate::error::SqlError;
use crate::hrana::{
    HranaBatch, HranaBatchResult, HranaPipelineRequest, HranaPipelineResponse,
    execute_hrana_pipeline,
};
use crate::types::{
    NamespaceKind, PreparedSql, QueryPriority, QueryResult, ReadConsistency, SqlEngineConfig,
    SqlMetricsSnapshot, normalize_namespace, validate_namespace,
};
use mosetta_host_api::{Priority, SqlMigration, SqlStatement};
use parking_lot::{Condvar, Mutex};
use rand_core::{OsRng, RngCore};
use serde_json::Value as JsonValue;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};

/// Multi-namespace embedded SQLite manager (`registry.sqlite`, `app_<projectId>.sqlite`, `pal_<hash>.sqlite`).
///
/// Features:
/// - LRU eviction of inactive non-pinned databases with clean `PRAGMA wal_checkpoint(TRUNCATE)` on close.
/// - Dedicated Group Commit writer thread per open primary database (`SAVEPOINT`-isolated batches).
/// - Concurrent `READ_ONLY` WAL reader pools with `prepare_cached` and high/normal priority lanes.
/// - Built-in `_mosetta_migrations`, Hrana v2 pipeline support, and WAL-frame mTLS replication hooks.
pub struct SqlEngine {
    config: SqlEngineConfig,
    default_role: DbRole,
    dbs: Mutex<HashMap<String, Arc<NamespaceDb>>>,
    owner: Weak<Self>,
    capacity: Arc<Capacity>,
    // true while opening, false while evicting. Never held across filesystem I/O.
    transitions: Mutex<HashMap<String, bool>>,
    changed: Condvar,
    metrics: Arc<SharedSqlMetrics>,
    wal_budget: Arc<WalHistoryBudget>,
    total_evictions: AtomicU64,
}

// WAL history and LSNs live only as long as the open writer. Reusing a
// generation after reopening could acknowledge a different history at the
// same LSN. Keep zero for a replica without a snapshot, one for legacy
// writers, and leave headroom for managed handoffs.
fn new_writer_generation() -> Result<u64, SqlError> {
    let mut bytes = [0u8; 8];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|e| SqlError::Replication(format!("cannot initialize writer generation: {e}")))?;
    Ok((u64::from_le_bytes(bytes) >> 1) + 2)
}

impl SqlEngine {
    pub fn open_primary(config: SqlEngineConfig) -> Result<Arc<Self>, SqlError> {
        std::fs::create_dir_all(&config.data_dir)?;
        let wal_budget = WalHistoryBudget::new(config.wal_history_max_bytes);
        let engine = Arc::new_cyclic(|owner| Self {
            owner: owner.clone(),
            capacity: Arc::new(Capacity::default()),
            transitions: Mutex::new(HashMap::new()),
            changed: Condvar::new(),
            config,
            default_role: DbRole::Primary,
            dbs: Mutex::new(HashMap::new()),
            metrics: Arc::new(SharedSqlMetrics::default()),
            wal_budget: wal_budget.clone(),
            total_evictions: AtomicU64::new(0),
        });
        let weak = Arc::downgrade(&engine);
        wal_budget.set_evict_hook(Arc::new(move |excess_bytes| {
            if let Some(eng) = weak.upgrade() {
                eng.evict_wal_history_bytes(excess_bytes);
            }
        }));
        Ok(engine)
    }

    pub fn open_replica(config: SqlEngineConfig) -> Result<Arc<Self>, SqlError> {
        std::fs::create_dir_all(&config.data_dir)?;
        let wal_budget = WalHistoryBudget::new(config.wal_history_max_bytes);
        let engine = Arc::new_cyclic(|owner| Self {
            owner: owner.clone(),
            capacity: Arc::new(Capacity::default()),
            transitions: Mutex::new(HashMap::new()),
            changed: Condvar::new(),
            config,
            default_role: DbRole::Replica,
            dbs: Mutex::new(HashMap::new()),
            metrics: Arc::new(SharedSqlMetrics::default()),
            wal_budget: wal_budget.clone(),
            total_evictions: AtomicU64::new(0),
        });
        let weak = Arc::downgrade(&engine);
        wal_budget.set_evict_hook(Arc::new(move |excess_bytes| {
            if let Some(eng) = weak.upgrade() {
                eng.evict_wal_history_bytes(excess_bytes);
            }
        }));
        Ok(engine)
    }

    pub fn config(&self) -> &SqlEngineConfig {
        &self.config
    }

    /// Total bytes currently held across all open databases' in-memory WAL histories.
    pub fn wal_history_bytes(&self) -> usize {
        self.wal_budget.used_bytes()
    }

    /// Enable or disable engine-wide WAL history retention for incremental WAL backups.
    pub fn set_incremental_backup_enabled(&self, enabled: bool) {
        self.wal_budget.set_incremental_backup_enabled(enabled);
        if !enabled {
            let dbs: Vec<Arc<NamespaceDb>> = self.dbs.lock().values().cloned().collect();
            for db in dbs {
                db.set_wal_history_retained(false);
            }
        }
    }

    fn evict_wal_history_bytes(&self, target_bytes: usize) {
        let mut remaining = target_bytes;
        if remaining == 0 {
            return;
        }
        let mut dbs: Vec<(usize, Arc<NamespaceDb>)> = {
            let map = self.dbs.lock();
            map.values()
                .map(|db| (db.wal_history_bytes(), db.clone()))
                .filter(|(b, _)| *b > 0)
                .collect()
        };
        // Evict from databases holding the most buffered WAL bytes first so no single DB
        // starves siblings under the global byte budget.
        dbs.sort_by_key(|a| std::cmp::Reverse(a.0));
        for (_, db) in dbs {
            if remaining == 0 {
                break;
            }
            let freed = db.evict_oldest_wal_bytes(remaining);
            remaining = remaining.saturating_sub(freed);
        }
    }

    /// Resolve the on-disk `.sqlite` file path for a validated and normalized namespace.
    pub fn db_path(&self, namespace: &str) -> Result<PathBuf, SqlError> {
        let canonical = normalize_namespace(namespace)?;
        Ok(self.config.data_dir.join(format!("{canonical}.sqlite")))
    }

    fn cached(&self, canonical: &str) -> Option<Arc<NamespaceDb>> {
        let db = self.dbs.lock().get(canonical)?.clone();
        db.touch();
        Some(db)
    }

    /// Keep cold opens and checkpoints off the async executor. A hit takes only
    /// the short map lock even if another namespace is blocked in sqlite3_open.
    pub(crate) async fn open_async(&self, namespace: &str) -> Result<Arc<NamespaceDb>, SqlError> {
        self.open_for_scope(namespace, None).await
    }

    async fn open_for_scope(
        &self,
        namespace: &str,
        scope: Option<Arc<Scope>>,
    ) -> Result<Arc<NamespaceDb>, SqlError> {
        let canonical = normalize_namespace(namespace)?;
        if let Some(db) = self.cached(&canonical) {
            return Ok(db);
        }
        let owner = self.owner.upgrade().ok_or(SqlError::Closed)?;
        tokio::task::spawn_blocking(move || {
            // A dropped JoinHandle cannot cancel a pending cold open.
            if let Some(scope) = &scope {
                scope.check()?;
            }
            owner.get_or_open(&canonical)
        })
        .await
        .map_err(|_| SqlError::Closed)?
    }

    /// Reserve one opening per canonical name. Do not retire an in-use writer.
    pub fn get_or_open(&self, namespace: &str) -> Result<Arc<NamespaceDb>, SqlError> {
        let canonical = normalize_namespace(namespace)?;
        if let Some(db) = self.cached(&canonical) {
            return Ok(db);
        }
        let kind = NamespaceKind::classify(&canonical)?;
        let evicted = {
            let mut transitions = self.transitions.lock();
            while transitions.contains_key(&canonical) {
                self.changed.wait(&mut transitions);
            }
            let mut map = self.dbs.lock();
            if let Some(db) = map.get(&canonical) {
                db.touch();
                return Ok(db.clone());
            }
            let opening = transitions
                .iter()
                .filter(|(k, opening)| **opening && *k != "registry")
                .count();
            let count = map.len() - usize::from(map.contains_key("registry")) + opening;
            let victim = if !kind.is_pinned() && count >= self.config.max_open_dbs {
                let key = map
                    .iter()
                    .filter(|(k, db)| {
                        *k != "registry" && Arc::strong_count(db) == 1 && !db.has_active_reads()
                    })
                    .min_by_key(|(_, db)| db.last_used_ms())
                    .map(|(k, _)| k.clone())
                    .ok_or(SqlError::Capacity)?;
                transitions.insert(key.clone(), false);
                self.total_evictions.fetch_add(1, Ordering::Relaxed);
                map.remove(&key)
            } else {
                None
            };
            transitions.insert(canonical.clone(), true);
            victim
        };
        if let Some(old) = evicted {
            old.close_sync();
            self.transitions.lock().remove(&old.namespace);
            self.changed.notify_all();
        }
        let path = self.config.data_dir.join(format!("{canonical}.sqlite"));
        let result = (|| {
            let mut ns_cfg = self.config.clone();
            if matches!(kind, NamespaceKind::Registry) {
                ns_cfg.readers_per_db = ns_cfg.readers_per_db.max(8);
                ns_cfg.high_priority_readers_per_db = ns_cfg.high_priority_readers_per_db.max(4);
            }

            let db = match self.default_role {
                DbRole::Primary => NamespaceDb::open_primary(
                    canonical.clone(),
                    path,
                    ns_cfg,
                    self.metrics.clone(),
                    self.wal_budget.clone(),
                    new_writer_generation()?,
                    0,
                )?,
                DbRole::Replica => NamespaceDb::open_replica(
                    canonical.clone(),
                    path,
                    ns_cfg,
                    self.metrics.clone(),
                    self.wal_budget.clone(),
                )?,
            };
            let arc = Arc::new(db);
            self.dbs.lock().insert(canonical.clone(), arc.clone());
            Ok(arc)
        })();
        self.transitions.lock().remove(&canonical);
        self.changed.notify_all();
        result
    }

    pub fn open_namespaces(&self) -> Vec<String> {
        self.dbs.lock().keys().cloned().collect()
    }

    /// Discover all canonical database namespaces present in memory or on disk in `data_dir`.
    /// Places `registry` first when present, followed by sorted `app_*`, `internal_*`, `pal_*`, etc.
    pub fn list_all_namespaces(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        for ns in self.open_namespaces() {
            if let Ok(norm) = normalize_namespace(&ns) {
                set.insert(norm);
            }
        }
        if let Ok(entries) = std::fs::read_dir(&self.config.data_dir) {
            for entry in entries.flatten() {
                if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    continue;
                }
                let fname = entry.file_name();
                let Some(name) = fname.to_str() else {
                    continue;
                };
                if name.starts_with('.') {
                    continue;
                }
                if let Some(stem) = name.strip_suffix(".sqlite")
                    && validate_namespace(stem).is_ok()
                    && let Ok(norm) = normalize_namespace(stem)
                {
                    set.insert(norm);
                }
            }
        }
        let mut out = Vec::with_capacity(set.len());
        if set.remove("registry") {
            out.push("registry".to_string());
        }
        out.extend(set);
        out
    }

    /// Return `(namespace, generation, lsn)` for all known namespaces (open + on-disk).
    pub fn namespace_positions(&self) -> Vec<(String, u64, u64)> {
        let all = self.list_all_namespaces();
        let open_map: HashMap<String, (u64, u64)> = {
            let map = self.dbs.lock();
            map.iter()
                .map(|(k, db)| (k.clone(), (db.current_generation(), db.current_lsn())))
                .collect()
        };
        all.into_iter()
            .map(|ns| {
                let (gen_id, lsn) = open_map.get(&ns).copied().unwrap_or((0, 0));
                (ns, gen_id, lsn)
            })
            .collect()
    }

    fn scope(
        &self,
        namespace: &str,
        request: SqlRequest,
        count: usize,
        bytes: usize,
    ) -> Result<Arc<Scope>, SqlError> {
        request.check()?;
        let ns = normalize_namespace(namespace).map_err(|_| SqlError::Denied)?;
        if !request.system
            && matches!(
                NamespaceKind::classify(&ns)?,
                NamespaceKind::Registry | NamespaceKind::Internal(_)
            )
        {
            return Err(SqlError::Denied);
        }
        self.capacity
            .admit(request, ns, self.config.capacity, count, bytes)
    }

    pub async fn query_json_scoped(
        &self,
        namespace: &str,
        sql: &str,
        params: &[JsonValue],
        request: SqlRequest,
    ) -> Result<QueryResult, SqlError> {
        self.map_query(namespace, sql, params, request, std::convert::identity)
            .await
    }

    /// Keep the reservation through conversion, including JSON expansion of blobs.
    pub async fn query_response_scoped(
        &self,
        namespace: &str,
        sql: &str,
        params: &[JsonValue],
        request: SqlRequest,
    ) -> Result<JsonValue, SqlError> {
        self.map_query(namespace, sql, params, request, |q| q.to_mosetta_json())
            .await
    }

    async fn map_query<T>(
        &self,
        namespace: &str,
        sql: &str,
        params: &[JsonValue],
        request: SqlRequest,
        map: impl FnOnce(QueryResult) -> T,
    ) -> Result<T, SqlError> {
        self.capacity
            .observe(async {
                let scope = self.scope(namespace, request, 1, input_cost(sql, params)?)?;
                scope
                    .run(async {
                        if sql.contains(';') {
                            let max = if params.is_empty() {
                                scope.req.limits.statements
                            } else {
                                1
                            };
                            if crate::SqlScriptSplitter::split_up_to(sql, max).len() > max {
                                return Err(SqlError::Limit("statement count"));
                            }
                        }
                        let prepared = PreparedSql::from_json(sql, params)?;
                        let priority = NamespaceKind::classify(namespace)?.default_priority();
                        self.open_for_scope(namespace, Some(scope.clone()))
                            .await?
                            .query_scoped(
                                prepared,
                                priority,
                                ReadConsistency::Eventual,
                                Some(scope.clone()),
                            )
                            .await
                            .map(map)
                    })
                    .await
            })
            .await
    }

    pub async fn batch_json_scoped(
        &self,
        namespace: &str,
        statements: &[SqlStatement],
        request: SqlRequest,
    ) -> Result<Vec<QueryResult>, SqlError> {
        self.map_batch(namespace, statements, request, std::convert::identity)
            .await
    }

    /// Keep one shared request budget until the entire response is converted.
    pub async fn batch_response_scoped(
        &self,
        namespace: &str,
        statements: &[SqlStatement],
        request: SqlRequest,
    ) -> Result<JsonValue, SqlError> {
        self.map_batch(namespace, statements, request, |rows| {
            JsonValue::Array(rows.into_iter().map(|q| q.to_mosetta_json()).collect())
        })
        .await
    }

    async fn map_batch<T>(
        &self,
        namespace: &str,
        statements: &[SqlStatement],
        request: SqlRequest,
        map: impl FnOnce(Vec<QueryResult>) -> T,
    ) -> Result<T, SqlError> {
        self.capacity
            .observe(async {
                request.check_count(statements.len())?;
                let mut bytes = 0usize;
                for s in statements {
                    bytes = bytes.saturating_add(input_cost(&s.sql, &s.params)?);
                }
                let scope = self.scope(namespace, request, statements.len(), bytes)?;
                scope
                    .run(async {
                        let mut prepared = Vec::with_capacity(statements.len());
                        for s in statements {
                            if s.sql.contains(';')
                                && crate::SqlScriptSplitter::split_up_to(&s.sql, 1).len() > 1
                            {
                                return Err(SqlError::Limit("statement count"));
                            }
                            prepared.push(PreparedSql::from_json(&s.sql, &s.params)?);
                        }
                        let priority = NamespaceKind::classify(namespace)?
                            .default_priority()
                            .into();
                        self.open_for_scope(namespace, Some(scope.clone()))
                            .await?
                            .batch_scoped(prepared, priority, Some(scope.clone()))
                            .await
                            .map(map)
                    })
                    .await
            })
            .await
    }

    pub async fn migrate_scoped(
        &self,
        namespace: &str,
        migrations: Vec<SqlMigration>,
        request: SqlRequest,
    ) -> Result<Vec<String>, SqlError> {
        self.capacity
            .observe(async {
                if request.read_only {
                    return Err(SqlError::Denied);
                }
                request.check_count(migrations.len())?;
                let bytes = migrations.iter().fold(0usize, |cost, s| {
                    cost.saturating_add(s.sql.len())
                        .saturating_add(s.name.len())
                });
                let scope = self.scope(namespace, request, migrations.len(), bytes)?;
                scope
                    .run(async {
                        let mut remaining = scope.req.limits.statements;
                        for m in &migrations {
                            let count =
                                crate::SqlScriptSplitter::split_up_to(&m.sql, remaining).len();
                            remaining = remaining
                                .checked_sub(count)
                                .ok_or(SqlError::Limit("statement count"))?;
                        }
                        self.open_for_scope(namespace, Some(scope.clone()))
                            .await?
                            .migrate_scoped(migrations, Some(scope.clone()))
                            .await
                    })
                    .await
            })
            .await
    }

    /// Execute a trusted, host-internal JSON-parameterized query.
    pub async fn query_json(
        &self,
        namespace: &str,
        sql: &str,
        params: &[JsonValue],
    ) -> Result<QueryResult, SqlError> {
        let kind = NamespaceKind::classify(namespace)?;
        let prepared = PreparedSql::from_json(sql, params)?;
        self.query_prepared(namespace, prepared, kind.default_priority())
            .await
    }

    pub async fn query_prepared(
        &self,
        namespace: &str,
        stmt: PreparedSql,
        priority: QueryPriority,
    ) -> Result<QueryResult, SqlError> {
        self.query_with_consistency(namespace, stmt, priority, ReadConsistency::Eventual)
            .await
    }

    pub async fn query_with_consistency(
        &self,
        namespace: &str,
        stmt: PreparedSql,
        priority: QueryPriority,
        consistency: ReadConsistency,
    ) -> Result<QueryResult, SqlError> {
        let db = self.open_async(namespace).await?;
        db.query(stmt, priority, consistency).await
    }

    /// Execute an atomic batch of JSON-parameterized statements (used directly by `RealHostOps`).
    pub async fn batch_json(
        &self,
        namespace: &str,
        statements: &[SqlStatement],
    ) -> Result<Vec<QueryResult>, SqlError> {
        let kind = NamespaceKind::classify(namespace)?;
        let mut prepared = Vec::with_capacity(statements.len());
        for s in statements {
            prepared.push(PreparedSql::from_json(&s.sql, &s.params)?);
        }
        self.batch_prepared_with_priority(namespace, prepared, kind.default_priority().into())
            .await
    }

    pub async fn batch_prepared(
        &self,
        namespace: &str,
        statements: Vec<PreparedSql>,
    ) -> Result<Vec<QueryResult>, SqlError> {
        let db = self.open_async(namespace).await?;
        db.batch(statements).await
    }

    pub async fn batch_prepared_with_priority(
        &self,
        namespace: &str,
        statements: Vec<PreparedSql>,
        priority: Priority,
    ) -> Result<Vec<QueryResult>, SqlError> {
        let db = self.open_async(namespace).await?;
        db.batch_with_priority(statements, priority).await
    }

    /// Apply `_mosetta_migrations` idempotently.
    pub async fn migrate(
        &self,
        namespace: &str,
        migrations: Vec<SqlMigration>,
    ) -> Result<Vec<String>, SqlError> {
        let db = self.open_async(namespace).await?;
        db.migrate(migrations).await
    }

    /// Execute a Hrana HTTP v2 pipeline (`/__mosetta_sql__/v2/pipeline`).
    pub async fn hrana_pipeline(
        &self,
        namespace: &str,
        request: HranaPipelineRequest,
    ) -> HranaPipelineResponse {
        let priority = NamespaceKind::classify(namespace)
            .map(|k| k.default_priority())
            .unwrap_or(QueryPriority::Normal);
        execute_hrana_pipeline(self, namespace, request, priority).await
    }

    pub(crate) async fn execute_hrana_conditional_batch(
        &self,
        namespace: &str,
        batch: HranaBatch,
    ) -> Result<HranaBatchResult, SqlError> {
        let db = self.open_async(namespace).await?;
        db.execute_hrana_conditional_batch(batch).await
    }

    /// Explicitly close a namespace (runs `PRAGMA wal_checkpoint(TRUNCATE)`).
    pub fn close_namespace(&self, namespace: &str) {
        let key = normalize_namespace(namespace).unwrap_or_else(|_| namespace.to_string());
        {
            let mut transitions = self.transitions.lock();
            while transitions.contains_key(&key) {
                self.changed.wait(&mut transitions);
            }
            transitions.insert(key.clone(), false);
        }
        let removed = self.dbs.lock().remove(&key);
        if let Some(db) = removed {
            db.close_sync();
        }
        self.transitions.lock().remove(&key);
        self.changed.notify_all();
    }

    /// Gracefully close all open databases with clean WAL truncation.
    pub fn shutdown(&self) {
        let mut transitions = self.transitions.lock();
        while !transitions.is_empty() {
            self.changed.wait(&mut transitions);
        }
        let all: Vec<Arc<NamespaceDb>> = self.dbs.lock().drain().map(|(_, v)| v).collect();
        for db in &all {
            transitions.insert(db.namespace.clone(), false);
        }
        drop(transitions);
        for db in all {
            db.close_sync();
            self.transitions.lock().remove(&db.namespace);
            self.changed.notify_all();
        }
    }

    pub fn metrics_snapshot(&self) -> SqlMetricsSnapshot {
        let total_groups = self.metrics.total_groups.load(Ordering::Relaxed);
        let total_writes = self.metrics.total_writes.load(Ordering::Relaxed);
        let avg_group_size = if total_groups > 0 {
            total_writes as f64 / total_groups as f64
        } else {
            0.0
        };
        let (scoped_active_requests, scoped_active_bytes) = self.capacity.active();
        SqlMetricsSnapshot {
            scoped_active_requests,
            scoped_active_bytes,
            scoped_queue_wait_us: self.capacity.queue_wait_us.load(Ordering::Relaxed),
            scoped_statements_us: self.capacity.statements_us.load(Ordering::Relaxed),
            scoped_rejections: self.capacity.rejections.load(Ordering::Relaxed),
            scoped_cancellations: self.capacity.cancellations.load(Ordering::Relaxed),
            scoped_requests: self.capacity.requests.load(Ordering::Relaxed),
            total_reads: self.metrics.total_reads.load(Ordering::Relaxed),
            total_high_priority_reads: self
                .metrics
                .total_high_priority_reads
                .load(Ordering::Relaxed),
            total_writes,
            total_groups,
            max_group_size: self.metrics.max_group_size.load(Ordering::Relaxed),
            avg_group_size,
            total_queue_wait_us: self.metrics.total_queue_wait_us.load(Ordering::Relaxed),
            total_begin_us: self.metrics.total_begin_us.load(Ordering::Relaxed),
            total_statements_us: self.metrics.total_statements_us.load(Ordering::Relaxed),
            total_commit_us: self.metrics.total_commit_us.load(Ordering::Relaxed),
            total_rows_read: self.metrics.total_rows_read.load(Ordering::Relaxed),
            total_rows_written: self.metrics.total_rows_written.load(Ordering::Relaxed),
            open_dbs: self.dbs.lock().len(),
            total_evictions: self.total_evictions.load(Ordering::Relaxed),
            wal_history_bytes: self.wal_budget.used_bytes(),
        }
    }
}

impl Drop for SqlEngine {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tempfile::TempDir;

    #[tokio::test]
    async fn locked_cold_open_does_not_block_hot_namespaces() {
        let dir = TempDir::new().unwrap();
        let db = SqlEngine::open_primary(SqlEngineConfig::new(dir.path())).unwrap();
        for ns in ["app_b", "registry"] {
            db.get_or_open(ns).unwrap();
        }

        // Keep the initial journal_mode=WAL pragma waiting on a real SQLite lock.
        let blocker = rusqlite::Connection::open(db.db_path("app_a").unwrap()).unwrap();
        blocker
            .execute_batch("CREATE TABLE t(id); BEGIN EXCLUSIVE")
            .unwrap();
        let cold = {
            let db = db.clone();
            tokio::spawn(async move { db.open_async("app_a").await })
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            while !db.transitions.lock().contains_key("app_a") {
                tokio::task::yield_now().await;
            }
            for ns in ["app_b", "registry"] {
                db.query_json_scoped(ns, "SELECT 1", &[], SqlRequest::system(None, || false))
                    .await
                    .unwrap();
            }
        })
        .await
        .unwrap();
        assert!(!cold.is_finished());
        blocker.execute_batch("ROLLBACK").unwrap();
        cold.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn cancelled_blocking_read_protects_db_from_lru_eviction_until_job_exits() {
        use rusqlite::functions::FunctionFlags;
        use tokio::sync::oneshot;

        let dir = TempDir::new().unwrap();
        let mut cfg = SqlEngineConfig::new(dir.path());
        cfg.max_open_dbs = 1;
        cfg.readers_per_db = 1;
        cfg.high_priority_readers_per_db = 1;
        let engine = SqlEngine::open_primary(cfg).unwrap();

        // Warm app_a normal reader pool so we can attach a test-only SQLite UDF barrier.
        engine.query_json("app_a", "SELECT 1", &[]).await.unwrap();

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_udf = release.clone();
        {
            let map = engine.dbs.lock();
            let db_a = map.get("app_a").expect("app_a must be cached");
            db_a.with_first_normal_reader_conn(|conn| {
                conn.create_scalar_function(
                    "test_lru_barrier",
                    0,
                    FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
                    move |_| {
                        if let Some(tx) = entered_tx.lock().take() {
                            let _ = tx.send(());
                        }
                        let (lock, cv) = &*release_udf;
                        let mut released = lock.lock();
                        while !*released {
                            let res = cv.wait_for(&mut released, Duration::from_secs(5));
                            assert!(!res.timed_out(), "SQLite test barrier timed out");
                        }
                        Ok(1i64)
                    },
                )
                .unwrap();
            });
        }

        // Start a read on app_a and wait deterministically until spawn_blocking enters SQLite.
        let read_task = {
            let engine = engine.clone();
            tokio::spawn(async move {
                engine
                    .query_json("app_a", "SELECT test_lru_barrier()", &[])
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for blocking read to enter SQLite")
            .expect("entered channel dropped");

        // Cancel the awaiting task so its Arc<NamespaceDb> is released while spawn_blocking runs.
        read_task.abort();
        let join_err = read_task
            .await
            .expect_err("aborted task should return JoinError");
        assert!(join_err.is_cancelled());

        // Verify Arc<NamespaceDb> strong count dropped back to 1 while active blocking read remains.
        {
            let map = engine.dbs.lock();
            let db_a = map.get("app_a").expect("app_a must remain open");
            assert_eq!(Arc::strong_count(db_a), 1);
            assert!(db_a.has_active_reads());
        }

        // Opening a second DB with max_open_dbs=1 must fail with Capacity instead of evicting app_a.
        let err = engine
            .query_json("app_b", "SELECT 2", &[])
            .await
            .expect_err("second DB must fail with Capacity while app_a blocking read is active");
        assert!(
            matches!(err, SqlError::Capacity),
            "expected Capacity, got {err:?}"
        );
        assert_eq!(engine.open_namespaces(), vec!["app_a".to_string()]);
        assert_eq!(engine.metrics_snapshot().total_evictions, 0);

        // Release the SQLite barrier and wait deterministically until the blocking job exits.
        {
            let (lock, cv) = &*release;
            *lock.lock() = true;
            cv.notify_all();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let active = {
                    let map = engine.dbs.lock();
                    map.get("app_a").is_some_and(|db| db.has_active_reads())
                };
                if !active {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed out waiting for cancelled blocking read to finish");

        // Now app_a can be evicted cleanly and opening/querying app_b succeeds.
        let qr = engine
            .query_json("app_b", "SELECT 2", &[])
            .await
            .expect("second DB should open and query after blocking read exits");
        assert_eq!(qr.rows, vec![vec![crate::types::SqlValue::Integer(2)]]);
        assert_eq!(engine.open_namespaces(), vec!["app_b".to_string()]);
        assert_eq!(engine.metrics_snapshot().total_evictions, 1);
    }
}
