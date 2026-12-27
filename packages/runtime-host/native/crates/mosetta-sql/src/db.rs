use crate::error::{SqlError, sqlite_error_code_string};
use crate::hrana::{HranaBatch, HranaBatchResult, HranaErrorPayload, HranaStmtResult};
use crate::migrations::{DEFAULT_MIGRATIONS_TABLE, apply_migrations_on_conn};
use crate::splitter::{SqlScriptSplitter, looks_like_single_read};
use crate::types::{
    PreparedSql, QueryPriority, QueryResult, ReadConsistency, SqlColumn, SqlEngineConfig,
    SqlPhaseTimings, SqlValue, SyncMode,
};
use crate::wal::{
    WalFrameBatch, WalTailReader, apply_snapshot_to_replica_file, apply_wal_batch_to_replica_file,
    snapshot_connection_bytes,
};
use mosetta_host_api::{AgingConfig, AgingPriorityQueue, Priority, PrioritySemaphore, SqlMigration};
use parking_lot::{Condvar, Mutex, RwLock};
use rusqlite::{Connection, OpenFlags, params_from_iter};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, oneshot, watch};

/// Shared atomic counters updated by each [`NamespaceDb`] and aggregated by [`crate::SqlEngine`].
#[derive(Debug, Default)]
pub struct SharedSqlMetrics {
    pub total_reads: AtomicU64,
    pub total_high_priority_reads: AtomicU64,
    pub total_writes: AtomicU64,
    pub total_groups: AtomicU64,
    pub max_group_size: AtomicU32,
    pub total_queue_wait_us: AtomicU64,
    pub total_begin_us: AtomicU64,
    pub total_statements_us: AtomicU64,
    pub total_commit_us: AtomicU64,
    pub total_rows_read: AtomicU64,
    pub total_rows_written: AtomicU64,
}

impl SharedSqlMetrics {
    fn record_read(&self, priority: QueryPriority, timings: &SqlPhaseTimings) {
        self.total_reads.fetch_add(1, Ordering::Relaxed);
        if priority == QueryPriority::High {
            self.total_high_priority_reads
                .fetch_add(1, Ordering::Relaxed);
        }
        self.total_queue_wait_us
            .fetch_add(timings.queue_wait_us, Ordering::Relaxed);
        self.total_statements_us
            .fetch_add(timings.statements_us, Ordering::Relaxed);
        self.total_rows_read
            .fetch_add(timings.rows_read, Ordering::Relaxed);
    }

    fn record_group(&self, group_size: u32, begin_us: u64, stmts_us: u64, commit_us: u64, rows_r: u64, rows_w: u64) {
        self.total_groups.fetch_add(1, Ordering::Relaxed);
        self.total_writes
            .fetch_add(group_size as u64, Ordering::Relaxed);
        self.total_begin_us.fetch_add(begin_us, Ordering::Relaxed);
        self.total_statements_us
            .fetch_add(stmts_us, Ordering::Relaxed);
        self.total_commit_us.fetch_add(commit_us, Ordering::Relaxed);
        self.total_rows_read.fetch_add(rows_r, Ordering::Relaxed);
        self.total_rows_written.fetch_add(rows_w, Ordering::Relaxed);

        let mut cur = self.max_group_size.load(Ordering::Relaxed);
        while group_size > cur {
            match self.max_group_size.compare_exchange_weak(
                cur,
                group_size,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }
}

/// Role of a [`NamespaceDb`] in primary-replica replication.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbRole {
    Primary,
    Replica,
}

/// Snapshot of replication state for a namespace.
#[derive(Debug, Clone)]
pub struct ReplicationState {
    pub generation: u64,
    pub lsn: u64,
    pub history: VecDeque<WalFrameBatch>,
}

enum WritePayload {
    Query(PreparedSql, oneshot::Sender<Result<QueryResult, SqlError>>),
    Batch(Vec<PreparedSql>, oneshot::Sender<Result<Vec<QueryResult>, SqlError>>),
    Migrate(Vec<SqlMigration>, oneshot::Sender<Result<Vec<String>, SqlError>>),
    HranaConditionalBatch(HranaBatch, oneshot::Sender<Result<HranaBatchResult, SqlError>>),
}

pub type SnapshotResult = (u64, u64, Vec<u8>);

enum ControlCommand {
    TakeSnapshot {
        reply: oneshot::Sender<Result<SnapshotResult, SqlError>>,
    },
    Freeze {
        reply: oneshot::Sender<Result<(u64, u64), SqlError>>,
    },
    Unfreeze {
        reply: oneshot::Sender<Result<(), SqlError>>,
    },
    CheckpointTruncate {
        reply: oneshot::Sender<Result<(), SqlError>>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

struct WriterQueueInner {
    writes: AgingPriorityQueue<WritePayload>,
    controls: VecDeque<(u64, ControlCommand)>,
}

impl WriterQueueInner {
    fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.controls.is_empty()
    }
}

struct WriterQueue {
    items: Mutex<WriterQueueInner>,
    ready: Condvar,
}

impl WriterQueue {
    fn new(aging: AgingConfig) -> Self {
        Self {
            items: Mutex::new(WriterQueueInner {
                writes: AgingPriorityQueue::new(aging),
                controls: VecDeque::new(),
            }),
            ready: Condvar::new(),
        }
    }

    fn push_write(&self, priority: Priority, payload: WritePayload) {
        let mut q = self.items.lock();
        q.writes.push(priority, payload);
        self.ready.notify_one();
    }

    fn push_control(&self, cmd: ControlCommand) {
        let mut q = self.items.lock();
        let barrier_seq = q.writes.current_seq();
        q.controls.push_back((barrier_seq, cmd));
        self.ready.notify_one();
    }
}

/// Pooled `READ_ONLY` SQLite connections with prepared statement caching and `P0 > P1 > P2`
/// priority-aging scheduling.
struct ReaderPool {
    path: PathBuf,
    busy_timeout: Duration,
    stmt_cache_capacity: usize,
    high_sem: Arc<PrioritySemaphore>,
    high_conns: Arc<Mutex<Vec<Connection>>>,
    normal_sem: Arc<PrioritySemaphore>,
    normal_conns: Arc<Mutex<Vec<Connection>>>,
    /// Shared lock taken by readers in replica mode; applier takes exclusive write lock while
    /// writing WAL pages to disk.
    replica_apply_lock: Arc<RwLock<()>>,
}

impl ReaderPool {
    fn new(
        path: PathBuf,
        normal_count: usize,
        high_count: usize,
        busy_timeout: Duration,
        stmt_cache_capacity: usize,
        aging: AgingConfig,
        replica_apply_lock: Arc<RwLock<()>>,
    ) -> Result<Self, SqlError> {
        let mut normal_conns = Vec::with_capacity(normal_count);
        for _ in 0..normal_count {
            normal_conns.push(open_readonly_conn(&path, busy_timeout, stmt_cache_capacity)?);
        }
        let mut high_conns = Vec::with_capacity(high_count);
        for _ in 0..high_count {
            high_conns.push(open_readonly_conn(&path, busy_timeout, stmt_cache_capacity)?);
        }
        Ok(Self {
            path,
            busy_timeout,
            stmt_cache_capacity,
            high_sem: PrioritySemaphore::new(high_count.max(1), aging),
            high_conns: Arc::new(Mutex::new(high_conns)),
            normal_sem: PrioritySemaphore::new(normal_count.max(1), aging),
            normal_conns: Arc::new(Mutex::new(normal_conns)),
            replica_apply_lock,
        })
    }

