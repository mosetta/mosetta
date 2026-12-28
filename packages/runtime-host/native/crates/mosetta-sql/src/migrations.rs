use crate::budget::Scope;
use crate::error::SqlError;
use crate::policy::Policy;
use crate::splitter::{SqlScriptSplitter, is_transaction_control_stmt};
use mosetta_host_api::SqlMigration;
use rusqlite::{Connection, params};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_MIGRATIONS_TABLE: &str = "_mosetta_migrations";

pub fn validate_table_name(name: &str) -> Result<(), SqlError> {
    if name.is_empty() {
        return Err(SqlError::InvalidIdentifier(name.to_string()));
    }
    let bytes = name.as_bytes();
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return Err(SqlError::InvalidIdentifier(name.to_string()));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return Err(SqlError::InvalidIdentifier(name.to_string()));
    }
    Ok(())
}

/// Format current UTC wall-clock time as ISO 8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`) without extra crates.
pub fn now_iso8601() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    format_unix_ms_iso8601(total_secs, millis)
}

pub fn format_unix_ms_iso8601(total_secs: u64, millis: u32) -> String {
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    // Howard Hinnant civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Prepared, validated migration batch ready to run inside an enclosing transaction/savepoint.
pub fn validate_and_dedupe_migrations(
    migrations: &[SqlMigration],
) -> Result<Vec<(String, Vec<String>)>, SqlError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(migrations.len());
    for step in migrations {
        if step.name.trim().is_empty() {
            return Err(SqlError::Migration {
                migration_name: None,
                message: "migration name must be a non-empty string".to_string(),
            });
        }
        if !seen.insert(step.name.clone()) {
            continue;
        }
        let stmts = SqlScriptSplitter::split(&step.sql);
        for sql in &stmts {
            if is_transaction_control_stmt(sql) {
                return Err(SqlError::Migration {
                    migration_name: Some(step.name.clone()),
                    message: "a migration cannot control its enclosing transaction".to_string(),
                });
            }
        }
        out.push((step.name.clone(), stmts));
    }
    Ok(out)
}

/// Apply validated migrations idempotently inside the caller's active transaction/savepoint.
///
/// Compatible with `packages/sqlite-http/src/migrations.ts` (`_mosetta_migrations(name, applied_at)`).
pub fn apply_migrations_on_conn(
    conn: &Connection,
    table_name: &str,
    migrations: &[SqlMigration],
) -> Result<(Vec<String>, u64), SqlError> {
    apply_migrations_scoped(conn, table_name, migrations, None)
}

pub(crate) fn apply_migrations_scoped(
    conn: &Connection,
    table_name: &str,
    migrations: &[SqlMigration],
    scope: Option<&Arc<Scope>>,
) -> Result<(Vec<String>, u64), SqlError> {
    if let Some(scope) = scope {
        scope.check()?;
    }
    validate_table_name(table_name)?;
    let steps = validate_and_dedupe_migrations(migrations)?;
    if let Some(scope) = scope {
        scope
            .req
            .check_count(steps.iter().map(|(_, sql)| sql.len()).sum())?;
    }

    let create_ledger = format!(
        "CREATE TABLE IF NOT EXISTS {table_name} (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
    );
    conn.execute(&create_ledger, [])?;

    // Bound lookup and allocations by the request, not the size of the ledger.
    let mut pending = Vec::with_capacity(steps.len());
    {
        let mut stmt = conn.prepare(&format!("SELECT 1 FROM {table_name} WHERE name = ?"))?;
        for step in &steps {
            if !stmt.exists([&step.0])? {
                pending.push(step);
            }
        }
    }
    if pending.is_empty() {
        return Ok((Vec::new(), 0));
    }

    let now = now_iso8601();
    let insert_sql = format!("INSERT INTO {table_name} (name, applied_at) VALUES (?, ?)");
    let mut applied = Vec::with_capacity(pending.len());
    let mut total_written: u64 = 0;

    for (name, stmts) in pending {
        conn.execute(&insert_sql, params![name, &now])
            .map_err(|e| SqlError::Migration {
                migration_name: Some(name.clone()),
                message: e.to_string(),
            })?;
        total_written += 1;

        // The host alone writes the ledger.
        let _policy = Policy::writer(conn, scope)?;
        for sql in stmts {
            let changed = conn.execute(sql, []).map_err(|e| SqlError::Migration {
                migration_name: Some(name.clone()),
                message: e.to_string(),
            })?;
            total_written += changed as u64;
        }
        applied.push(name.clone());
    }

    Ok((applied, total_written))
}

/// Helper to return a map of applied migration names to timestamps.
pub fn list_applied_migrations(
    conn: &Connection,
    table_name: &str,
) -> Result<HashMap<String, String>, SqlError> {
    validate_table_name(table_name)?;
    let exists: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            params![table_name],
            |r| r.get(0),
        )
        .ok();
    if exists.is_none() {
        return Ok(HashMap::new());
    }
    let mut stmt = conn.prepare(&format!("SELECT name, applied_at FROM {table_name}"))?;
    let mut rows = stmt.query([])?;
    let mut out = HashMap::new();
    while let Some(row) = rows.next()? {
        out.insert(row.get(0)?, row.get(1)?);
    }
    Ok(out)
}
