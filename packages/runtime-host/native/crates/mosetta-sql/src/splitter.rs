/// Trigger-aware SQLite script splitter with exact parity to `packages/sqlite-http/src/migrations.ts`.
///
/// Splits multi-statement SQLite DDL/DML scripts without breaking inside:
/// - single/double/backtick/bracket quoted strings or identifiers,
/// - `--` line comments or `/* ... */` block comments,
/// - `CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... [CASE ... END] ... END;` blocks.
pub struct SqlScriptSplitter<'a> {
    sql: &'a str,
    bytes: &'a [u8],
    index: usize,
    stmt_start: usize,
    has_token: bool,
    head_words: Vec<String>,
    is_trigger: bool,
    block_depth: usize,
    statements: Vec<String>,
}

impl<'a> SqlScriptSplitter<'a> {
    pub fn split(sql: &'a str) -> Vec<String> {
        Self::split_up_to(sql, usize::MAX)
    }

    /// Stop at the first excess statement, before allocating the rest of a script.
    pub(crate) fn split_up_to(sql: &'a str, max: usize) -> Vec<String> {
        let mut splitter = Self {
            sql,
            bytes: sql.as_bytes(),
            index: 0,
            stmt_start: 0,
            has_token: false,
            head_words: Vec::with_capacity(3),
            is_trigger: false,
            block_depth: 0,
            statements: Vec::new(),
        };
        splitter.run(max);
        splitter.statements
    }

    fn is_word_byte(b: u8) -> bool {
        b.is_ascii_alphanumeric() || b == b'_'
    }

    fn is_whitespace(b: u8) -> bool {
        matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0C)
    }

    fn run(&mut self, max: usize) {
        while self.index < self.bytes.len() {
            self.step();
            if self.statements.len() > max {
                return;
            }
        }
        self.flush(self.bytes.len());
    }

    fn step(&mut self) {
        let ch = self.bytes[self.index];
        let next = self.bytes.get(self.index + 1).copied();

        if Self::is_whitespace(ch) {
            self.index += 1;
            return;
        }
        if ch == b'-' && next == Some(b'-') {
            self.skip_line_comment();
            return;
        }
        if ch == b'/' && next == Some(b'*') {
            self.skip_block_comment();
            return;
        }
        if matches!(ch, b'\'' | b'"' | b'`') {
            self.has_token = true;
            self.skip_quoted(ch, true);
            return;
        }
        if ch == b'[' {
            self.has_token = true;
            self.skip_quoted(b']', false);
            return;
        }
        self.step_code_byte(ch);
    }

    fn step_code_byte(&mut self, ch: u8) {
        if ch == b';' {
            if self.block_depth == 0 {
                self.flush(self.index);
            }
            self.index += 1;
            return;
        }
        if Self::is_word_byte(ch) {
            self.consume_word();
            return;
        }
        self.has_token = true;
        self.index += 1;
    }

    fn skip_line_comment(&mut self) {
        self.index += 2;
        while self.index < self.bytes.len() && self.bytes[self.index] != b'\n' {
            self.index += 1;
        }
    }

    fn skip_block_comment(&mut self) {
        self.index += 2;
        while self.index + 1 < self.bytes.len()
            && !(self.bytes[self.index] == b'*' && self.bytes[self.index + 1] == b'/')
        {
            self.index += 1;
        }
        self.index = if self.index + 1 < self.bytes.len() {
            self.index + 2
        } else {
            self.bytes.len()
        };
    }

    fn skip_quoted(&mut self, close: u8, doubled_escape: bool) {
        self.index += 1;
        while self.index < self.bytes.len() {
            if self.bytes[self.index] == close {
                if doubled_escape && self.bytes.get(self.index + 1) == Some(&close) {
                    self.index += 2;
                    continue;
                }
                self.index += 1;
                return;
            }
            self.index += 1;
        }
    }

    fn consume_word(&mut self) {
        let start = self.index;
        while self.index < self.bytes.len() && Self::is_word_byte(self.bytes[self.index]) {
            self.index += 1;
        }
        let word = self.sql[start..self.index].to_ascii_uppercase();
        self.has_token = true;
        self.record_head_word(&word);
        if self.is_trigger {
            self.track_trigger_keyword(&word);
        }
    }

    fn record_head_word(&mut self, word: &str) {
        if self.head_words.len() >= 3 {
            return;
        }
        self.head_words.push(word.to_string());
        let first = self.head_words.first().map(String::as_str);
        let second = self.head_words.get(1).map(String::as_str);
        let third = self.head_words.get(2).map(String::as_str);
        if first == Some("CREATE")
            && (second == Some("TRIGGER")
                || (matches!(second, Some("TEMP" | "TEMPORARY")) && third == Some("TRIGGER")))
        {
            self.is_trigger = true;
        }
    }

    fn track_trigger_keyword(&mut self, word: &str) {
        if word == "BEGIN" && self.block_depth == 0 {
            self.block_depth = 1;
        } else if word == "CASE" && self.block_depth > 0 {
            self.block_depth += 1;
        } else if word == "END" && self.block_depth > 0 {
            self.block_depth -= 1;
        }
    }

    fn flush(&mut self, end_index: usize) {
        if self.has_token {
            let trimmed = self.sql[self.stmt_start..end_index].trim();
            if !trimmed.is_empty() {
                self.statements.push(trimmed.to_string());
            }
        }
        self.stmt_start = (end_index + 1).min(self.bytes.len());
        self.has_token = false;
        self.head_words.clear();
        self.is_trigger = false;
        self.block_depth = 0;
    }
}