    /// Reopen all pooled reader connections (used after replica snapshot replacement).
    fn reopen_all(&self) -> Result<(), SqlError> {
        {
            let mut conns = self.normal_conns.lock();
            let count = conns.len();
            conns.clear();
            for _ in 0..count {
                conns.push(open_readonly_conn(
                    &self.path,
                    self.busy_timeout,
                    self.stmt_cache_capacity,
                )?);
            }
        }
        {
            let mut conns = self.high_conns.lock();
            let count = conns.len();
            conns.clear();
            for _ in 0..count {
                conns.push(open_readonly_conn(
                    &self.path,
                    self.busy_timeout,
                    self.stmt_cache_capacity,
                )?);
            }
        }
        Ok(())
    }

    fn clear(&self) {
        self.normal_conns.lock().clear();
        self.high_conns.lock().clear();
    }

    /// Attempt to execute a single read-only query.
    ///
    /// Returns `Ok(Some(result))` if executed as read-only, or `Ok(None)` if SQLite reports the
    /// statement is not read-only (`!stmt.readonly()`) so the caller routes it to the writer.
    async fn try_read(
        &self,
        stmt: PreparedSql,
        priority: QueryPriority,
    ) -> Result<Option<QueryResult>, SqlError> {
        let t_enq = Instant::now();
        let p: Priority = priority.into();
        let (_permit, pool) = if p == Priority::Critical {
            if let Some(permit) = self.high_sem.try_acquire(Priority::Critical) {
                (permit, self.high_conns.clone())
            } else {
                tokio::select! {
                    biased;
                    res = self.high_sem.clone().acquire(Priority::Critical) => {
                        (res.map_err(|_| SqlError::Closed)?, self.high_conns.clone())
                    }
                    res = self.normal_sem.clone().acquire(Priority::Critical) => {
                        (res.map_err(|_| SqlError::Closed)?, self.normal_conns.clone())
                    }
                }
            }
        } else {
            let permit = self
                .normal_sem
                .clone()
                .acquire(p)
                .await
                .map_err(|_| SqlError::Closed)?;
            (permit, self.normal_conns.clone())
        };
        let queue_wait_us = t_enq.elapsed().as_micros() as u64;

        let path = self.path.clone();
        let busy_timeout = self.busy_timeout;
        let stmt_cache_capacity = self.stmt_cache_capacity;
        let apply_lock = self.replica_apply_lock.clone();

        tokio::task::spawn_blocking(move || {
            let _read_guard = apply_lock.read();
            let conn = match pool.lock().pop() {
                Some(c) => c,
                None => open_readonly_conn(&path, busy_timeout, stmt_cache_capacity)?,
            };

            let t_stmt = Instant::now();
            let exec_res = execute_readonly_on_conn(&conn, &stmt);
            let statements_us = t_stmt.elapsed().as_micros() as u64;

            pool.lock().push(conn);

            match exec_res? {
                Some(mut qr) => {
                    qr.timings = SqlPhaseTimings {
                        queue_wait_us,
                        begin_us: 0,
                        statements_us,
                        commit_us: 0,
                        group_size: 1,
                        rows_read: qr.rows_read,
                        rows_written: 0,
                    };
                    Ok(Some(qr))
                }
                None => Ok(None),
            }
        })
        .await
        .map_err(|e| SqlError::Io(std::io::Error::other(format!("reader task join error: {e}"))))?
    }
}

/// Live handle to one opened SQLite namespace (`registry`, `app_<id>`, `pal_<hash>`).
pub struct NamespaceDb {
    pub namespace: String,
    pub path: PathBuf,
    role: Mutex<DbRole>,
    frozen: Arc<AtomicBool>,
    closed: AtomicBool,
    config: SqlEngineConfig,
    metrics: Arc<SharedSqlMetrics>,
    readers: Arc<ReaderPool>,
    writer_queue: Mutex<Option<Arc<WriterQueue>>>,
    writer_thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    replica_apply_lock: Arc<RwLock<()>>,
    repl_state: Arc<RwLock<ReplicationState>>,
    wal_tx: broadcast::Sender<WalFrameBatch>,
    lsn_tx: watch::Sender<u64>,
    lsn_rx: watch::Receiver<u64>,
    last_used_ms: AtomicU64,
}

impl NamespaceDb {
    pub fn open_primary(
        namespace: String,
        path: PathBuf,
        config: SqlEngineConfig,
        metrics: Arc<SharedSqlMetrics>,
        generation: u64,
        initial_lsn: u64,
    ) -> Result<Self, SqlError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        // Initialize the database file in WAL mode before opening READ_ONLY readers
        let writer_conn = open_writer_conn(&path, &config)?;
        let replica_apply_lock = Arc::new(RwLock::new(()));
        let readers = Arc::new(ReaderPool::new(
            path.clone(),
            config.readers_per_db,
            config.high_priority_readers_per_db,
            config.busy_timeout,
            config.stmt_cache_capacity,
            config.aging,
            replica_apply_lock.clone(),
        )?);

        let (wal_tx, _) = broadcast::channel(config.wal_history_limit.max(64));
        let (lsn_tx, lsn_rx) = watch::channel(initial_lsn);
        let repl_state = Arc::new(RwLock::new(ReplicationState {
            generation,
            lsn: initial_lsn,
            history: VecDeque::new(),
        }));
        let frozen = Arc::new(AtomicBool::new(false));
        let queue = Arc::new(WriterQueue::new(config.aging));

        let handle = spawn_writer_thread(
            namespace.clone(),
            path.clone(),
            writer_conn,
            config.clone(),
            metrics.clone(),
            queue.clone(),
            frozen.clone(),
            repl_state.clone(),
            wal_tx.clone(),
            lsn_tx.clone(),
        )?;

