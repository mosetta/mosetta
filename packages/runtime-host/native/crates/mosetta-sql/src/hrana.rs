use crate::error::SqlError;
use crate::splitter::SqlScriptSplitter;
use crate::types::{PreparedSql, QueryPriority, QueryResult, SqlValue};
use crate::SqlEngine;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// Hrana HTTP v2 value wire representation (matches `packages/sqlite-http/src/hranaProtocol.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HranaValue {
    Null,
    Integer { value: String },
    Float { value: f64 },
    Text { value: String },
    Blob { base64: String },
}

impl HranaValue {
    pub fn to_sql_value(&self) -> Result<SqlValue, SqlError> {
        match self {
            Self::Null => Ok(SqlValue::Null),
            Self::Integer { value } => {
                let parsed = value.trim().parse::<i64>().map_err(|e| {
                    SqlError::InvalidParameter(format!("malformed Hrana integer '{value}': {e}"))
                })?;
                Ok(SqlValue::Integer(parsed))
            }
            Self::Float { value } => {
                if !value.is_finite() {
                    return Err(SqlError::InvalidParameter(
                        "non-finite Hrana float".to_string(),
                    ));
                }
                Ok(SqlValue::Real(*value))
            }
            Self::Text { value } => Ok(SqlValue::Text(value.clone())),
            Self::Blob { base64 } => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(base64)
                    .map_err(|e| {
                        SqlError::InvalidParameter(format!("malformed Hrana base64 blob: {e}"))
                    })?;
                Ok(SqlValue::Blob(bytes))
            }
        }
    }

    pub fn from_sql_value(v: &SqlValue) -> Self {
        match v {
            SqlValue::Null => Self::Null,
            SqlValue::Integer(i) => Self::Integer {
                value: i.to_string(),
            },
            SqlValue::Real(f) => Self::Float { value: *f },
            SqlValue::Text(s) => Self::Text { value: s.clone() },
            SqlValue::Blob(b) => Self::Blob {
                base64: base64::engine::general_purpose::STANDARD.encode(b),
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaStmt {
    pub sql: String,
    #[serde(default)]
    pub args: Vec<HranaValue>,
    #[serde(default = "default_want_rows")]
    pub want_rows: bool,
}

fn default_want_rows() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HranaBatchCond {
    Ok { step: usize },
    Error { step: usize },
    Not { cond: Box<HranaBatchCond> },
    And { conds: Vec<HranaBatchCond> },
    Or { conds: Vec<HranaBatchCond> },
}

impl HranaBatchCond {
    pub fn evaluate(&self, step_ok: &[Option<bool>]) -> bool {
        match self {
            Self::Ok { step } => step_ok.get(*step).copied().flatten() == Some(true),
            Self::Error { step } => step_ok.get(*step).copied().flatten() == Some(false),
            Self::Not { cond } => !cond.evaluate(step_ok),
            Self::And { conds } => conds.iter().all(|c| c.evaluate(step_ok)),
            Self::Or { conds } => conds.iter().any(|c| c.evaluate(step_ok)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaBatchStep {
    #[serde(default)]
    pub condition: Option<HranaBatchCond>,
    pub stmt: HranaStmt,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaBatch {
    pub steps: Vec<HranaBatchStep>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HranaStreamRequest {
    Execute { stmt: HranaStmt },
    Batch { batch: HranaBatch },
    Sequence { sql: String },
    Close,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaPipelineRequest {
    #[serde(default)]
    pub baton: Option<String>,
    pub requests: Vec<HranaStreamRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HranaErrorPayload {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

impl From<&SqlError> for HranaErrorPayload {
    fn from(err: &SqlError) -> Self {
        Self {
            message: err.to_string(),
            code: err.sqlite_code().map(str::to_string),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HranaCol {
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decltype: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaStmtResult {
    pub cols: Vec<HranaCol>,
    pub rows: Vec<Vec<HranaValue>>,
    pub affected_row_count: u64,
    pub last_insert_rowid: Option<String>,
    pub rows_read: u64,
    pub rows_written: u64,
}

impl HranaStmtResult {
    pub fn from_query_result(qr: &QueryResult, want_rows: bool) -> Self {
        let cols = qr
            .columns
            .iter()
            .map(|c| HranaCol {
                name: Some(c.name.clone()),
                decltype: c.decltype.clone(),
            })
            .collect();
        let rows = if want_rows {
            qr.rows
                .iter()
                .map(|row| row.iter().map(HranaValue::from_sql_value).collect())
                .collect()
        } else {
            Vec::new()
        };
        Self {
            cols,
            rows,
            affected_row_count: qr.changes,
            last_insert_rowid: if qr.changes > 0 || qr.last_row_id != 0 {
                Some(qr.last_row_id.to_string())
            } else {
                None
            },
            rows_read: qr.rows_read,
            rows_written: qr.rows_written,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaBatchResult {
    pub step_results: Vec<Option<HranaStmtResult>>,
    pub step_errors: Vec<Option<HranaErrorPayload>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HranaStreamResponse {
    Execute { result: HranaStmtResult },
    Batch { result: HranaBatchResult },
    Sequence,
    Close,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum HranaStreamResult {
    Ok { response: HranaStreamResponse },
    Error { error: HranaErrorPayload },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HranaPipelineResponse {
    pub baton: Option<String>,
    pub base_url: Option<String>,
    pub results: Vec<HranaStreamResult>,
}

/// Execute a Hrana HTTP v2 pipeline request (`/__mosetta_sql__/v2/pipeline`) against `SqlEngine`.
pub async fn execute_hrana_pipeline(
    engine: &SqlEngine,
    namespace: &str,
    request: HranaPipelineRequest,
    priority: QueryPriority,
) -> HranaPipelineResponse {
    let mut results = Vec::with_capacity(request.requests.len());

    for stream_req in request.requests {
        let res = match stream_req {
            HranaStreamRequest::Close => HranaStreamResult::Ok {
                response: HranaStreamResponse::Close,
            },
            HranaStreamRequest::Execute { stmt } => {
                match convert_stmt(&stmt) {
                    Ok(prepared) => {
                        match engine.query_prepared(namespace, prepared, priority).await {
                            Ok(qr) => HranaStreamResult::Ok {
                                response: HranaStreamResponse::Execute {
                                    result: HranaStmtResult::from_query_result(&qr, stmt.want_rows),
                                },
                            },
                            Err(err) => HranaStreamResult::Error {
                                error: HranaErrorPayload::from(&err),
                            },
                        }
                    }
                    Err(err) => HranaStreamResult::Error {
                        error: HranaErrorPayload::from(&err),
                    },
                }
            }
            HranaStreamRequest::Sequence { sql } => {
                let stmts: Vec<PreparedSql> = SqlScriptSplitter::split(&sql)
                    .into_iter()
                    .map(|s| PreparedSql::new(s, Vec::new()))
                    .collect();
                if stmts.is_empty() {
                    HranaStreamResult::Ok {
                        response: HranaStreamResponse::Sequence,
                    }
                } else {
                    match engine.batch_prepared(namespace, stmts).await {
                        Ok(_) => HranaStreamResult::Ok {
                            response: HranaStreamResponse::Sequence,
                        },
                        Err(err) => HranaStreamResult::Error {
                            error: HranaErrorPayload::from(&err),
                        },
                    }
                }
            }
            HranaStreamRequest::Batch { batch } => {
                execute_hrana_batch(engine, namespace, batch).await
            }
        };
        results.push(res);
    }

    HranaPipelineResponse {
        baton: None,
        base_url: None,
        results,
    }
}

fn convert_stmt(stmt: &HranaStmt) -> Result<PreparedSql, SqlError> {
    let mut params = Vec::with_capacity(stmt.args.len());
    for arg in &stmt.args {
        params.push(arg.to_sql_value()?);
    }
    Ok(PreparedSql::new(stmt.sql.clone(), params))
}

async fn execute_hrana_batch(
    engine: &SqlEngine,
    namespace: &str,
    batch: HranaBatch,
) -> HranaStreamResult {
    // Fast path: unconditional atomic batch (standard Mosetta `db.batch()` over Hrana)
    let all_unconditional = batch.steps.iter().all(|s| s.condition.is_none());
    if all_unconditional {
        let mut prepared = Vec::with_capacity(batch.steps.len());
        let mut want_rows = Vec::with_capacity(batch.steps.len());
        for step in &batch.steps {
            match convert_stmt(&step.stmt) {
                Ok(p) => {
                    prepared.push(p);
                    want_rows.push(step.stmt.want_rows);
                }
                Err(err) => {
                    return HranaStreamResult::Error {
                        error: HranaErrorPayload::from(&err),
                    };
                }
            }
        }
        return match engine.batch_prepared(namespace, prepared).await {
            Ok(qrs) => {
                let step_results = qrs
                    .iter()
                    .zip(want_rows)
                    .map(|(qr, wr)| Some(HranaStmtResult::from_query_result(qr, wr)))
                    .collect();
                let step_errors = vec![None; qrs.len()];
                HranaStreamResult::Ok {
                    response: HranaStreamResponse::Batch {
                        result: HranaBatchResult {
                            step_results,
                            step_errors,
                        },
                    },
                }
            }
            Err(SqlError::Statement {
                index,
                code,
                message,
            }) => {
                let mut step_results = vec![None; batch.steps.len()];
                let mut step_errors = vec![None; batch.steps.len()];
                if index < step_errors.len() {
                    step_errors[index] = Some(HranaErrorPayload { message, code });
                } else {
                    step_results.clear();
                    return HranaStreamResult::Error {
                        error: HranaErrorPayload { message, code },
                    };
                }
                HranaStreamResult::Ok {
                    response: HranaStreamResponse::Batch {
                        result: HranaBatchResult {
                            step_results,
                            step_errors,
                        },
                    },
                }
            }
            Err(err) => HranaStreamResult::Error {
                error: HranaErrorPayload::from(&err),
            },
        };
    }

    // Conditional batch steps (Hrana condition graph) evaluated sequentially on the writer
    match engine.execute_hrana_conditional_batch(namespace, batch).await {
        Ok(result) => HranaStreamResult::Ok {
            response: HranaStreamResponse::Batch { result },
        },
        Err(err) => HranaStreamResult::Error {
            error: HranaErrorPayload::from(&err),
        },
    }
}
