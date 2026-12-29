use crate::budget::{Meter, Scope};
use crate::error::{SqlError, sqlite_error_code_string};
use crate::hrana::{HranaBatch, HranaBatchResult, HranaErrorPayload, HranaStmtResult};
use crate::migrations::{DEFAULT_MIGRATIONS_TABLE, apply_migrations_scoped};
use crate::policy::{Policy, StatementPolicy};
use crate::splitter::{SqlScriptSplitter, looks_like_single_read};
use crate::types::{
    PreparedSql, QueryPriority, QueryResult, ReadConsistency, SqlColumn, SqlEngineConfig,
    SqlPhaseTimings, SqlValue, SyncMode,
};
use crate::wal::{
    WalFrameBatch, WalTailReader, apply_wal_batch_to_replica_file,
    install_snapshot_file_to_replica, install_snapshot_to_replica_file, snapshot_connection_bytes,
    snapshot_connection_to_file,
};
use mosetta_host_api::{AgingConfig, AgingPriorityQueue, Priority, PrioritySemaphore, SqlMigration};
use parking_lot::{Condvar, Mutex, RwLock};
use rusqlite::{Connection, OpenFlags, params_from_iter};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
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

type WalEvictHook = Arc<dyn Fn(usize) + Send + Sync>;

/// Global byte budget shared across all open [`NamespaceDb`] instances in a [`crate::SqlEngine`]
/// to bound in-memory WAL frame history.
pub struct WalHistoryBudget {
    max_bytes: usize,
    used_bytes: AtomicUsize,
    incremental_backup_enabled: AtomicBool,
    evict_hook: Mutex<Option<WalEvictHook>>,
}