        Ok(Self {
            namespace,
            path,
            role: Mutex::new(DbRole::Primary),
            frozen,
            closed: AtomicBool::new(false),
            config,
            metrics,
            readers,
            writer_queue: Mutex::new(Some(queue)),
            writer_thread: Mutex::new(Some(handle)),
            replica_apply_lock,
            repl_state,
            wal_tx,
            lsn_tx,
            lsn_rx,
            last_used_ms: AtomicU64::new(epoch_millis()),
        })
    }

    pub fn open_replica(
        namespace: String,
        path: PathBuf,
        config: SqlEngineConfig,
        metrics: Arc<SharedSqlMetrics>,
    ) -> Result<Self, SqlError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // Ensure a valid empty SQLite file exists on disk so READ_ONLY readers can open immediately
        if !path.exists() {
            let conn = Connection::open(&path)?;
            conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA page_size = 4096; CREATE TABLE IF NOT EXISTS _mosetta_replica_init (k INTEGER PRIMARY KEY); DROP TABLE _mosetta_replica_init;")?;
            drop(conn);
        }

        let replica_apply_lock = Arc::new(RwLock::new(()));
        let readers = Arc::new(ReaderPool::new(
            path.clone(),
            config.readers_per_db,
            config.high_priority_readers_per_db,
            config.busy_timeout,
            config.stmt_cache_capacity,
            config.aging,
            replica_apply_lock.clone(),
        )?);

        let (wal_tx, _) = broadcast::channel(config.wal_history_limit.max(64));
        let (lsn_tx, lsn_rx) = watch::channel(0);
        let repl_state = Arc::new(RwLock::new(ReplicationState {
            generation: 0,
            lsn: 0,
            history: VecDeque::new(),
        }));

        Ok(Self {
            namespace,
            path,
            role: Mutex::new(DbRole::Replica),
            frozen: Arc::new(AtomicBool::new(true)),
            closed: AtomicBool::new(false),
            config,
            metrics,
            readers,
            writer_queue: Mutex::new(None),
            writer_thread: Mutex::new(None),
            replica_apply_lock,
            repl_state,
            wal_tx,
            lsn_tx,
            lsn_rx,
            last_used_ms: AtomicU64::new(epoch_millis()),
        })
    }

    pub fn touch(&self) {
        self.last_used_ms.store(epoch_millis(), Ordering::Relaxed);
    }

    pub fn last_used_ms(&self) -> u64 {
        self.last_used_ms.load(Ordering::Relaxed)
    }

    pub fn role(&self) -> DbRole {
        *self.role.lock()
    }

    pub fn current_lsn(&self) -> u64 {
        self.repl_state.read().lsn
    }

    pub fn current_generation(&self) -> u64 {
        self.repl_state.read().generation
    }

    pub fn subscribe_wal(&self) -> broadcast::Receiver<WalFrameBatch> {
        self.wal_tx.subscribe()
    }

    /// Return buffered WAL batches with `lsn > from_lsn` if history covers `from_lsn + 1`.
    pub fn buffered_batches_since(&self, from_lsn: u64) -> Option<(u64, Vec<WalFrameBatch>)> {
        let state = self.repl_state.read();
        if from_lsn == state.lsn && from_lsn > 0 {
            return Some((state.generation, Vec::new()));
        }
        let first = state.history.front()?;
        if from_lsn > 0 && from_lsn + 1 >= first.lsn {
            let batches = state
                .history
                .iter()
                .filter(|b| b.lsn > from_lsn)
                .cloned()
                .collect();
            Some((state.generation, batches))
        } else {
            None
        }
    }

    /// Return buffered WAL batches strictly after `from_lsn` (including when `from_lsn == 0`
    /// and history starts at `lsn == 1`) for incremental WAL backups.
    pub fn wal_batches_after(&self, from_lsn: u64) -> Option<(u64, Vec<WalFrameBatch>)> {
        let state = self.repl_state.read();
        if from_lsn >= state.lsn {
            return Some((state.generation, Vec::new()));
        }
        let first = state.history.front()?;
        if from_lsn + 1 >= first.lsn {
            let batches = state
                .history
                .iter()
                .filter(|b| b.lsn > from_lsn)
                .cloned()
                .collect();
            Some((state.generation, batches))
        } else {
            None
        }
    }

    /// Wait until this DB's applied/committed LSN reaches at least `target_lsn`.
    pub async fn wait_for_lsn(&self, target_lsn: u64, timeout: Duration) -> Result<u64, SqlError> {
        if self.current_lsn() >= target_lsn {
            return Ok(self.current_lsn());
        }
        let mut rx = self.lsn_rx.clone();
        let fut = async move {
            loop {
                let cur = *rx.borrow_and_update();
                if cur >= target_lsn {
                    return Ok(cur);
                }
                if rx.changed().await.is_err() {
                    return Err(SqlError::Closed);
                }
            }
        };
        match tokio::time::timeout(timeout, fut).await {
            Ok(res) => res,
            Err(_) => Err(SqlError::LsnTimeout {
                target_lsn,
                applied_lsn: self.current_lsn(),
            }),
        }
    }

