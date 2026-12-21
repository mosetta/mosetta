use super::{guarded, Instance, NapiPtr, Slot, RUN};
use libsql_server::{LocalSql, SqlValue, Stmt, StmtResult};
use std::{
    panic::{catch_unwind, AssertUnwindSafe},
    ptr, slice, str,
    sync::Arc,
};
use tokio::runtime::Handle;

// Inputs are copied on the JS thread. The libuv worker never accesses JS memory.
pub struct Job {
    _active: Arc<()>,
    slot: Option<Slot>,
    handle: Handle,
    sql: LocalSql,
    namespace: String,
    force_primary: bool,
    stmt: Option<Stmt>,
    result: Option<anyhow::Result<Option<StmtResult>>>,
}

unsafe fn string(p: *const u8, n: usize) -> String {
    str::from_utf8(slice::from_raw_parts(p, n))
        .unwrap()
        .to_owned()
}

#[no_mangle]
pub unsafe extern "C" fn sql_new(
    env: NapiPtr,
    ns: *const u8,
    n: usize,
    sql: *const u8,
    m: usize,
    lane: u32,
    force_primary: bool,
) -> *mut Job {
    guarded(ptr::null_mut(), || {
        let state = RUN.lock().unwrap();
        let Instance::Online(run) = &*state else {
            return ptr::null_mut();
        };
        if run.owner != env as usize || run.thread.is_finished() {
            return ptr::null_mut();
        }
        let slot = if lane == u32::MAX {
            None
        } else {
            let Some(slot) = run.slots.get(lane as usize) else {
                return ptr::null_mut();
            };
            Some(slot.clone())
        };
        Box::into_raw(Box::new(Job {
            _active: run.jobs.clone(),
            slot,
            handle: run.handle.clone(),
            sql: run.sql.clone(),
            namespace: string(ns, n),
            force_primary,
            stmt: (!sql.is_null()).then(|| Stmt::new(string(sql, m), true)),
            result: None,
        }))
    })
}

#[no_mangle]
pub unsafe extern "C" fn sql_bind(
    job: &mut Job,
    tag: i32,
    i: i64,
    f: f64,
    p: *const u8,
    n: usize,
) -> bool {
    guarded(false, || {
        let value = match tag {
            0 => SqlValue::Null,
            1 => SqlValue::Integer { value: i },
            2 => SqlValue::Float { value: f },
            3 => SqlValue::Text {
                value: string(p, n).into(),
            },
            4 => SqlValue::Blob {
                value: if n == 0 {
                    Default::default()
                } else {
                    slice::from_raw_parts(p, n).to_vec().into()
                },
            },
            _ => return false,
        };
        job.stmt.as_mut().unwrap().bind(value);
        true
    })
}

#[no_mangle]
pub extern "C" fn sql_run(job: &mut Job) {
    let result = catch_unwind(AssertUnwindSafe(|| {
        job.handle.block_on(async {
            let Some(stmt) = job.stmt.take() else {
                job.sql.create(&job.namespace).await?;
                return Ok(None);
            };
            let result = if let Some(slot) = &job.slot {
                let mut lock = slot
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("session busy"))?;
                let (ns, session) = lock.get_or_insert_with(|| {
                    (
                        job.namespace.clone(),
                        job.sql.session(job.namespace.clone(), None),
                    )
                });
                anyhow::ensure!(*ns == job.namespace, "session identity changed");
                session.execute(stmt, job.force_primary).await?
            } else {
                job.sql
                    .execute(&job.namespace, None, stmt, job.force_primary)
                    .await?
            };
            Ok(Some(result))
        })
    }));
    job.result = Some(result.unwrap_or_else(|_| Err(anyhow::anyhow!("SQL task panicked"))));
}

#[no_mangle]
pub unsafe extern "C" fn sql_drop(job: *mut Job) {
    guarded((), || drop(Box::from_raw(job)))
}

extern "C" {
    fn js_value(env: NapiPtr, tag: i32, i: i64, f: f64, p: *const u8, n: usize) -> NapiPtr;
    fn js_array(env: NapiPtr, n: usize) -> NapiPtr;
    fn js_set(env: NapiPtr, a: NapiPtr, i: usize, v: NapiPtr) -> bool;
    fn js_result(
        env: NapiPtr,
        cols: NapiPtr,
        rows: NapiPtr,
        affected: u64,
        id: NapiPtr,
        idx: NapiPtr,
    ) -> NapiPtr;
}

#[no_mangle]
pub unsafe extern "C" fn sql_output(job: &Job, env: NapiPtr, failed: &mut i32) -> NapiPtr {
    guarded(ptr::null_mut(), || output(job, env, failed))
}
unsafe fn output(job: &Job, env: NapiPtr, failed: &mut i32) -> NapiPtr {
    let text = |s: &str| js_value(env, 3, 0, 0., s.as_ptr(), s.len());
    let integer = |v: i64| js_value(env, 1, v, 0., ptr::null(), 0);
    let null = || js_value(env, 0, 0, 0., ptr::null(), 0);
    let result = match &job.result {
        Some(Ok(Some(r))) => r,
        Some(Ok(None)) => return js_value(env, 6, 0, 0., ptr::null(), 0),
        Some(Err(e)) => {
            *failed = 1;
            return text(&format!("{e:#}"));
        }
        None => {
            *failed = 1;
            return text("cancelled");
        }
    };
    let cols = js_array(env, result.cols.len());
    for (i, c) in result.cols.iter().enumerate() {
        if !js_set(env, cols, i, text(c.name.as_deref().unwrap_or(""))) {
            return ptr::null_mut();
        }
    }
    let rows = js_array(env, result.rows.len());
    for (i, r) in result.rows.iter().enumerate() {
        let cells = js_array(env, r.values.len());
        for (j, v) in r.values.iter().enumerate() {
            let val = match v {
                SqlValue::None | SqlValue::Null => null(),
                SqlValue::Text { value } => text(value),
                SqlValue::Integer { value } => integer(*value),
                SqlValue::Float { value } => js_value(env, 2, 0, *value, ptr::null(), 0),
                SqlValue::Blob { value } => js_value(env, 4, 0, 0., value.as_ptr(), value.len()),
            };
            if !js_set(env, cells, j, val) {
                return ptr::null_mut();
            }
        }
        if !js_set(env, rows, i, cells) {
            return ptr::null_mut();
        }
    }
    js_result(
        env,
        cols,
        rows,
        result.affected_row_count,
        result.last_insert_rowid.map(integer).unwrap_or_else(null),
        result
            .replication_index
            .map(|v| js_value(env, 5, v as i64, 0., ptr::null(), 0))
            .unwrap_or_else(null),
    )
}