impl WalHistoryBudget {
    pub fn new(max_bytes: usize) -> Arc<Self> {
        Arc::new(Self {
            max_bytes,
            used_bytes: AtomicUsize::new(0),
            incremental_backup_enabled: AtomicBool::new(false),
            evict_hook: Mutex::new(None),
        })
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn used_bytes(&self) -> usize {
        self.used_bytes.load(Ordering::Acquire)
    }

    pub fn set_incremental_backup_enabled(&self, enabled: bool) {
        self.incremental_backup_enabled
            .store(enabled, Ordering::Release);
    }

    pub fn incremental_backup_enabled(&self) -> bool {
        self.incremental_backup_enabled.load(Ordering::Acquire)
    }

    pub fn set_evict_hook(&self, hook: Arc<dyn Fn(usize) + Send + Sync>) {
        *self.evict_hook.lock() = Some(hook);
    }

    fn add_bytes(&self, bytes: usize) -> usize {
        self.used_bytes
            .fetch_add(bytes, Ordering::AcqRel)
            .saturating_add(bytes)
    }

    fn sub_bytes(&self, bytes: usize) {
        if bytes == 0 {
            return;
        }
        let mut cur = self.used_bytes.load(Ordering::Acquire);
        loop {
            let next = cur.saturating_sub(bytes);
            match self.used_bytes.compare_exchange_weak(
                cur,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    fn enforce_global_limit(&self) {
        let cur = self.used_bytes.load(Ordering::Acquire);
        if cur > self.max_bytes {
            let hook = self.evict_hook.lock().clone();
            if let Some(evict) = hook {
                evict(cur - self.max_bytes);
            }
        }
    }
}

/// Snapshot of replication state for a namespace.
#[derive(Debug, Clone)]
pub struct ReplicationState {
    pub generation: u64,
    pub lsn: u64,
    pub history: VecDeque<WalFrameBatch>,
    pub history_bytes: usize,
}

enum WritePayload {
    Query(
        PreparedSql,
        oneshot::Sender<Result<QueryResult, SqlError>>,
        Option<Arc<Scope>>,
    ),
    Batch(
        Vec<PreparedSql>,
        oneshot::Sender<Result<Vec<QueryResult>, SqlError>>,
        Option<Arc<Scope>>,
    ),
    Migrate(
        Vec<SqlMigration>,
        oneshot::Sender<Result<Vec<String>, SqlError>>,
        Option<Arc<Scope>>,
    ),
    HranaConditionalBatch(
        HranaBatch,
        oneshot::Sender<Result<HranaBatchResult, SqlError>>,
    ),
}

pub type SnapshotResult = (u64, u64, Vec<u8>);

/// The WAL stream and the queued writer both own the file. Disconnection
/// during snapshot creation releases it only after SQLite has closed it.
pub(crate) struct TemporarySnapshot(pub PathBuf);
impl Drop for TemporarySnapshot {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        crate::wal::remove_sidecar_files(&self.0);
    }
}

enum ControlCommand {
    TakeSnapshot {
        reply: oneshot::Sender<Result<SnapshotResult, SqlError>>,
    },
    TakeSnapshotToFile {
        dst_path: PathBuf,
        cleanup: Option<Arc<TemporarySnapshot>>,
        reply: oneshot::Sender<Result<(u64, u64, u64), SqlError>>,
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

type ReaderConnections = Arc<Mutex<Vec<(Connection, StatementPolicy)>>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplicaState {
    /// Clean and consistent with `repl_state`. Reads and promotion are allowed.
    Ready,
    /// Undo file may still require replay before reads, applies, or promotion.
    NeedsUndo,
    /// Post-publication I/O failed (undo unlinked or snapshot renamed, directory sync failed).
    /// Reads, WAL applies, and promotion stay blocked until a fresh snapshot succeeds.
    NeedsSnapshot,
}

struct ActiveReadGuard(Arc<AtomicUsize>);

impl ActiveReadGuard {
    fn enter(counter: &Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self(counter.clone())
    }
}

impl Drop for ActiveReadGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

/// Pooled `READ_ONLY` SQLite connections with prepared statement caching and `P0 > P1 > P2`
/// priority-aging scheduling.
struct ReaderPool {
    path: PathBuf,
    busy_timeout: Duration,
    stmt_cache_capacity: usize,
    closed: Arc<AtomicBool>,
    active_reads: Arc<AtomicUsize>,
    high_sem: Arc<PrioritySemaphore>,
    high_conns: ReaderConnections,
    normal_sem: Arc<PrioritySemaphore>,
    normal_conns: ReaderConnections,
    /// Shared lock taken by readers in replica mode; applier takes exclusive write lock while
    /// updating replica files. Any state other than `Ready` blocks reads until recovery finishes.
    replica_apply_lock: Arc<RwLock<ReplicaState>>,
}

impl ReaderPool {
    fn new(
        path: PathBuf,
        normal_count: usize,
        high_count: usize,
        busy_timeout: Duration,
        stmt_cache_capacity: usize,
        aging: AgingConfig,
        replica_apply_lock: Arc<RwLock<ReplicaState>>,
    ) -> Result<Self, SqlError> {
        // Allocate readers lazily. Cold namespaces may never need a read connection.
        let normal_conns = Vec::with_capacity(normal_count);
        let high_conns = Vec::with_capacity(high_count);
        Ok(Self {
            path,
            busy_timeout,
            stmt_cache_capacity,
            closed: Arc::new(AtomicBool::new(false)),
            active_reads: Arc::new(AtomicUsize::new(0)),
            high_sem: PrioritySemaphore::new(high_count.max(1), aging),
            high_conns: Arc::new(Mutex::new(high_conns)),
            normal_sem: PrioritySemaphore::new(normal_count.max(1), aging),
            normal_conns: Arc::new(Mutex::new(normal_conns)),
            replica_apply_lock,
        })
    }

    fn has_active_reads(&self) -> bool {
        self.active_reads.load(Ordering::Acquire) > 0
    }

    /// Drop idle pooled connections (e.g. before replica snapshot/promotion) while keeping
    /// the pool open for subsequent reads.
    fn clear(&self) {
        let normal = std::mem::take(&mut *self.normal_conns.lock());
        let high = std::mem::take(&mut *self.high_conns.lock());
        drop(normal);
        drop(high);
    }

    /// Terminally close the reader pool: reject future/queued reads, drop pooled connections,
    /// and prevent any already-active read from returning its connection back into the pool.
    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.high_sem.close();
        self.normal_sem.close();
        let normal = std::mem::take(&mut *self.normal_conns.lock());
        let high = std::mem::take(&mut *self.high_conns.lock());
        drop(normal);
        drop(high);
    }

    /// Attempt to execute a single read-only query.
    ///
    /// Returns `Ok(Some(result))` if executed as read-only, or `Ok(None)` if SQLite reports the
    /// statement is not read-only (`!stmt.readonly()`) so the caller routes it to the writer.
    async fn try_read(
        &self,
        stmt: PreparedSql,
        priority: QueryPriority,
        scope: Option<Arc<Scope>>,
    ) -> Result<Option<QueryResult>, SqlError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(SqlError::Closed);
        }
        let t_enq = Instant::now();
        let p: Priority = priority.into();
        let (permit, pool) = if p == Priority::Critical {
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
        let closed = self.closed.clone();
        let active = ActiveReadGuard::enter(&self.active_reads);

        tokio::task::spawn_blocking(move || {
            // Cancellation drops the JoinHandle but not the blocking SQLite job.
            let _active = active;
            let _permit = permit;
            let replica_state = apply_lock.read();
            if *replica_state != ReplicaState::Ready {
                return Err(SqlError::Replication("replica recovery required".into()));
            }
            if let Some(scope) = &scope {
                scope.check()?;
            }
            let pooled = {
                let mut guard = pool.lock();
                if closed.load(Ordering::Acquire) {
                    return Err(SqlError::Closed);
                }
                guard.pop()
            };
            let (conn, mut policy) = match pooled {
                Some(c) => c,
                None => {
                    let conn = open_readonly_conn(&path, busy_timeout, stmt_cache_capacity)?;
                    if closed.load(Ordering::Acquire) {
                        drop(conn);
                        return Err(SqlError::Closed);
                    }
                    (conn, StatementPolicy::default())
                }
            };

            let t_stmt = Instant::now();
            let _timer = scope.as_ref().map(|s| s.start(t_enq));
            let exec_res = Policy::reader(&conn, &mut policy, scope.as_ref(), busy_timeout)
                .and_then(|_policy| {
                    execute_readonly_on_conn(&conn, &stmt, &mut Meter::new(scope.as_deref()))
                });
            let statements_us = t_stmt.elapsed().as_micros() as u64;

            let dropped_conn = {
                let mut guard = pool.lock();
                if closed.load(Ordering::Acquire) {
                    Some((conn, policy))
                } else {
                    guard.push((conn, policy));
                    None
                }
            };
            drop(dropped_conn);
            if let Some(scope) = &scope {
                scope.check()?;
            }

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
    replica_apply_lock: Arc<RwLock<ReplicaState>>,
    repl_state: Arc<RwLock<ReplicationState>>,
    wal_budget: Arc<WalHistoryBudget>,
    wal_history_retained: Arc<AtomicBool>,
    wal_tx: broadcast::Sender<WalFrameBatch>,
    lsn_tx: watch::Sender<u64>,
    lsn_rx: watch::Receiver<u64>,
    last_used_ms: AtomicU64,
}

impl NamespaceDb {
    #[allow(clippy::too_many_arguments)]
    pub fn open_primary(
        namespace: String,
        path: PathBuf,
        config: SqlEngineConfig,
        metrics: Arc<SharedSqlMetrics>,
        wal_budget: Arc<WalHistoryBudget>,
        generation: u64,
        initial_lsn: u64,
    ) -> Result<Self, SqlError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        crate::replica_undo::recover(&path)?;
        if crate::replica_undo::has_recovery_marker(&path)? {
            return Err(SqlError::Replication(
                "replica recovery required; refusing to open unconfirmed database as primary"
                    .into(),
            ));
        }
        // Initialize the database file in WAL mode before opening READ_ONLY readers
        let writer_conn = open_writer_conn(&path, &config)?;
        let replica_apply_lock = Arc::new(RwLock::new(ReplicaState::Ready));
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
            history_bytes: 0,
        }));
        let wal_history_retained = Arc::new(AtomicBool::new(false));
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
            wal_budget.clone(),
            wal_history_retained.clone(),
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
            wal_budget,
            wal_history_retained,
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
        wal_budget: Arc<WalHistoryBudget>,
    ) -> Result<Self, SqlError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        crate::replica_undo::recover(&path)?;
        let initial_state = if crate::replica_undo::has_recovery_marker(&path)? {
            ReplicaState::NeedsSnapshot
        } else {
            ReplicaState::Ready
        };
        // Ensure a valid empty SQLite file exists on disk so READ_ONLY readers can open immediately
        if !path.exists() {
            let conn = Connection::open(&path)?;
            conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA page_size = 4096; CREATE TABLE IF NOT EXISTS _mosetta_replica_init (k INTEGER PRIMARY KEY); DROP TABLE _mosetta_replica_init;")?;
            drop(conn);
        }

        let replica_apply_lock = Arc::new(RwLock::new(initial_state));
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
            history_bytes: 0,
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
            wal_budget,
            wal_history_retained: Arc::new(AtomicBool::new(false)),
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

    pub(crate) fn has_active_reads(&self) -> bool {
        self.readers.has_active_reads()
    }

    #[cfg(test)]
    pub(crate) fn with_first_normal_reader_conn<R>(&self, f: impl FnOnce(&Connection) -> R) -> R {
        let conns = self.readers.normal_conns.lock();
        f(&conns[0].0)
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

    /// Enable or disable per-database WAL history retention (e.g. for incremental WAL backups).
    pub fn set_wal_history_retained(&self, retained: bool) {
        self.wal_history_retained.store(retained, Ordering::Release);
        if !retained
            && self.wal_tx.receiver_count() == 0
            && !self.wal_budget.incremental_backup_enabled()
        {
            self.clear_wal_history();
        }
    }

    /// Current bytes held in this database's in-memory WAL history.
    pub fn wal_history_bytes(&self) -> usize {
        self.repl_state.read().history_bytes
    }

    /// Evict oldest WAL batches from this DB's in-memory history until at least `target_bytes`
    /// have been reclaimed (or history is empty). Returns the actual number of bytes freed.
    pub fn evict_oldest_wal_bytes(&self, target_bytes: usize) -> usize {
        if target_bytes == 0 {
            return 0;
        }
        let mut freed = 0usize;
        {
            let mut state = self.repl_state.write();
            while freed < target_bytes {
                let Some(old) = state.history.pop_front() else {
                    break;
                };
                let b = old.estimated_bytes();
                state.history_bytes = state.history_bytes.saturating_sub(b);
                freed = freed.saturating_add(b);
            }
        }
        self.wal_budget.sub_bytes(freed);
        freed
    }

    fn clear_wal_history(&self) {
        let freed = {
            let mut state = self.repl_state.write();
            state.history.clear();
            let prev = state.history_bytes;
            state.history_bytes = 0;
            prev
        };
        self.wal_budget.sub_bytes(freed);
    }

    /// Return buffered WAL batches with `lsn > from_lsn` if history covers `from_lsn + 1`.
    pub fn buffered_batches_since(&self, from_lsn: u64) -> Option<(u64, Vec<WalFrameBatch>)> {
        let state = self.repl_state.read();
        if from_lsn > state.lsn {
            return None;
        }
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
        self.query_scoped(stmt, priority, consistency, None).await
    }

    pub(crate) async fn query_scoped(
        &self,
        stmt: PreparedSql,
        priority: QueryPriority,
        consistency: ReadConsistency,
        scope: Option<Arc<Scope>>,
    ) -> Result<QueryResult, SqlError> {
        if let Some(scope) = &scope {
            scope.check()?;
        }
        if self.closed.load(Ordering::Acquire) {
            return Err(SqlError::Closed);
        }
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
                if let Some(scope) = &scope {
                    scope.req.check_count(parts.len())?;
                }
                let batch_stmts: Vec<PreparedSql> = parts
                    .into_iter()
                    .map(|s| PreparedSql::new(s, Vec::new()))
                    .collect();
                let mut results = self
                    .batch_scoped(batch_stmts, priority.into(), scope)
                    .await?;
                return Ok(results.pop().unwrap_or_else(empty_query_result));
            }
        }

        if looks_like_single_read(&stmt.sql)
            && let Some(qr) = self
                .readers
                .try_read(stmt.clone(), priority, scope.clone())
                .await?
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
        queue.push_write(priority.into(), WritePayload::Query(stmt, tx, scope));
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
        self.batch_scoped(statements, priority, None).await
    }

    pub(crate) async fn batch_scoped(
        &self,
        statements: Vec<PreparedSql>,
        priority: Priority,
        scope: Option<Arc<Scope>>,
    ) -> Result<Vec<QueryResult>, SqlError> {
        if let Some(scope) = &scope {
            scope.check()?;
        }
        self.touch();
        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(priority, WritePayload::Batch(statements, tx, scope));
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Apply `_mosetta_migrations` idempotently inside the Group Commit writer.
    pub async fn migrate(&self, migrations: Vec<SqlMigration>) -> Result<Vec<String>, SqlError> {
        self.migrate_scoped(migrations, None).await
    }

    pub(crate) async fn migrate_scoped(
        &self,
        migrations: Vec<SqlMigration>,
        scope: Option<Arc<Scope>>,
    ) -> Result<Vec<String>, SqlError> {
        if let Some(scope) = &scope {
            scope.check()?;
        }
        self.touch();
        let queue = self.active_writer_queue()?;
        let (tx, rx) = oneshot::channel();
        queue.push_write(
            Priority::Critical,
            WritePayload::Migrate(migrations, tx, scope),
        );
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

    /// Capture an LSN-consistent binary SQLite snapshot directly to `dst_path` on disk (O(1) RAM).
    /// Returns `(generation, lsn, total_bytes)`.
    pub async fn take_snapshot_to_file(
        &self,
        dst_path: PathBuf,
    ) -> Result<(u64, u64, u64), SqlError> {
        self.snapshot_to_file(dst_path, None).await
    }

    pub(crate) async fn snapshot_to_file(
        &self,
        dst_path: PathBuf,
        cleanup: Option<Arc<TemporarySnapshot>>,
    ) -> Result<(u64, u64, u64), SqlError> {
        self.touch();
        let queue = self
            .writer_queue
            .lock()
            .clone()
            .ok_or(SqlError::ReadOnlyOrFrozen)?;
        let (tx, rx) = oneshot::channel();
        queue.push_control(ControlCommand::TakeSnapshotToFile {
            dst_path,
            cleanup,
            reply: tx,
        });
        rx.await.map_err(|_| SqlError::Closed)?
    }

    /// Freeze writes on this primary for managed handoff; returns `(generation, final_lsn)`.
    pub async fn freeze_for_handoff(&self) -> Result<(u64, u64), SqlError> {
        let queue = self
            .writer_queue
            .lock()
            .clone()
            .ok_or(SqlError::ReadOnlyOrFrozen)?;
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

    fn reset_replica_position(&self) {
        let freed = {
            let mut state = self.repl_state.write();
            state.generation = 0;
            state.lsn = 0;
            state.history.clear();
            let prev = state.history_bytes;
            state.history_bytes = 0;
            prev
        };
        self.wal_budget.sub_bytes(freed);
        let _ = self.lsn_tx.send(0);
    }

    fn mark_needs_snapshot_locked(&self, state: &mut ReplicaState) {
        self.readers.clear();
        *state = ReplicaState::NeedsSnapshot;
        self.reset_replica_position();
    }

    fn recover_undo_locked(&self, state: &mut ReplicaState) -> Result<(), SqlError> {
        match crate::replica_undo::recover_checked(&self.path) {
            Ok(()) => {
                if *state != ReplicaState::NeedsSnapshot {
                    *state = ReplicaState::Ready;
                }
                Ok(())
            }
            Err(crate::replica_undo::ApplyError::Rollbackable(err)) => {
                *state = ReplicaState::NeedsUndo;
                Err(err)
            }
            Err(crate::replica_undo::ApplyError::Unconfirmed(err)) => {
                self.mark_needs_snapshot_locked(state);
                Err(err)
            }
        }
    }

    fn ensure_replica_ready_locked(&self, state: &mut ReplicaState) -> Result<(), SqlError> {
        if *state == ReplicaState::NeedsSnapshot {
            return Err(SqlError::Replication("replica recovery required".into()));
        }
        self.recover_undo_locked(state)?;
        if crate::replica_undo::has_recovery_marker(&self.path)? {
            self.mark_needs_snapshot_locked(state);
            return Err(SqlError::Replication("replica recovery required".into()));
        }
        Ok(())
    }

    fn apply_replica_snapshot_inner(
        &self,
        generation: u64,
        lsn: u64,
        install: impl FnOnce(&Path) -> Result<(), crate::replica_undo::ApplyError>,
    ) -> Result<(), SqlError> {
        let role = self.role.lock();
        if *role != DbRole::Replica {
            return Err(SqlError::Replication(
                "cannot apply replica snapshot to a primary database".into(),
            ));
        }
        let mut state = self.replica_apply_lock.write();
        self.readers.clear();
        let was_needs_snapshot = *state == ReplicaState::NeedsSnapshot;
        self.recover_undo_locked(&mut state)?;
        if was_needs_snapshot || crate::replica_undo::has_recovery_marker(&self.path)? {
            *state = ReplicaState::NeedsSnapshot;
        }
        match install(&self.path) {
            Ok(()) => {
                *state = ReplicaState::Ready;
            }
            Err(crate::replica_undo::ApplyError::Rollbackable(err)) => {
                return Err(err);
            }
            Err(crate::replica_undo::ApplyError::Unconfirmed(err)) => {
                self.mark_needs_snapshot_locked(&mut state);
                return Err(err);
            }
        }
        let freed = {
            let mut repl = self.repl_state.write();
            repl.generation = generation;
            repl.lsn = lsn;
            repl.history.clear();
            let prev = repl.history_bytes;
            repl.history_bytes = 0;
            prev
        };
        self.wal_budget.sub_bytes(freed);
        let _ = self.lsn_tx.send(lsn);
        Ok(())
    }

    /// Apply a snapshot received from primary on a replica DB.
    pub fn apply_replica_snapshot(
        &self,
        generation: u64,
        lsn: u64,
        snapshot_bytes: &[u8],
    ) -> Result<(), SqlError> {
        self.apply_replica_snapshot_inner(generation, lsn, |path| {
            install_snapshot_to_replica_file(path, snapshot_bytes)
        })
    }

    /// Apply a streamed snapshot file on disk atomically onto a replica DB (O(1) RAM).
    pub fn apply_replica_snapshot_file(
        &self,
        generation: u64,
        lsn: u64,
        staged_path: &Path,
    ) -> Result<(), SqlError> {
        self.apply_replica_snapshot_inner(generation, lsn, |path| {
            install_snapshot_file_to_replica(path, staged_path)
        })
    }

    /// Apply a verified WAL frame batch received from primary on a replica DB.
    pub fn apply_replica_wal_batch(&self, batch: &WalFrameBatch) -> Result<u64, SqlError> {
        let role = self.role.lock();
        if *role != DbRole::Replica {
            return Err(SqlError::Replication(
                "cannot apply WAL batch to a primary database".into(),
            ));
        }
        batch.verify_crc()?;
        let mut state = self.replica_apply_lock.write();
        self.ensure_replica_ready_locked(&mut state)?;
        {
            let repl = self.repl_state.read();
            if batch.lsn <= repl.lsn && batch.generation == repl.generation {
                // Idempotent duplicate frame batch
                return Ok(repl.lsn);
            }
            if batch.generation != repl.generation || repl.generation == 0 {
                return Err(SqlError::Replication(format!(
                    "WAL generation {} does not match the installed snapshot {}",
                    batch.generation, repl.generation
                )));
            }
            if batch.lsn != repl.lsn + 1 {
                return Err(SqlError::Replication(format!(
                    "non-contiguous WAL batch lsn={} (expected={})",
                    batch.lsn,
                    repl.lsn + 1
                )));
            }
        }

        // Save the original pages before touching a live replica. Never advance the
        // LSN or expose an incomplete or unconfirmed update when apply, recovery, or sync fails.
        *state = ReplicaState::NeedsUndo;
        match crate::replica_undo::protected_apply(&self.path, batch, || {
            apply_wal_batch_to_replica_file(&self.path, batch)
        }) {
            Ok(()) => {
                *state = ReplicaState::Ready;
            }
            Err(crate::replica_undo::ApplyError::Rollbackable(error)) => {
                self.readers.clear();
                self.recover_undo_locked(&mut state)?;
                return Err(error);
            }
            Err(crate::replica_undo::ApplyError::Unconfirmed(error)) => {
                self.mark_needs_snapshot_locked(&mut state);
                return Err(error);
            }
        }
        {
            let mut repl = self.repl_state.write();
            repl.generation = batch.generation;
            repl.lsn = batch.lsn;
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

        let mut state = self.replica_apply_lock.write();
        self.readers.clear();
        self.ensure_replica_ready_locked(&mut state)?;

        let (new_gen, cur_lsn, freed) = {
            let mut state = self.repl_state.write();
            state.generation += 1;
            state.history.clear();
            let prev = state.history_bytes;
            state.history_bytes = 0;
            (state.generation, state.lsn, prev)
        };
        self.wal_budget.sub_bytes(freed);

        let writer_conn = open_writer_conn(&self.path, &self.config)?;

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
            self.wal_budget.clone(),
            self.wal_history_retained.clone(),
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
        self.readers.close();
        if let Some(queue) = self.writer_queue.lock().take() {
            let (tx, _rx) = oneshot::channel();
            queue.push_control(ControlCommand::Shutdown { reply: tx });
        }
        if let Some(handle) = self.writer_thread.lock().take() {
            let _ = handle.join();
        }
        self.clear_wal_history();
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
    wal_budget: Arc<WalHistoryBudget>,
    wal_history_retained: Arc<AtomicBool>,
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
                wal_budget,
                wal_history_retained,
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
    wal_budget: Arc<WalHistoryBudget>,
    wal_history_retained: Arc<AtomicBool>,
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
                &wal_budget,
                &wal_history_retained,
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
                ControlCommand::TakeSnapshotToFile {
                    dst_path,
                    cleanup: _cleanup,
                    reply,
                } => {
                    if reply.is_closed() {
                        continue;
                    }
                    let (generation, lsn) = {
                        let s = repl_state.read();
                        (s.generation, s.lsn)
                    };
                    let res = snapshot_connection_to_file(&conn, &dst_path)
                        .map(|len| (generation, lsn, len));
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
    fn error(&self) -> Option<&SqlError> {
        match self {
            Self::Query(_, r, _) => r.as_ref().err(),
            Self::Batch(_, r, _) => r.as_ref().err(),
            Self::Migrate(_, r) => r.as_ref().err(),
            Self::HranaConditional(_, r) => r.as_ref().err(),
        }
    }

    fn deliver(self, timings_base: &SqlPhaseTimings, commit_err: Option<&rusqlite::Error>) {
        let code = match commit_err.and_then(rusqlite::Error::sqlite_error_code) {
            Some(rusqlite::ErrorCode::DiskFull) => "SQLITE_FULL",
            _ => "SQLITE_IOERR",
        };
        match self {
            Self::Query(tx, mut res, qwait) => {
                if let Some(msg) = commit_err {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: Some(code.into()),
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
                        code: Some(code.into()),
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
                        code: Some(code.into()),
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
    wal_budget: &WalHistoryBudget,
    wal_history_retained: &AtomicBool,
    wal_tx: &broadcast::Sender<WalFrameBatch>,
    lsn_tx: &watch::Sender<u64>,
    batch_buf: &mut Vec<(Instant, WritePayload)>,
) {
    if frozen.load(Ordering::Acquire) {
        for (_, payload) in batch_buf.drain(..) {
            match payload {
                WritePayload::Query(_, tx, _) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
                WritePayload::Batch(_, tx, _) => {
                    let _ = tx.send(Err(SqlError::ReadOnlyOrFrozen));
                }
                WritePayload::Migrate(_, tx, _) => {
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
                WritePayload::Query(_, tx, _) => {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: code.clone(),
                        message: msg.clone(),
                    }));
                }
                WritePayload::Batch(_, tx, _) => {
                    let _ = tx.send(Err(SqlError::Statement {
                        index: 0,
                        code: code.clone(),
                        message: msg.clone(),
                    }));
                }
                WritePayload::Migrate(_, tx, _) => {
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
    let mut abort = None;

    for (enqueued_at, payload) in batch_buf.drain(..) {
        let qwait = group_start
            .saturating_duration_since(enqueued_at)
            .as_micros() as u64;
        metrics
            .total_queue_wait_us
            .fetch_add(qwait, Ordering::Relaxed);

        // A ROLLBACK conflict can abort SQLite's outer transaction. Never
        // let a subsequent SAVEPOINT silently become a standalone commit.
        let sp_res = if abort.is_some() || conn.is_autocommit() {
            Err(rusqlite::Error::InvalidQuery)
        } else {
            conn.execute_batch("SAVEPOINT gc_item")
        };
        if let Err(e) = sp_res {
            let err = SqlError::Sqlite(e);
            match payload {
                WritePayload::Query(_, tx, _) => {
                    outcomes.push(PendingOutcome::Query(tx, Err(err), qwait))
                }
                WritePayload::Batch(_, tx, _) => {
                    outcomes.push(PendingOutcome::Batch(tx, Err(err), qwait))
                }
                WritePayload::Migrate(_, tx, _) => {
                    outcomes.push(PendingOutcome::Migrate(tx, Err(err)))
                }
                WritePayload::HranaConditionalBatch(_, tx) => {
                    outcomes.push(PendingOutcome::HranaConditional(tx, Err(err)))
                }
            }
            continue;
        }

        let outcome = match payload {
            WritePayload::Query(stmt, tx, scope) => {
                let _timer = scope.as_ref().map(|s| s.start(enqueued_at));
                let res = Policy::writer(conn, scope.as_ref()).and_then(|_policy| {
                    execute_statement_on_conn(conn, &stmt, 0, &mut Meter::new(scope.as_deref()))
                });
                if let Ok(ref qr) = res {
                    total_rows_read += qr.rows_read;
                    total_rows_written += qr.rows_written;
                }
                PendingOutcome::Query(tx, res, qwait)
            }
            WritePayload::Batch(stmts, tx, scope) => {
                let _timer = scope.as_ref().map(|s| s.start(enqueued_at));
                let res = Policy::writer(conn, scope.as_ref()).and_then(|_policy| {
                    let mut meter = Meter::new(scope.as_deref());
                    let mut results = Vec::with_capacity(stmts.len());
                    for (idx, stmt) in stmts.iter().enumerate() {
                        let qr = execute_statement_on_conn(conn, stmt, idx, &mut meter)?;
                        total_rows_read += qr.rows_read;
                        total_rows_written += qr.rows_written;
                        results.push(qr);
                    }
                    Ok(results)
                });
                PendingOutcome::Batch(tx, res, qwait)
            }
            WritePayload::Migrate(migrations, tx, scope) => {
                let _timer = scope.as_ref().map(|s| s.start(enqueued_at));
                let res = apply_migrations_scoped(
                    conn,
                    DEFAULT_MIGRATIONS_TABLE,
                    &migrations,
                    scope.as_ref(),
                );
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

        // SQLITE_FULL may roll back the *outer* transaction, invalidating prior
        // successes too. Never acknowledge any of them or commit after a failed rollback.
        if let Some(error) = outcome.error() {
            if conn.is_autocommit() {
                let code = if error.sqlite_code() == Some("SQLITE_FULL") {
                    rusqlite::ffi::SQLITE_FULL
                } else {
                    rusqlite::ffi::SQLITE_ABORT
                };
                abort = Some(rusqlite::Error::SqliteFailure(
                    rusqlite::ffi::Error::new(code), Some(error.to_string()),
                ));
            } else if let Err(e) = conn.execute_batch("ROLLBACK TO SAVEPOINT gc_item; RELEASE SAVEPOINT gc_item") {
                abort = Some(e);
            }
        } else if let Err(e) = conn.execute_batch("RELEASE SAVEPOINT gc_item") {
            abort = Some(e);
        } else {
            any_ok = true;
        }
        outcomes.push(outcome);
    }
    let statements_us = t_stmts.elapsed().as_micros() as u64;

    // 3. Physical COMMIT + fsync/F_FULLFSYNC (or ROLLBACK if every item in group failed)
    let t_commit = Instant::now();
    let commit_err = if abort.is_some() || !any_ok {
        if !conn.is_autocommit() {
            let _ = conn.execute_batch("ROLLBACK");
        }
        abort
    } else {
        let failed = conn.execute_batch("COMMIT").err();
        if failed.is_some() && !conn.is_autocommit() {
            let _ = conn.execute_batch("ROLLBACK");
        }
        failed
    };
    if let Some(e) = &commit_err
        && e.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull)
    {
        tracing::warn!(target: "mosetta_sql", "SQLITE_FULL: group write failed, check storage capacity before resuming writes");
    }
    let commit_us = t_commit.elapsed().as_micros() as u64;

    // 4. Capture newly committed WAL frames & advance LSN before sending ACKs!
    if commit_err.is_none()
        && any_ok
        && let Some(reader) = wal_reader.as_mut()
    {
        match reader.read_committed_groups() {
            Ok(groups) => {
                let mut need_global_evict = false;
                for group in groups {
                    let has_subscribers = wal_tx.receiver_count() > 0;
                    let retain_history = has_subscribers
                        || wal_history_retained.load(Ordering::Acquire)
                        || wal_budget.incremental_backup_enabled();

                    if !retain_history {
                        // Zero subscribers and no incremental backup retention: advance LSN
                        // without copying page payloads into RAM, and drop any stale history.
                        let (lsn, freed) = {
                            let mut state = repl_state.write();
                            state.lsn += 1;
                            let prev_bytes = state.history_bytes;
                            if prev_bytes > 0 {
                                state.history.clear();
                                state.history_bytes = 0;
                            }
                            (state.lsn, prev_bytes)
                        };
                        if freed > 0 {
                            wal_budget.sub_bytes(freed);
                        }
                        let _ = lsn_tx.send(lsn);
                        continue;
                    }

                    let page_size = group.page_size;
                    let db_page_count = group.db_page_count;
                    let pages = group.pages;
                    let (batch, freed_local, added_local) = {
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
                        let batch_bytes = batch.estimated_bytes();
                        let max_budget = wal_budget.max_bytes();
                        let mut freed = 0usize;
                        let mut added = 0usize;
                        if max_budget > 0 && batch_bytes <= max_budget {
                            state.history.push_back(batch.clone());
                            state.history_bytes = state.history_bytes.saturating_add(batch_bytes);
                            added = batch_bytes;
                            while state.history.len() > config.wal_history_limit
                                || state.history_bytes > max_budget
                            {
                                let Some(old) = state.history.pop_front() else {
                                    break;
                                };
                                let ob = old.estimated_bytes();
                                state.history_bytes = state.history_bytes.saturating_sub(ob);
                                freed = freed.saturating_add(ob);
                            }
                        } else if state.history_bytes > 0 {
                            // Batch alone exceeds global budget -> drop stale history so
                            // catch-up falls back cleanly to chunked binary Snapshot.
                            freed = state.history_bytes;
                            state.history.clear();
                            state.history_bytes = 0;
                        }
                        (batch, freed, added)
                    };
                    if freed_local > 0 {
                        wal_budget.sub_bytes(freed_local);
                    }
                    if added_local > 0 {
                        let total_after = wal_budget.add_bytes(added_local);
                        if total_after > wal_budget.max_bytes() {
                            need_global_evict = true;
                        }
                    }
                    let _ = lsn_tx.send(batch.lsn);
                    if has_subscribers {
                        let _ = wal_tx.send(batch);
                    }
                }
                if need_global_evict {
                    wal_budget.enforce_global_limit();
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
        outcome.deliver(&timings_base, commit_err.as_ref());
    }
}

fn execute_readonly_on_conn(
    conn: &Connection,
    stmt_in: &PreparedSql,
    meter: &mut Meter<'_>,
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

    let meta = stmt.columns();
    for col in &meta {
        let bytes = col.name().len() + col.decl_type().map_or(0, str::len);
        meter.account(0, 64 + bytes * 3)?;
    }
    let columns: Vec<SqlColumn> = meta
        .iter()
        .map(|c| SqlColumn {
            name: c.name().to_string(),
            decltype: c.decl_type().map(str::to_string),
        })
        .collect();
    let col_count = columns.len();
    let bound: Vec<rusqlite::types::Value> =
        stmt_in.params.iter().map(SqlValue::to_rusqlite).collect();

    let mut rows_iter =
        stmt.query(params_from_iter(bound.iter()))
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
        meter.row(col_count)?;
        let mut out_row = Vec::with_capacity(col_count);
        for idx in 0..col_count {
            let val = row.get_ref(idx).map_err(|e| SqlError::Statement {
                index: 0,
                code: sqlite_error_code_string(&e),
                message: e.to_string(),
            })?;
            meter.value(val)?;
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
    meter: &mut Meter<'_>,
) -> Result<QueryResult, SqlError> {
    let mut stmt = conn
        .prepare_cached(&stmt_in.sql)
        .map_err(|e| SqlError::Statement {
            index,
            code: sqlite_error_code_string(&e),
            message: e.to_string(),
        })?;

    let meta = stmt.columns();
    for col in &meta {
        let bytes = col.name().len() + col.decl_type().map_or(0, str::len);
        meter.account(0, 64 + bytes * 3)?;
    }
    let columns: Vec<SqlColumn> = meta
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
        let mut rows_iter =
            stmt.query(params_from_iter(bound.iter()))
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
            meter.row(col_count)?;
            let mut out_row = Vec::with_capacity(col_count);
            for idx in 0..col_count {
                let val = row.get_ref(idx).map_err(|e| SqlError::Statement {
                    index,
                    code: sqlite_error_code_string(&e),
                    message: e.to_string(),
                })?;
                meter.value(val)?;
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
        let last_row_id = if changes > 0 {
            conn.last_insert_rowid()
        } else {
            0
        };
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
        match execute_statement_on_conn(conn, &prepared, idx, &mut Meter::default()) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::functions::FunctionFlags;
    use tempfile::TempDir;

    #[test]
    fn disk_full_rolls_back_the_entire_write_group_and_recovers_live() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("group.sqlite");
        let config = SqlEngineConfig::new(dir.path());
        let conn = open_writer_conn(&path, &config).unwrap();
        conn.execute_batch(
            "CREATE TABLE publication(version INTEGER PRIMARY KEY, content BLOB);
             INSERT INTO publication VALUES(1, zeroblob(16));
             PRAGMA max_page_count=8;",
        )
        .unwrap();
        let observer =
            Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let contents = || {
            observer
                .query_row(
                    "SELECT count(*), min(version), length(content) FROM publication",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    },
                )
                .unwrap()
        };
        let mut reader = WalTailReader::new(&path);
        reader.seek_to_end().unwrap();
        let mut reader = Some(reader);
        let state = RwLock::new(ReplicationState {
            generation: 1,
            lsn: 0,
            history: VecDeque::new(),
            history_bytes: 0,
        });
        let budget = WalHistoryBudget::new(config.wal_history_max_bytes);
        let metrics = SharedSqlMetrics::default();
        let (wal, mut frames) = broadcast::channel(4);
        let (lsn, cursor) = watch::channel(0);
        // Supply the writer a single group directly. Scheduler timing must never
        // turn this into three independent transactions.
        let mut commit = |requests: &[&[&str]]| {
            let mut replies = Vec::new();
            let mut group = Vec::new();
            for statements in requests {
                let (tx, rx) = oneshot::channel();
                let queries = statements
                    .iter()
                    .map(|sql| PreparedSql::new(*sql, vec![]))
                    .collect();
                group.push((Instant::now(), WritePayload::Batch(queries, tx, None)));
                replies.push(rx);
            }
            execute_group_commit(
                "group",
                &conn,
                &config,
                &metrics,
                &AtomicBool::new(false),
                &mut reader,
                &state,
                &budget,
                &AtomicBool::new(false),
                &wal,
                &lsn,
                &mut group,
            );
            replies
                .into_iter()
                .map(|mut rx| rx.try_recv().unwrap())
                .collect::<Vec<_>>()
        };
        let results = commit(&[
            &["INSERT INTO publication VALUES(10, zeroblob(16))"],
            &[
                "UPDATE publication SET version=2 WHERE version=1",
                "INSERT INTO publication VALUES(3, zeroblob(65536))",
            ],
            &["INSERT INTO publication VALUES(20, zeroblob(16))"],
        ]);
        assert_eq!(results.len(), 3);
        for result in results {
            let err = result.unwrap_err();
            assert_eq!(err.sqlite_code(), Some("SQLITE_FULL"), "{err}");
        }
        assert!(conn.is_autocommit());
        assert_eq!(contents(), (1, 1, 16));
        assert_eq!(state.read().lsn, 0);
        assert!(!cursor.has_changed().unwrap());
        assert!(frames.is_empty());

        conn.execute_batch("PRAGMA max_page_count=64").unwrap();
        let mut retry = commit(&[&["UPDATE publication SET version=2, content=zeroblob(65536)"]]);
        retry.pop().unwrap().unwrap();
        assert_eq!(contents(), (1, 2, 65536));
        assert_eq!(*cursor.borrow(), 1);
        assert_eq!(state.read().lsn, 1);
        assert!(frames.try_recv().is_ok());
        assert!(frames.is_empty());
    }

    #[tokio::test]
    async fn active_read_blocked_on_barrier_finishes_after_close_without_re_pooling_and_queued_waiter_fails_closed()
     {
        let dir = TempDir::new().unwrap();
        let mut cfg = SqlEngineConfig::new(dir.path());
        cfg.readers_per_db = 1;
        cfg.high_priority_readers_per_db = 1;
        let metrics = Arc::new(SharedSqlMetrics::default());
        let budget = WalHistoryBudget::new(cfg.wal_history_max_bytes);
        let db = Arc::new(
            NamespaceDb::open_primary(
                "app_unit_close".into(),
                dir.path().join("app_unit_close.sqlite"),
                cfg,
                metrics,
                budget,
                1,
                0,
            )
            .unwrap(),
        );

        // Warm normal pool, verify clear() drops pooled conns without closing pool.
        db.query(
            PreparedSql::new("SELECT 1", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();
        assert_eq!(db.readers.normal_conns.lock().len(), 1);
        db.readers.clear();
        assert!(db.readers.normal_conns.lock().is_empty());
        assert!(!db.readers.closed.load(Ordering::Acquire));

        // Re-warm and attach a test-only SQLite scalar function on the pooled reader connection
        // so the active read blocks deterministically inside SQLite with zero sleeps/prod hooks.
        db.query(
            PreparedSql::new("SELECT 1", vec![]),
            QueryPriority::Normal,
            ReadConsistency::Eventual,
        )
        .await
        .unwrap();

        let (entered_tx, entered_rx) = oneshot::channel::<()>();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_udf = release.clone();
        {
            let conns = db.readers.normal_conns.lock();
            assert_eq!(conns.len(), 1);
            conns[0]
                .0
                .create_scalar_function(
                    "test_barrier",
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
                            assert!(
                                !res.timed_out(),
                                "test barrier timed out waiting for release"
                            );
                        }
                        Ok(42i64)
                    },
                )
                .unwrap();
        }

        // Start the active read and wait deterministically until it is inside SQLite execution.
        let db_active = db.clone();
        let active_task = tokio::spawn(async move {
            db_active
                .query(
                    PreparedSql::new("SELECT test_barrier()", vec![]),
                    QueryPriority::Normal,
                    ReadConsistency::Eventual,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("timed out waiting for active reader to enter SQLite")
            .expect("entered channel dropped");

        // Enqueue a second normal read and wait deterministically until it is queued on normal_sem.
        let db_queued = db.clone();
        let queued_task = tokio::spawn(async move {
            db_queued
                .query(
                    PreparedSql::new("SELECT 2", vec![]),
                    QueryPriority::Normal,
                    ReadConsistency::Eventual,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while db.readers.normal_sem.waiting_count() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed out waiting for queued reader to block on normal_sem");

        // Terminally close the NamespaceDb while active_task is blocked inside SQLite.
        let db_close = db.clone();
        tokio::task::spawn_blocking(move || db_close.close_sync())
            .await
            .unwrap();

        // Queued waiter must fail closed immediately even before active_task is released.
        let queued_err = tokio::time::timeout(Duration::from_secs(5), queued_task)
            .await
            .expect("queued waiter did not wake on close")
            .unwrap()
            .expect_err("queued reader waiter must fail closed");
        assert!(matches!(queued_err, SqlError::Closed), "got {queued_err:?}");
        assert!(!active_task.is_finished());

        // Release the barrier and confirm the already-active read finishes cleanly without re-pooling.
        {
            let (lock, cv) = &*release;
            *lock.lock() = true;
            cv.notify_all();
        }
        let qr = tokio::time::timeout(Duration::from_secs(5), active_task)
            .await
            .expect("active read did not finish after barrier release")
            .unwrap()
            .expect("active read must succeed");
        assert_eq!(qr.rows, vec![vec![SqlValue::Integer(42)]]);

        assert!(db.readers.closed.load(Ordering::Acquire));
        assert!(
            db.readers.normal_conns.lock().is_empty(),
            "finished active read must not push conn back into closed pool"
        );
        assert!(db.readers.high_conns.lock().is_empty());
    }

    #[tokio::test]
    async fn held_permit_waiter_fails_closed_on_terminal_close_without_opening_conn() {
        let dir = TempDir::new().unwrap();
        let mut cfg = SqlEngineConfig::new(dir.path());
        cfg.readers_per_db = 1;
        cfg.high_priority_readers_per_db = 1;
        let metrics = Arc::new(SharedSqlMetrics::default());
        let budget = WalHistoryBudget::new(cfg.wal_history_max_bytes);
        let db = Arc::new(
            NamespaceDb::open_primary(
                "app_unit_permit".into(),
                dir.path().join("app_unit_permit.sqlite"),
                cfg,
                metrics,
                budget,
                1,
                0,
            )
            .unwrap(),
        );

        let permit = db
            .readers
            .normal_sem
            .try_acquire(Priority::Normal)
            .expect("single normal permit available");

        let db_waiter = db.clone();
        let waiter = tokio::spawn(async move {
            db_waiter
                .query(
                    PreparedSql::new("SELECT 1", vec![]),
                    QueryPriority::Normal,
                    ReadConsistency::Eventual,
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while db.readers.normal_sem.waiting_count() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("waiter did not enqueue on normal_sem");

        let db_close = db.clone();
        tokio::task::spawn_blocking(move || db_close.close_sync())
            .await
            .unwrap();

        let err = tokio::time::timeout(Duration::from_secs(5), waiter)
            .await
            .expect("waiter did not fail on close")
            .unwrap()
            .expect_err("waiter must fail closed");
        assert!(matches!(err, SqlError::Closed), "got {err:?}");

        drop(permit);
        assert!(db.readers.normal_conns.lock().is_empty());
        assert!(db.readers.high_conns.lock().is_empty());
    }
}