    /// Execute a single statement (routes pure reads to the WAL reader pool, writes to Group Commit).
    pub async fn query(
        &self,
        stmt: PreparedSql,
        priority: QueryPriority,
        consistency: ReadConsistency,
    ) -> Result<QueryResult, SqlError> {
        self.touch();
        if let ReadConsistency::Strong {
            min_lsn,
            timeout_ms,
        } = consistency
        {
            self.wait_for_lsn(min_lsn, Duration::from_millis(timeout_ms))
                .await?;
        }

        // Multi-statement script without parameters (D1 `exec()` compatibility)
        if stmt.params.is_empty() && !looks_like_single_read(&stmt.sql) {
            let parts = SqlScriptSplitter::split(&stmt.sql);
            if parts.len() > 1 {
                let batch_stmts: Vec<PreparedSql> = parts
                    .into_iter()
                    .map(|s| PreparedSql::new(s, Vec::new()))
                    .collect();
                let mut results = self.batch(batch_stmts).await?;
                return Ok(results.pop().unwrap_or_else(empty_query_result));
            }
        }

        if looks_like_single_read(&stmt.sql)
            && let Some(qr) = self.readers.try_read(stmt.clone(), priority).await?
        {
            self.metrics.record_read(priority, &qr.timings);
            tracing::debug!(
                target: "mosetta_sql",
                namespace = %self.namespace,
                is_write = false,
                queue_wait_us = qr.timings.queue_wait_us,
                statements_us = qr.timings.statements_us,
                rows_read = qr.timings.rows_read,
                "sql read completed"
            );
            return Ok(qr);
        }

        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(priority.into(), WritePayload::Query(stmt, tx));
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Execute an atomic batch of statements inside the Group Commit writer (`Priority::Normal`).
    pub async fn batch(&self, statements: Vec<PreparedSql>) -> Result<Vec<QueryResult>, SqlError> {
        self.batch_with_priority(statements, Priority::Normal).await
    }

    /// Execute an atomic batch of statements with explicit `P0 > P1 > P2` priority.
    pub async fn batch_with_priority(
        &self,
        statements: Vec<PreparedSql>,
        priority: Priority,
    ) -> Result<Vec<QueryResult>, SqlError> {
        self.touch();
        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(priority, WritePayload::Batch(statements, tx));
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Apply `_mosetta_migrations` idempotently inside the Group Commit writer.
    pub async fn migrate(&self, migrations: Vec<SqlMigration>) -> Result<Vec<String>, SqlError> {
        self.touch();
        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(Priority::Critical, WritePayload::Migrate(migrations, tx));
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Execute a Hrana conditional batch on the writer.
    pub async fn execute_hrana_conditional_batch(
        &self,
        batch: HranaBatch,
    ) -> Result<HranaBatchResult, SqlError> {
        self.execute_hrana_conditional_batch_with_priority(batch, Priority::Normal)
            .await
    }

    /// Execute a Hrana conditional batch on the writer with explicit `P0 > P1 > P2` priority.
    pub async fn execute_hrana_conditional_batch_with_priority(
        &self,
        batch: HranaBatch,
        priority: Priority,
    ) -> Result<HranaBatchResult, SqlError> {
        self.touch();
        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(priority, WritePayload::HranaConditionalBatch(batch, tx));
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Capture an LSN-consistent binary SQLite snapshot via the writer thread.
    pub async fn take_snapshot(&self) -> Result<(u64, u64, Vec<u8>), SqlError> {
        self.touch();
        let queue = self.writer_queue.lock().clone().ok_or(SqlError::ReadOnlyOrFrozen)?;
        let (tx, rx) = oneshot::channel();
        queue.push_control(ControlCommand::TakeSnapshot { reply: tx });
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Freeze writes on this primary for managed handoff; returns `(generation, final_lsn)`.
    pub async fn freeze_for_handoff(&self) -> Result<(u64, u64), SqlError> {
        let queue = self.writer_queue.lock().clone().ok_or(SqlError::ReadOnlyOrFrozen)?;
        let (tx, rx) = oneshot::channel();
        queue.push_control(ControlCommand::Freeze { reply: tx });
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Unfreeze writes on this primary (e.g. if a handoff is aborted before promotion).
    pub async fn unfreeze(&self) -> Result<(), SqlError> {
        let queue = self.writer_queue.lock().clone().ok_or(SqlError::ReadOnlyOrFrozen)?;
        let (tx, rx) = oneshot::channel();
        queue.push_control(ControlCommand::Unfreeze { reply: tx });
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Apply a snapshot received from primary on a replica DB.
    pub fn apply_replica_snapshot(
        &self,
        generation: u64,
        lsn: u64,
        snapshot_bytes: &[u8],
    ) -> Result<(), SqlError> {
        if self.role() != DbRole::Replica {
            return Err(SqlError::Replication(
                "cannot apply replica snapshot to a primary database".into(),
            ));
        }
        let _write_guard = self.replica_apply_lock.write();
        self.readers.clear();
        apply_snapshot_to_replica_file(&self.path, snapshot_bytes)?;
        self.readers.reopen_all()?;
        {
            let mut state = self.repl_state.write();
            state.generation = generation;
            state.lsn = lsn;
            state.history.clear();
        }
        let _ = self.lsn_tx.send(lsn);
        Ok(())
    }

    /// Apply a verified WAL frame batch received from primary on a replica DB.
    pub fn apply_replica_wal_batch(&self, batch: &WalFrameBatch) -> Result<u64, SqlError> {
        if self.role() != DbRole::Replica {
            return Err(SqlError::Replication(
                "cannot apply WAL batch to a primary database".into(),
            ));
        }
        batch.verify_crc()?;
        {
            let state = self.repl_state.read();
            if batch.lsn <= state.lsn && batch.generation == state.generation {
                // Idempotent duplicate frame batch
                return Ok(state.lsn);
            }
            if batch.generation < state.generation {
                return Err(SqlError::Replication(format!(
                    "stale generation {} < {}",
                    batch.generation, state.generation
                )));
            }
            if batch.lsn != state.lsn + 1 {
                return Err(SqlError::Replication(format!(
                    "non-contiguous WAL batch lsn={} (expected={})",
                    batch.lsn,
                    state.lsn + 1
                )));
            }
        }

        let _write_guard = self.replica_apply_lock.write();
        apply_wal_batch_to_replica_file(&self.path, batch)?;
        {
            let mut state = self.repl_state.write();
            state.generation = batch.generation;
            state.lsn = batch.lsn;
        }
        let _ = self.lsn_tx.send(batch.lsn);
        Ok(batch.lsn)
    }

    /// Promote this replica to an active read-write primary (`generation = old + 1`).
    pub fn promote_to_primary(&self) -> Result<(u64, u64), SqlError> {
        let mut role = self.role.lock();
        if *role == DbRole::Primary {
            let s = self.repl_state.read();
            return Ok((s.generation, s.lsn));
        }

        let _write_guard = self.replica_apply_lock.write();
        self.readers.clear();

        let (new_gen, cur_lsn) = {
            let mut state = self.repl_state.write();
            state.generation += 1;
            state.history.clear();
            (state.generation, state.lsn)
        };

        let writer_conn = open_writer_conn(&self.path, &self.config)?;
        self.readers.reopen_all()?;

        self.frozen.store(false, Ordering::Release);
        let queue = Arc::new(WriterQueue::new(self.config.aging));
        let handle = spawn_writer_thread(
            self.namespace.clone(),
            self.path.clone(),
            writer_conn,
            self.config.clone(),
            self.metrics.clone(),
            queue.clone(),
            self.frozen.clone(),
            self.repl_state.clone(),
            self.wal_tx.clone(),
            self.lsn_tx.clone(),
        )?;

        *self.writer_queue.lock() = Some(queue);
        *self.writer_thread.lock() = Some(handle);
        *role = DbRole::Primary;
        Ok((new_gen, cur_lsn))
    }

    /// Run `PRAGMA wal_checkpoint(TRUNCATE)` on the writer connection.
    pub async fn checkpoint_truncate(&self) -> Result<(), SqlError> {
        let queue = match self.writer_queue.lock().clone() {
            Some(q) => q,
            None => return Ok(()),
        };
        let (tx, rx) = oneshot::channel();
        queue.push_control(ControlCommand::CheckpointTruncate { reply: tx });
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Gracefully drain writes, close readers, run `PRAGMA wal_checkpoint(TRUNCATE)`, and join writer thread.
    pub fn close_sync(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        // Close reader connections first so `wal_checkpoint(TRUNCATE)` can truncate the WAL cleanly.
        self.readers.clear();
        if let Some(queue) = self.writer_queue.lock().take() {
            let (tx, _rx) = oneshot::channel();
            queue.push_control(ControlCommand::Shutdown { reply: tx });
        }
        if let Some(handle) = self.writer_thread.lock().take() {
            let _ = handle.join();
        }
    }

    fn active_writer_queue(&self) -> Result<Arc<WriterQueue>, SqlError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(SqlError::Closed);
        }
        if self.frozen.load(Ordering::Acquire) {
            return Err(SqlError::ReadOnlyOrFrozen);
        }
        self.writer_queue
            .lock()
            .clone()
            .ok_or(SqlError::ReadOnlyOrFrozen)
    }
}

impl Drop for NamespaceDb {
    fn drop(&mut self) {
        self.close_sync();
    }
}

fn open_writer_conn(path: &Path, config: &SqlEngineConfig) -> Result<Connection, SqlError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(config.busy_timeout)?;
    conn.set_prepared_statement_cache_capacity(config.stmt_cache_capacity);

    let (sync_pragma, fullfsync_pragma) = match config.sync_mode {
        SyncMode::FullFsync => ("FULL", "ON"),
        SyncMode::Full => ("FULL", "OFF"),
        SyncMode::Normal => ("NORMAL", "OFF"),
    };
    let autocheckpoint = if config.enable_wal_capture { 0 } else { 1000 };
    let journal_size_limit = if config.enable_wal_capture && config.wal_checkpoint_threshold_bytes > 0
    {
        config.wal_checkpoint_threshold_bytes as i64
    } else {
        -1
    };
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = {sync_pragma};
         PRAGMA fullfsync = {fullfsync_pragma};
         PRAGMA foreign_keys = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16000;
         PRAGMA wal_autocheckpoint = {autocheckpoint};
         PRAGMA journal_size_limit = {journal_size_limit};"
    ))?;
    Ok(conn)
}

fn open_readonly_conn(
    path: &Path,
    busy_timeout: Duration,
    stmt_cache_capacity: usize,
) -> Result<Connection, SqlError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(busy_timeout)?;
    conn.set_prepared_statement_cache_capacity(stmt_cache_capacity);
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -8000;")?;
    Ok(conn)
}

#[allow(clippy::too_many_arguments)]
fn spawn_writer_thread(
    namespace: String,
    db_path: PathBuf,
    conn: Connection,
    config: SqlEngineConfig,
    metrics: Arc<SharedSqlMetrics>,
    queue: Arc<WriterQueue>,
    frozen: Arc<AtomicBool>,
    repl_state: Arc<RwLock<ReplicationState>>,
    wal_tx: broadcast::Sender<WalFrameBatch>,
    lsn_tx: watch::Sender<u64>,
) -> Result<std::thread::JoinHandle<()>, SqlError> {
    std::thread::Builder::new()
        .name(format!("sql-w-{namespace}"))
        .spawn(move || {
            writer_loop(
                namespace,
                db_path,
                conn,
                config,
                metrics,
                queue,
                frozen,
                repl_state,
                wal_tx,
                lsn_tx,
            );
        })
        .map_err(SqlError::Io)
}

#[allow(clippy::too_many_arguments)]
fn writer_loop(
    namespace: String,
    db_path: PathBuf,
    conn: Connection,
    config: SqlEngineConfig,
    metrics: Arc<SharedSqlMetrics>,
    queue: Arc<WriterQueue>,
    frozen: Arc<AtomicBool>,
    repl_state: Arc<RwLock<ReplicationState>>,
    wal_tx: broadcast::Sender<WalFrameBatch>,
    lsn_tx: watch::Sender<u64>,
) {
    let mut wal_reader = if config.enable_wal_capture {
        let mut r = WalTailReader::new(&db_path);
        let _ = r.seek_to_end();
        Some(r)
    } else {
        None
    };

    let max_group = config.max_group_size.max(1);
    let linger = Duration::from_micros(config.group_linger_us);
    let mut batch_buf: Vec<(Instant, WritePayload)> = Vec::with_capacity(max_group);
    let mut control_buf: Vec<ControlCommand> = Vec::with_capacity(4);

    loop {
        batch_buf.clear();
        control_buf.clear();

        // Wait for at least one command, then drain up to `max_group` ready write commands in P0 > P1 > P2 order
        let has_waiting_control = {
            let mut guard = queue.items.lock();
            while guard.is_empty() {
                queue.ready.wait(&mut guard);
            }
            drain_commands(&mut guard, &mut batch_buf, &mut control_buf, max_group);
            !guard.controls.is_empty()
        };

        // Optional microsecond linger to coalesce bursts when configured (>0)
        if !linger.is_zero()
            && !batch_buf.is_empty()
            && batch_buf.len() < max_group
            && control_buf.is_empty()
            && !has_waiting_control
        {
            std::thread::sleep(linger);
            let mut guard = queue.items.lock();
            drain_commands(&mut guard, &mut batch_buf, &mut control_buf, max_group);
        }

        if !batch_buf.is_empty() {
            execute_group_commit(
                &namespace,
                &conn,
                &config,
                &metrics,
                &frozen,
                &mut wal_reader,
                &repl_state,
                &wal_tx,
                &lsn_tx,
                &mut batch_buf,
            );
        }

        let mut should_exit = false;
        for cmd in control_buf.drain(..) {
            match cmd {
                ControlCommand::TakeSnapshot { reply } => {
                    let scratch = db_path.with_extension("sqlite.backup.tmp");
                    let (generation, lsn) = {
                        let s = repl_state.read();
                        (s.generation, s.lsn)
                    };
                    let res = snapshot_connection_bytes(&conn, &scratch)
                        .map(|bytes| (generation, lsn, bytes));
                    let _ = reply.send(res);
                }
                ControlCommand::Freeze { reply } => {
                    frozen.store(true, Ordering::Release);
                    let (generation, lsn) = {
                        let s = repl_state.read();
                        (s.generation, s.lsn)
                    };
                    let _ = reply.send(Ok((generation, lsn)));
                }
                ControlCommand::Unfreeze { reply } => {
                    frozen.store(false, Ordering::Release);
                    let _ = reply.send(Ok(()));
                }
                ControlCommand::CheckpointTruncate { reply } => {
                    let res = conn
                        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                        .map_err(SqlError::Sqlite);
                    if let Some(ref mut r) = wal_reader {
                        let _ = r.seek_to_end();
                    }
                    let _ = reply.send(res);
                }
                ControlCommand::Shutdown { reply } => {
                    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                    let _ = reply.send(());
                    should_exit = true;
                }
            }
        }
        if should_exit {
            break;
        }
    }
}

fn drain_commands(
    guard: &mut WriterQueueInner,
    batch_buf: &mut Vec<(Instant, WritePayload)>,
    control_buf: &mut Vec<ControlCommand>,
    max_group: usize,
) {
    let now = Instant::now();
    let barrier_seq = guard.controls.front().map(|(seq, _)| *seq);
    while batch_buf.len() < max_group && control_buf.is_empty() {
        let next = match barrier_seq {
            Some(bseq) => guard.writes.pop_before_seq(bseq, now),
            None => guard.writes.pop_at(now),
        };
        match next {
            Some(q) => batch_buf.push((q.enqueued_at, q.item)),
            None => break,
        }
    }
    if batch_buf.is_empty()
        && let Some((_, ctrl)) = guard.controls.pop_front()
    {
        control_buf.push(ctrl);
    }
}

enum PendingOutcome {
    Query(
        oneshot::Sender<Result<QueryResult, SqlError>>,
        Result<QueryResult, SqlError>,
        u64,
    ),
    Batch(
        oneshot::Sender<Result<Vec<QueryResult>, SqlError>>,
        Result<Vec<QueryResult>, SqlError>,
        u64,
    ),
    Migrate(
        oneshot::Sender<Result<Vec<String>, SqlError>>,
        Result<Vec<String>, SqlError>,
    ),
    HranaConditional(
        oneshot::Sender<Result<HranaBatchResult, SqlError>>,
        Result<HranaBatchResult, SqlError>,
    ),
}

impl PendingOutcome {
    fn is_ok(&self) -> bool {
        match self {
            Self::Query(_, r, _) => r.is_ok(),
            Self::Batch(_, r, _) => r.is_ok(),
            Self::Migrate(_, r) => r.is_ok(),
            Self::HranaConditional(_, r) => r.is_ok(),
        }
    }

    fn deliver(self, timings_base: &SqlPhaseTimings, commit_err: Option<&str>) {
        match self {
            Self::Query(tx, mut res, qwait) => {
                if let Some(msg) = commit_err {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: Some("SQLITE_IOERR".into()),
                        message: msg.to_string(),
                    }));
                } else {
                    if let Ok(ref mut qr) = res {
                        qr.timings = SqlPhaseTimings {
                            queue_wait_us: qwait,
                            rows_read: qr.rows_read,
                            rows_written: qr.rows_written,
                            ..timings_base.clone()
                        };
                    }
                    let _ = tx.send(res);
                }
            }
            Self::Batch(tx, mut res, qwait) => {
                if let Some(msg) = commit_err {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: Some("SQLITE_IOERR".into()),
                        message: msg.to_string(),
                    }));
                } else {
                    if let Ok(ref mut qrs) = res {
                        for qr in qrs.iter_mut() {
                            qr.timings = SqlPhaseTimings {
                                queue_wait_us: qwait,
                                rows_read: qr.rows_read,
                                rows_written: qr.rows_written,
                                ..timings_base.clone()
                            };
                        }
                    }
                    let _ = tx.send(res);
                }
            }
            Self::Migrate(tx, res) => {
                if let Some(msg) = commit_err {
                    let _ = tx.send(Err(SqlError::Migration {
                        migration_name: None,
                        message: msg.to_string(),
                    }));
                } else {
                    let _ = tx.send(res);
                }
            }
            Self::HranaConditional(tx, res) => {
                if let Some(msg) = commit_err {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: Some("SQLITE_IOERR".into()),
                        message: msg.to_string(),
                    }));
                } else {
                    let _ = tx.send(res);
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_group_commit(
    namespace: &str,
    conn: &Connection,
    config: &SqlEngineConfig,
    metrics: &SharedSqlMetrics,
    frozen: &AtomicBool,
    wal_reader: &mut Option<WalTailReader>,
    repl_state: &RwLock<ReplicationState>,
    wal_tx: &broadcast::Sender<WalFrameBatch>,
    lsn_tx: &watch::Sender<u64>,
    batch_buf: &mut Vec<(Instant, WritePayload)>,
) {
    if frozen.load(Ordering::Acquire) {
        for (_, payload) in batch_buf.drain(..) {
            match payload {
                WritePayload::Query(_, tx) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
                WritePayload::Batch(_, tx) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
                WritePayload::Migrate(_, tx) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
                WritePayload::HranaConditionalBatch(_, tx) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
            }
        }
        return;
    }

    let group_size = batch_buf.len() as u32;
    let group_start = Instant::now();

    // 1. BEGIN IMMEDIATE
    let t_begin = Instant::now();
    if let Err(begin_err) = conn.execute_batch("BEGIN IMMEDIATE") {
        let msg = begin_err.to_string();
        let code = sqlite_error_code_string(&begin_err);
        for (_, payload) in batch_buf.drain(..) {
            match payload {
                WritePayload::Query(_, tx) => {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: code.clone(),
                        message: msg.clone(),
                    }));
                }
                WritePayload::Batch(_, tx) => {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: code.clone(),
                        message: msg.clone(),
                    }));
                }
                WritePayload::Migrate(_, tx) => {
                    let _ = tx.send(Err(SqlError::Migration {
                        migration_name: None,
                        message: msg.clone(),
                    }));
                }
                WritePayload::HranaConditionalBatch(_, tx) => {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: code.clone(),
                        message: msg.clone(),
                    }));
                }
            }
        }
        return;
    }
    let begin_us = t_begin.elapsed().as_micros() as u64;

    // 2. Execute each queued request inside its own SAVEPOINT so any constraint/SQL failure
    //    rolls back ONLY that single request without aborting healthy neighbors in the group.
    let t_stmts = Instant::now();
    let mut outcomes = Vec::with_capacity(batch_buf.len());
    let mut total_rows_read: u64 = 0;
    let mut total_rows_written: u64 = 0;
    let mut any_ok = false;

    for (enqueued_at, payload) in batch_buf.drain(..) {
        let qwait = group_start.saturating_duration_since(enqueued_at).as_micros() as u64;
        metrics
            .total_queue_wait_us
            .fetch_add(qwait, Ordering::Relaxed);

        let sp_res = conn.execute_batch("SAVEPOINT gc_item");
        if let Err(e) = sp_res {
            let err = SqlError::Sqlite(e);
            match payload {
                WritePayload::Query(_, tx) => outcomes.push(PendingOutcome::Query(tx, Err(err), qwait)),
                WritePayload::Batch(_, tx) => outcomes.push(PendingOutcome::Batch(tx, Err(err), qwait)),
                WritePayload::Migrate(_, tx) => outcomes.push(PendingOutcome::Migrate(tx, Err(err))),
                WritePayload::HranaConditionalBatch(_, tx) => {
                    outcomes.push(PendingOutcome::HranaConditional(tx, Err(err)))
                }
            }
            continue;
        }

        let outcome = match payload {
            WritePayload::Query(stmt, tx) => {
                let res = execute_statement_on_conn(conn, &stmt, 0);
                if let Ok(ref qr) = res {
                    total_rows_read += qr.rows_read;
                    total_rows_written += qr.rows_written;
                }
                PendingOutcome::Query(tx, res, qwait)
            }
            WritePayload::Batch(stmts, tx) => {
                let mut results = Vec::with_capacity(stmts.len());
                let mut err = None;
                for (idx, stmt) in stmts.iter().enumerate() {
                    match execute_statement_on_conn(conn, stmt, idx) {
                        Ok(qr) => {
                            total_rows_read += qr.rows_read;
                            total_rows_written += qr.rows_written;
                            results.push(qr);
                        }
                        Err(e) => {
                            err = Some(e);
                            break;
                        }
                    }
                }
                match err {
                    Some(e) => PendingOutcome::Batch(tx, Err(e), qwait),
                    None => PendingOutcome::Batch(tx, Ok(results), qwait),
                }
            }
            WritePayload::Migrate(migrations, tx) => {
                let res = apply_migrations_on_conn(conn, DEFAULT_MIGRATIONS_TABLE, &migrations);
                match res {
                    Ok((applied, written)) => {
                        total_rows_written += written;
                        PendingOutcome::Migrate(tx, Ok(applied))
                    }
                    Err(e) => PendingOutcome::Migrate(tx, Err(e)),
                }
            }
            WritePayload::HranaConditionalBatch(hrana_batch, tx) => {
                let res = execute_hrana_conditional_on_conn(conn, &hrana_batch);
                PendingOutcome::HranaConditional(tx, res)
            }
        };

        if outcome.is_ok() {
            any_ok = true;
            if let Err(e) = conn.execute_batch("RELEASE SAVEPOINT gc_item") {
                let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT gc_item; RELEASE SAVEPOINT gc_item");
                let err_msg = e.to_string();
                let fake_base = SqlPhaseTimings::default();
                outcome.deliver(&fake_base, Some(&err_msg));
                continue;
            }
        } else {
            let _ = conn.execute_batch("ROLLBACK TO SAVEPOINT gc_item; RELEASE SAVEPOINT gc_item");
        }
        outcomes.push(outcome);
    }
    let statements_us = t_stmts.elapsed().as_micros() as u64;

    // 3. Physical COMMIT + fsync/F_FULLFSYNC (or ROLLBACK if every item in group failed)
    let t_commit = Instant::now();
    let commit_err: Option<String> = if any_ok {
        match conn.execute_batch("COMMIT") {
            Ok(()) => None,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                Some(e.to_string())
            }
        }
    } else {
        let _ = conn.execute_batch("ROLLBACK");
        None
    };
    let commit_us = t_commit.elapsed().as_micros() as u64;

    // 4. Capture newly committed WAL frames & advance LSN before sending ACKs!
    if commit_err.is_none()
        && any_ok
        && let Some(reader) = wal_reader.as_mut()
    {
        match reader.read_committed_groups() {
            Ok(groups) => {
                for group in groups {
                    let page_size = group.page_size;
                    let db_page_count = group.db_page_count;
                    let pages = group.pages;
                    let batch = {
                        let mut state = repl_state.write();
                        state.lsn += 1;
                        let lsn = state.lsn;
                        let generation = state.generation;
                        let crc32c = WalFrameBatch::compute_crc(
                            generation,
                            lsn,
                            page_size,
                            db_page_count,
                            &pages,
                        );
                        let batch = WalFrameBatch {
                            namespace: namespace.to_string(),
                            generation,
                            lsn,
                            page_size,
                            db_page_count,
                            pages,
                            crc32c,
                        };
                        state.history.push_back(batch.clone());
                        while state.history.len() > config.wal_history_limit {
                            state.history.pop_front();
                        }
                        batch
                    };
                    let _ = lsn_tx.send(batch.lsn);
                    let _ = wal_tx.send(batch);
                }
                // Safe post-capture passive checkpoint prevents unbounded `-wal` growth when
                // `wal_autocheckpoint = 0` is active for WAL replication. Runs strictly AFTER
                // `read_committed_groups()` has captured and broadcast every committed frame, and
                // uses `PASSIVE` so concurrent WAL readers are never stalled.
                if config.wal_checkpoint_threshold_bytes > 0
                    && reader.wal_file_len() >= config.wal_checkpoint_threshold_bytes
                    && let Err(e) = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);")
                {
                    tracing::debug!(
                        target: "mosetta_sql",
                        namespace = %namespace,
                        error = %e,
                        "post-capture passive WAL checkpoint skipped"
                    );
                }
            }
            Err(e) => {
                tracing::warn!(
                    target: "mosetta_sql",
                    namespace = %namespace,
                    error = %e,
                    "failed to capture committed WAL frames"
                );
            }
        }
    }

    metrics.record_group(
        group_size,
        begin_us,
        statements_us,
        commit_us,
        total_rows_read,
        total_rows_written,
    );

    tracing::debug!(
        target: "mosetta_sql",
        namespace = %namespace,
        is_write = true,
        group_size,
        begin_us,
        statements_us,
        commit_us,
        rows_read = total_rows_read,
        rows_written = total_rows_written,
        "sql group commit completed"
    );

    // 5. Deliver ACKs STRICTLY AFTER COMMIT + fsync!
    let timings_base = SqlPhaseTimings {
        queue_wait_us: 0,
        begin_us,
        statements_us,
        commit_us,
        group_size,
        rows_read: 0,
        rows_written: 0,
    };
    for outcome in outcomes {
        outcome.deliver(&timings_base, commit_err.as_deref());
    }
}

