//! SQL statement splitting and risk classification for migration files.
//!
//! Classification is lexical and conservative: anything the classifier does not
//! recognise is `unknown`, which still has to go through the approval hash.
use serde::Serialize;
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Safe,
    Caution,
    Unknown,
    Destructive,
}
impl Risk {
    pub fn as_str(self) -> &'static str {
        match self {
            Risk::Safe => "safe",
            Risk::Caution => "caution",
            Risk::Unknown => "unknown",
            Risk::Destructive => "destructive",
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StatementRisk {
    pub statement: String,
    pub risk: Risk,
    pub reason: String,
}
/// Split a migration script into statements, keeping `CREATE TRIGGER ... END;`
/// bodies together and skipping quoting and `--` / `/* */` comments.
pub fn split_statements(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut statements = Vec::new();
    let mut current = String::new();
    let mut first_words: Vec<String> = Vec::new();
    let mut quote: Option<char> = None;
    let mut trigger_depth: usize = 0;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(q) = quote {
            current.push(ch);
            if ch == q {
                if chars.get(i + 1) == Some(&q) && q != ']' {
                    current.push(q);
                    i += 2;
                    continue;
                }
                quote = None;
            }
            i += 1;
            continue;
        }
        if ch == '-' && chars.get(i + 1) == Some(&'-') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            current.push(' ');
            continue;
        }
        if ch == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            current.push(' ');
            continue;
        }
        if matches!(ch, '\'' | '"' | '`' | '[') {
            quote = Some(if ch == '[' { ']' } else { ch });
            current.push(ch);
            i += 1;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            let lower = word.to_ascii_lowercase();
            if first_words.len() < 4 {
                first_words.push(lower.clone());
            }
            if is_trigger(&first_words) {
                if matches!(lower.as_str(), "begin" | "case") {
                    trigger_depth += 1;
                } else if lower == "end" && trigger_depth > 0 {
                    trigger_depth -= 1;
                }
            }
            current.push_str(&word);
            continue;
        }
        if ch == ';' && trigger_depth == 0 {
            let stmt = collapse(&current);
            if !stmt.is_empty() {
                statements.push(stmt);
            }
            current.clear();
            first_words.clear();
            i += 1;
            continue;
        }
        current.push(ch);
        i += 1;
    }
    let tail = collapse(&current);
    if !tail.is_empty() {
        statements.push(tail);
    }
    statements
}
fn is_trigger(words: &[String]) -> bool {
    matches!(words, [a, b, ..] if a == "create" && b == "trigger")
        || matches!(words, [a, b, c, ..] if a == "create" && (b == "temp" || b == "temporary") && c == "trigger")
}
fn collapse(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").trim_end_matches(';').trim().to_string()
}

/// Classify one SQL statement.
pub fn classify_statement(statement: &str) -> StatementRisk {
    let lower = statement.to_ascii_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|w| !w.is_empty())
        .collect();
    let head = &words[..words.len().min(4)];
    let has = |needle: &str| words.iter().any(|w| *w == needle);
    let (risk, reason) = match head {
        ["alter", "table", ..] if has("drop") && has("column") => (Risk::Destructive, "drops a column"),
        ["alter", "table", ..] if has("rename") => (Risk::Caution, "renames a schema object"),
        ["alter", "table", ..] if has("add") && has("column") => (Risk::Caution, "adds a column; existing rows are rewritten"),
        ["alter", "table", ..] => (Risk::Unknown, "unrecognised ALTER TABLE form; approval required"),
        ["create", "table", ..] | ["create", "temp" | "temporary" | "virtual", "table", ..] => (Risk::Safe, "creates a table"),
        ["create", "index", ..] | ["create", "unique", "index", ..] => (Risk::Safe, "creates an index"),
        ["create", "view", ..] | ["create", "temp" | "temporary", "view", ..] => (Risk::Safe, "creates a view"),
        ["create", "trigger", ..] | ["create", "temp" | "temporary", "trigger", ..] => (Risk::Safe, "creates a trigger"),
        ["drop", "table" | "view", ..] => (Risk::Destructive, "drops stored data"),
        ["drop", "index" | "trigger", ..] => (Risk::Caution, "drops a schema object"),
        ["delete", ..] => (Risk::Destructive, "deletes rows"),
        ["update", ..] => (Risk::Destructive, "updates rows and can overwrite existing values"),
        ["insert" | "replace", ..] => (Risk::Caution, "writes rows"),
        ["truncate", ..] => (Risk::Destructive, "empties a table"),
        ["begin" | "commit" | "end" | "rollback" | "savepoint" | "release", ..] => {
            (Risk::Unknown, "transaction control inside a migration; approval required")
        }
        _ => (Risk::Unknown, "unrecognised statement; approval required"),
    };
    StatementRisk { statement: shorten(statement, 160), risk, reason: reason.to_string() }
}

fn shorten(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        format!("{}…", text.chars().take(max - 1).collect::<String>())
    }
}

/// True for BEGIN/COMMIT/ROLLBACK and friends, which must not run inside the apply transaction.
pub fn is_transaction_control(statement: &str) -> bool {
    let word = statement.trim_start().split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    matches!(word.as_str(), "begin" | "commit" | "end" | "rollback" | "savepoint" | "release")
}

/// Classify every statement in a migration file and return the file's overall risk.
pub fn classify_migration(sql: &str) -> (Risk, Vec<StatementRisk>) {
    let risks: Vec<StatementRisk> = split_statements(sql).iter().map(|s| classify_statement(s)).collect();
    let overall = risks.iter().map(|r| r.risk).max().unwrap_or(Risk::Safe);
    (overall, risks)
}
