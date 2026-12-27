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
use parking_lot::Mutex;
use serde_json::Value as JsonValue;
use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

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
    metrics: Arc<SharedSqlMetrics>,
    wal_budget: Arc<WalHistoryBudget>,
    total_evictions: AtomicU64,
}

impl SqlEngine {
    pub fn open_primary(config: SqlEngineConfig) -> Result<Arc<Self>, SqlError> {
        std::fs::create_dir_all(&config.data_dir)?;
        let wal_budget = WalHistoryBudget::new(config.wal_history_max_bytes);
        let engine = Arc::new(Self {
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
        let engine = Arc::new(Self {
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

    /// Open (or reuse from cache) a [`NamespaceDb`], evicting the least-recently-used non-pinned DB
    /// if `max_open_dbs` would be exceeded.
    pub fn get_or_open(&self, namespace: &str) -> Result<Arc<NamespaceDb>, SqlError> {
        let canonical = normalize_namespace(namespace)?;
        let kind = NamespaceKind::classify(&canonical)?;
        {
            let map = self.dbs.lock();
            if let Some(db) = map.get(&canonical) {
                db.touch();
                return Ok(db.clone());
            }
        }

        let path = self.config.data_dir.join(format!("{canonical}.sqlite"));
        let mut evicted: Option<Arc<NamespaceDb>> = None;

        let opened = {
            let mut map = self.dbs.lock();
            if let Some(db) = map.get(&canonical) {
                db.touch();
                return Ok(db.clone());
            }

            // Count non-pinned open databases and evict LRU if at capacity
            let non_pinned_count = map
                .keys()
                .filter(|k| NamespaceKind::classify(k).map(|nk| !nk.is_pinned()).unwrap_or(true))
                .count();
            if !kind.is_pinned() && non_pinned_count >= self.config.max_open_dbs {
                let victim_key = map
                    .iter()
                    .filter(|(k, _)| {
                        NamespaceKind::classify(k)
                            .map(|nk| !nk.is_pinned())
                            .unwrap_or(true)
                    })
                    .min_by_key(|(_, db)| db.last_used_ms())
                    .map(|(k, _)| k.clone());
                if let Some(vk) = victim_key {
                    evicted = map.remove(&vk);
                    if evicted.is_some() {
                        self.total_evictions.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }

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
                    1,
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
            map.insert(canonical, arc.clone());
            arc
        };

        // Close evicted DB outside the registry mutex so `wal_checkpoint(TRUNCATE)` never blocks other opens.
        if let Some(old_db) = evicted {
            old_db.close_sync();
        }

        Ok(opened)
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
                let (gen_id, lsn) = open_map.get(&ns).copied().unwrap_or((1, 0));
                (ns, gen_id, lsn)
            })
            .collect()
    }

    /// Execute a JSON-parameterized query (used directly by `RealHostOps`).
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
        let db = self.get_or_open(namespace)?;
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
        let db = self.get_or_open(namespace)?;
        db.batch(statements).await
    }

    pub async fn batch_prepared_with_priority(
        &self,
        namespace: &str,
        statements: Vec<PreparedSql>,
        priority: Priority,
    ) -> Result<Vec<QueryResult>, SqlError> {
        let db = self.get_or_open(namespace)?;
        db.batch_with_priority(statements, priority).await
    }

    /// Apply `_mosetta_migrations` idempotently.
    pub async fn migrate(
        &self,
        namespace: &str,
        migrations: Vec<SqlMigration>,
    ) -> Result<Vec<String>, SqlError> {
        let db = self.get_or_open(namespace)?;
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
        let db = self.get_or_open(namespace)?;
        db.execute_hrana_conditional_batch(batch).await
    }

    /// Explicitly close a namespace (runs `PRAGMA wal_checkpoint(TRUNCATE)`).
    pub fn close_namespace(&self, namespace: &str) {
        let key = normalize_namespace(namespace).unwrap_or_else(|_| namespace.to_string());
        let removed = self.dbs.lock().remove(&key);
        if let Some(db) = removed {
            db.close_sync();
        }
    }

    /// Gracefully close all open databases with clean WAL truncation.
    pub fn shutdown(&self) {
        let all: Vec<Arc<NamespaceDb>> = {
            let mut map = self.dbs.lock();
            map.drain().map(|(_, v)| v).collect()
        };
        for db in all {
            db.close_sync();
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
        SqlMetricsSnapshot {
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