fn execute_readonly_on_conn(
    conn: &Connection,
    stmt_in: &PreparedSql,
) -> Result<Option<QueryResult>, SqlError> {
    let mut stmt = match conn.prepare_cached(&stmt_in.sql) {
        Ok(s) => s,
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ReadOnly =>
        {
            return Ok(None);
        }
        Err(e) => {
            return Err(SqlError::Statement {
                index: 0,
                code: sqlite_error_code_string(&e),
                message: e.to_string(),
            });
        }
    };

    if !stmt.readonly() {
        return Ok(None);
    }

    let columns: Vec<SqlColumn> = stmt
        .columns()
        .iter()
        .map(|c| SqlColumn {
            name: c.name().to_string(),
            decltype: c.decl_type().map(str::to_string),
        })
        .collect();
    let col_count = columns.len();
    let bound: Vec<rusqlite::types::Value> =
        stmt_in.params.iter().map(SqlValue::to_rusqlite).collect();

    let mut rows_iter = stmt
        .query(params_from_iter(bound.iter()))
        .map_err(|e| SqlError::Statement {
            index: 0,
            code: sqlite_error_code_string(&e),
            message: e.to_string(),
        })?;

    let mut rows = Vec::new();
    while let Some(row) = rows_iter.next().map_err(|e| SqlError::Statement {
        index: 0,
        code: sqlite_error_code_string(&e),
        message: e.to_string(),
    })? {
        let mut out_row = Vec::with_capacity(col_count);
        for idx in 0..col_count {
            let val = row.get_ref(idx).map_err(|e| SqlError::Statement {
                index: 0,
                code: sqlite_error_code_string(&e),
                message: e.to_string(),
            })?;
            out_row.push(SqlValue::from_rusqlite_ref(val));
        }
        rows.push(out_row);
    }

    let rows_read = rows.len() as u64;
    Ok(Some(QueryResult {
        columns,
        rows,
        changes: 0,
        last_row_id: 0,
        rows_read,
        rows_written: 0,
        timings: SqlPhaseTimings::default(),
    }))
}