/// Extract the leading SQL keyword after skipping whitespace and SQL comments.
pub fn leading_sql_keyword(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0C) {
            i += 1;
        } else if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else {
            break;
        }
    }
    let start = i;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        i += 1;
    }
    if i > start {
        Some(sql[start..i].to_ascii_uppercase())
    } else {
        None
    }
}

/// Returns `true` if a statement attempts to start/end/rollback a transaction or savepoint.
pub fn is_transaction_control_stmt(sql: &str) -> bool {
    matches!(
        leading_sql_keyword(sql).as_deref(),
        Some("BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE")
    )
}

/// Heuristic fast-path check whether a single-statement SQL query is likely read-only.
///
/// The authoritative check is `rusqlite::Statement::readonly()` on a `READ_ONLY` connection;
/// if this returns `true` for a `WITH ... INSERT`, the reader connection detects `!stmt.readonly()`
/// and routes it cleanly to the Group Commit writer.
pub fn looks_like_single_read(sql: &str) -> bool {
    let kw = match leading_sql_keyword(sql) {
        Some(k) => k,
        None => return false,
    };
    let is_read_kw = matches!(kw.as_str(), "SELECT" | "WITH" | "EXPLAIN" | "VALUES")
        || (kw == "PRAGMA" && !sql.contains('='));
    if !is_read_kw {
        return false;
    }
    // Check if there are multiple statements separated by `;` (fast check: only split if `;` is present inside)
    let trimmed = sql.trim_end_matches(|c: char| c.is_ascii_whitespace() || c == ';');
    if trimmed.contains(';') {
        return SqlScriptSplitter::split_up_to(sql,1).len() == 1;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_triggers_and_comments_cleanly() {
        let script = r#"
            -- header comment; not a split
            CREATE TABLE items(id INTEGER PRIMARY KEY, val TEXT);
            CREATE TRIGGER trg_items AFTER INSERT ON items
            BEGIN
                UPDATE items SET val = CASE WHEN new.val = 'a;b' THEN 'x' ELSE 'y' END WHERE id = new.id;
            END;
            INSERT INTO items VALUES (1, 'hello;world');
        "#;
        let parts = SqlScriptSplitter::split(script);
        assert_eq!(parts.len(), 3);
        assert!(parts[0].contains("CREATE TABLE items"));
        assert!(parts[1].contains("CREATE TRIGGER trg_items") && parts[1].ends_with("END"));
        assert!(parts[2].contains("INSERT INTO items"));
    }

    #[test]
    fn detects_transaction_control() {
        assert!(is_transaction_control_stmt("/* c */ BEGIN IMMEDIATE"));
        assert!(is_transaction_control_stmt("-- x\nCOMMIT"));
        assert!(is_transaction_control_stmt("SAVEPOINT sp1"));
        assert!(!is_transaction_control_stmt("CREATE TABLE t(id INT)"));
    }
}
