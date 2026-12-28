//! Install policy for the lifetime of one SQLite operation. Never rely on
//! first-token checks for authorization: SQLite can reprepare on schema change.
use crate::SqlError;
use crate::budget::Scope;
use crate::migrations::DEFAULT_MIGRATIONS_TABLE;
use rusqlite::{
    Connection,
    hooks::{AuthAction, AuthContext, Authorization},
    limits::Limit,
};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

fn authorize(context: AuthContext<'_>, read_only: bool) -> Authorization {
    use AuthAction::*;
    let allowed = match context.action {
        Read { .. } | Select | Recursive => true,
        Function { function_name } => !["load_extension", "readfile", "writefile"]
            .iter()
            .any(|s| function_name.eq_ignore_ascii_case(s)),
        Pragma { pragma_name, .. } => [
            "table_info",
            "table_xinfo",
            "index_info",
            "index_xinfo",
            "index_list",
            "foreign_key_list",
        ]
        .iter()
        .any(|s| pragma_name.eq_ignore_ascii_case(s)),
        _ if read_only => false,
        CreateTable { table_name }
        | DropTable { table_name }
        | Insert { table_name }
        | Update { table_name, .. }
        | Delete { table_name }
        | AlterTable { table_name, .. }
        | CreateIndex { table_name, .. }
        | DropIndex { table_name, .. }
        | CreateTrigger { table_name, .. }
        | DropTrigger { table_name, .. } => {
            !table_name.eq_ignore_ascii_case(DEFAULT_MIGRATIONS_TABLE)
        }
        CreateView { view_name } | DropView { view_name } => {
            !view_name.eq_ignore_ascii_case(DEFAULT_MIGRATIONS_TABLE)
        }
        Reindex { .. } => true,
        // Connection state and transactions are owned by the host. In particular,
        // TEMP objects and attached databases must not outlive an invocation.
        _ => false,
    };
    if allowed {
        Authorization::Allow
    } else {
        Authorization::Deny
    }
}

/// Kept with a dedicated reader. Only policy identity survives reuse, never
/// an invocation token or deadline. A policy change invalidates the cache.
#[derive(Default)]
pub(crate) struct StatementPolicy {
    restricted: Option<bool>,
    limits: Vec<(Limit, i32)>,
}

impl StatementPolicy {
    fn apply(&mut self, db: &Connection, scope: Option<&Arc<Scope>>) -> Result<(), SqlError> {
        let restricted = scope
            .filter(|s| !s.req.system || s.req.read_only)
            .map(|s| s.req.read_only);
        if restricted == self.restricted {
            return Ok(());
        }
        db.flush_prepared_statement_cache();
        if let Some(read_only) = restricted {
            db.authorizer(Some(move |ctx: AuthContext<'_>| authorize(ctx, read_only)));
            self.restricted = restricted;
            for (limit, max) in [
                (Limit::SQLITE_LIMIT_LENGTH, 8 * 1024 * 1024),
                (Limit::SQLITE_LIMIT_SQL_LENGTH, 1024 * 1024),
                (Limit::SQLITE_LIMIT_EXPR_DEPTH, 128),
                (Limit::SQLITE_LIMIT_COMPOUND_SELECT, 128),
                (Limit::SQLITE_LIMIT_VDBE_OP, 250_000),
                (Limit::SQLITE_LIMIT_TRIGGER_DEPTH, 64),
                (Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 2048),
                (Limit::SQLITE_LIMIT_ATTACHED, 0),
            ] {
                let old = db.limit(limit)?;
                if old > max {
                    db.set_limit(limit, max)?;
                    self.limits.push((limit, old));
                }
            }
        } else {
            db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
            for (limit, old) in self.limits.drain(..) {
                db.set_limit(limit, old)?;
            }
            self.restricted = None;
        }
        Ok(())
    }
}

pub(crate) struct Policy<'a> {
    db: &'a Connection,
    writer: StatementPolicy,
    restore_busy: Option<Duration>,
    progress: bool,
}

impl<'a> Policy<'a> {
    fn new(db: &'a Connection) -> Self {
        Self {
            db,
            writer: StatementPolicy::default(),
            restore_busy: None,
            progress: false,
        }
    }

    /// Writer policy is always temporary, so the enclosing host transaction
    /// remains under host control. Never interrupt the shared SQLite writer.
    pub(crate) fn writer(db: &'a Connection, scope: Option<&Arc<Scope>>) -> Result<Self, SqlError> {
        if let Some(s) = scope {
            s.check()?;
        }
        let mut policy = Self::new(db);
        policy.writer.apply(db, scope)?;
        Ok(policy)
    }

    pub(crate) fn reader(
        db: &'a Connection,
        state: &mut StatementPolicy,
        scope: Option<&Arc<Scope>>,
        busy: Duration,
    ) -> Result<Self, SqlError> {
        let mut policy = Self::new(db);
        if let Some(s) = scope {
            s.check()?;
        }
        state.apply(db, scope)?;
        if let Some(scope) = scope {
            if let Some(deadline) = scope.req.deadline {
                db.busy_timeout(busy.min(deadline.saturating_duration_since(Instant::now())))?;
                policy.restore_busy = Some(busy);
            }
            let scope = scope.clone();
            db.progress_handler(1000, Some(move || scope.check().is_err()));
            policy.progress = true;
        }
        Ok(policy)
    }
}

impl Drop for Policy<'_> {
    fn drop(&mut self) {
        if self.progress {
            self.db.progress_handler(0, None::<fn() -> bool>);
        }
        if let Some(timeout) = self.restore_busy {
            let _ = self.db.busy_timeout(timeout);
        }
        let _ = self.writer.apply(self.db, None);
    }
}