fn execute_statement_on_conn(
    conn: &Connection,
    stmt_in: &PreparedSql,
    index: usize,
) -> Result<QueryResult, SqlError> {
    let mut stmt = conn
        .prepare_cached(&stmt_in.sql)
        .map_err(|e| SqlError::Statement {
            index,
            code: sqlite_error_code_string(&e),
            message: e.to_string(),
        })?;

    let columns: Vec<SqlColumn> = stmt
        .columns()
        .iter()
        .map(|c| SqlColumn {
            name: c.name().to_string(),
            decltype: c.decl_type().map(str::to_string),
        })
        .collect();
    let col_count = columns.len();
    let bound: Vec<rusqlite::types::Value> =
        stmt_in.params.iter().map(SqlValue::to_rusqlite).collect();

    let is_readonly = stmt.readonly();

    if col_count > 0 {
        let before_total = conn.total_changes();
        let mut rows_iter = stmt
            .query(params_from_iter(bound.iter()))
            .map_err(|e| SqlError::Statement {
                index,
                code: sqlite_error_code_string(&e),
                message: e.to_string(),
            })?;
        let mut rows = Vec::new();
        while let Some(row) = rows_iter.next().map_err(|e| SqlError::Statement {
            index,
            code: sqlite_error_code_string(&e),
            message: e.to_string(),
        })? {
            let mut out_row = Vec::with_capacity(col_count);
            for idx in 0..col_count {
                let val = row.get_ref(idx).map_err(|e| SqlError::Statement {
                    index,
                    code: sqlite_error_code_string(&e),
                    message: e.to_string(),
                })?;
                out_row.push(SqlValue::from_rusqlite_ref(val));
            }
            rows.push(out_row);
        }
        drop(rows_iter);
        let changes = if is_readonly {
            0
        } else {
            conn.total_changes().saturating_sub(before_total)
        };
        let last_row_id = if changes > 0 { conn.last_insert_rowid() } else { 0 };
        let rows_read = rows.len() as u64;
        Ok(QueryResult {
            columns,
            rows,
            changes,
            last_row_id,
            rows_read,
            rows_written: changes,
            timings: SqlPhaseTimings::default(),
        })
    } else {
        let changed = stmt
            .execute(params_from_iter(bound.iter()))
            .map_err(|e| SqlError::Statement {
                index,
                code: sqlite_error_code_string(&e),
                message: e.to_string(),
            })? as u64;
        let last_row_id = if changed > 0 { conn.last_insert_rowid() } else { 0 };
        Ok(QueryResult {
            columns: Vec::new(),
            rows: Vec::new(),
            changes: changed,
            last_row_id,
            rows_read: 0,
            rows_written: changed,
            timings: SqlPhaseTimings::default(),
        })
    }
}

fn execute_hrana_conditional_on_conn(
    conn: &Connection,
    batch: &HranaBatch,
) -> Result<HranaBatchResult, SqlError> {
    let mut step_ok: Vec<Option<bool>> = Vec::with_capacity(batch.steps.len());
    let mut step_results = Vec::with_capacity(batch.steps.len());
    let mut step_errors = Vec::with_capacity(batch.steps.len());

    for (idx, step) in batch.steps.iter().enumerate() {
        let should_run = match &step.condition {
            Some(cond) => cond.evaluate(&step_ok),
            None => true,
        };
        if !should_run {
            step_ok.push(None);
            step_results.push(None);
            step_errors.push(None);
            continue;
        }
        let mut params = Vec::with_capacity(step.stmt.args.len());
        let mut param_err = None;
        for arg in &step.stmt.args {
            match arg.to_sql_value() {
                Ok(v) => params.push(v),
                Err(e) => {
                    param_err = Some(e);
                    break;
                }
            }
        }
        if let Some(err) = param_err {
            step_ok.push(Some(false));
            step_results.push(None);
            step_errors.push(Some(HranaErrorPayload::from(&err)));
            continue;
        }
        let prepared = PreparedSql::new(step.stmt.sql.clone(), params);
        match execute_statement_on_conn(conn, &prepared, idx) {
            Ok(qr) => {
                step_ok.push(Some(true));
                step_results.push(Some(HranaStmtResult::from_query_result(
                    &qr,
                    step.stmt.want_rows,
                )));
                step_errors.push(None);
            }
            Err(err) => {
                step_ok.push(Some(false));
                step_results.push(None);
                step_errors.push(Some(HranaErrorPayload::from(&err)));
            }
        }
    }

    Ok(HranaBatchResult {
        step_results,
        step_errors,
    })
}

fn empty_query_result() -> QueryResult {
    QueryResult {
        columns: Vec::new(),
        rows: Vec::new(),
        changes: 0,
        last_row_id: 0,
        rows_read: 0,
        rows_written: 0,
        timings: SqlPhaseTimings::default(),
    }
}

fn epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
