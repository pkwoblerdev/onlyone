use aho_corasick::{AhoCorasick, AhoCorasickBuilder};
use ignore::WalkBuilder;
use memchr::memmem;
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const SNIFF_BYTES: usize = 4096;
const MAX_REGEX_LINE_CHARS: usize = 1000;
const SLOW_TEST_FROM_CHARS: usize = 120;
const SLOW_TEST_MS: u128 = 120;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    "dist",
    "build",
    "out",
    "release",
    "target",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    ".cache",
    "coverage",
    ".turbo",
];

const SKIP_EXT: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "ico", "woff", "woff2", "ttf", "otf", "pdf", "zip",
    "7z", "rar", "gz", "xz", "tar", "exe", "dll", "so", "dylib", "mp3", "mp4", "webm", "pak",
    "asar", "map", "bin", "class", "pyc", "node", "icns",
];

fn default_in() -> String {
    ".".to_string()
}
fn default_true() -> bool {
    true
}
fn default_max_matches() -> usize {
    200
}
fn default_max_files() -> usize {
    20000
}
fn default_max_line_chars() -> usize {
    300
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootSpec {
    pub root: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    pub roots: Vec<RootSpec>,
    #[serde(default)]
    pub query: String,
    #[serde(rename = "in", default = "default_in")]
    pub within: String,
    #[serde(default)]
    pub glob_regex: Option<String>,
    #[serde(default)]
    pub regex: bool,
    #[serde(default = "default_true")]
    pub ignore_case: bool,
    #[serde(default = "default_max_matches")]
    pub max_matches: usize,
    #[serde(default = "default_max_files")]
    pub max_files: usize,
    #[serde(default = "default_max_line_chars")]
    pub max_line_chars: usize,
    #[serde(default)]
    pub budget_ms: Option<u64>,
    #[serde(default)]
    pub edge_capped: bool,
    #[serde(default)]
    pub stream_batches: bool,
    #[serde(default)]
    pub threads: Option<usize>,
}

#[derive(Serialize, Clone)]
pub struct MatchItem {
    pub file: String,
    pub line: usize,
    pub text: String,
}

#[derive(Serialize, Default, Clone)]
pub struct SkippedStats {
    pub large: usize,
    pub binary: usize,
    pub long_regex: usize,
    pub long_regex_unchecked: usize,
    pub slow_regex: usize,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum SearchOut<'a> {
    Batch {
        matches: &'a [MatchItem],
    },
    Done {
        files: usize,
        skipped: SkippedStats,
        truncated: bool,
        stopped: Option<&'static str>,
    },
    Fallback {
        reason: &'static str,
        error: String,
    },
    Error {
        error: String,
    },
}

enum Matcher {
    ByNameOnly,
    LiteralCs(Vec<u8>),
    LiteralCiAscii(AhoCorasick),
    LiteralCiUnicode(String),
    Regex(Regex),
}

fn is_skip_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    SKIP_DIRS.iter().any(|&d| d == lower)
}

fn is_skip_ext(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        SKIP_EXT.iter().any(|&e| e == lower)
    } else {
        false
    }
}

fn looks_binary(buf: &[u8]) -> bool {
    let end = buf.len().min(SNIFF_BYTES);
    memchr::memchr(0, &buf[..end]).is_some()
}

fn strip_unc(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

fn format_rel(root: &Path, file: &Path, label: &str) -> String {
    let rel_str = if let Ok(r) = file.strip_prefix(root) {
        r.to_string_lossy().replace('\\', "/")
    } else {
        let root_u = strip_unc(root);
        let file_u = strip_unc(file);
        file_u
            .strip_prefix(&root_u)
            .unwrap_or(&file_u)
            .to_string_lossy()
            .replace('\\', "/")
    };
    if label.is_empty() {
        rel_str
    } else {
        format!("{label}/{rel_str}")
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let trimmed = s.trim();
    if trimmed.len() <= max_chars {
        return trimmed.to_string();
    }
    match trimmed.char_indices().nth(max_chars) {
        Some((idx, _)) => trimmed[..idx].to_string(),
        None => trimmed.to_string(),
    }
}

fn slice_max_chars(s: &str, max_chars: usize) -> &str {
    if s.len() <= max_chars {
        return s;
    }
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

fn resolve_within(root: &Path, within: &str) -> Result<Option<(PathBuf, PathBuf)>, String> {
    let root_canon = match fs::canonicalize(root) {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };

    let trimmed = within.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(Some((root_canon.clone(), root_canon)));
    }

    let w_path = Path::new(trimmed);
    if w_path.is_absolute() {
        let w_canon = match fs::canonicalize(w_path) {
            Ok(c) => c,
            Err(_) => {
                if !w_path.starts_with(root) && !strip_unc(w_path).starts_with(strip_unc(root)) {
                    return Err("Путь поиска выходит за пределы рабочей папки.".to_string());
                }
                return Ok(None);
            }
        };
        if !w_canon.starts_with(&root_canon) {
            return Err("Путь поиска выходит за пределы рабочей папки.".to_string());
        }
        return Ok(Some((root_canon, w_canon)));
    }

    let mut depth: i32 = 0;
    for comp in w_path.components() {
        match comp {
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Err("Путь поиска выходит за пределы рабочей папки.".to_string());
                }
            }
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::RootDir | Component::Prefix(_) => {
                return Err("Путь поиска выходит за пределы рабочей папки.".to_string());
            }
        }
    }

    let joined = root_canon.join(w_path);
    match fs::canonicalize(&joined) {
        Ok(w_canon) => {
            if !w_canon.starts_with(&root_canon) {
                return Err("Путь поиска выходит за пределы рабочей папки.".to_string());
            }
            Ok(Some((root_canon, w_canon)))
        }
        Err(_) => Ok(None),
    }
}

struct Candidate {
    root_idx: usize,
    rel: String,
    full: PathBuf,
}

struct ThreadCandidateBuf {
    items: Vec<Candidate>,
    sink: Arc<Mutex<Vec<Candidate>>>,
}

impl Drop for ThreadCandidateBuf {
    fn drop(&mut self) {
        if !self.items.is_empty() {
            if let Ok(mut g) = self.sink.lock() {
                g.append(&mut self.items);
            }
        }
    }
}

#[derive(Default)]
struct FileOutcome {
    counted: bool,
    large: bool,
    binary: bool,
    long_regex: usize,
    long_regex_unchecked: usize,
    slow_regex: bool,
    stopped_budget: bool,
    stopped_costly: bool,
    stopped_aborted: bool,
    matches: Vec<MatchItem>,
}

fn process_file(
    cand: &Candidate,
    matcher: &Matcher,
    max_matches: usize,
    max_line_chars: usize,
    edge_capped: bool,
    started: Instant,
    deadline: Option<Duration>,
    cancel: &AtomicBool,
    stop_costly: &AtomicBool,
) -> FileOutcome {
    let mut out = FileOutcome::default();
    if cancel.load(Ordering::Relaxed) {
        out.stopped_aborted = true;
        return out;
    }
    if let Some(d) = deadline {
        if started.elapsed() >= d {
            out.stopped_budget = true;
            return out;
        }
    }
    if stop_costly.load(Ordering::Relaxed) {
        out.stopped_costly = true;
        return out;
    }

    let meta = match fs::metadata(&cand.full) {
        Ok(m) => m,
        Err(_) => return out,
    };
    out.counted = true;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        out.large = true;
        return out;
    }

    let buf = match fs::read(&cand.full) {
        Ok(b) => b,
        Err(_) => {
            out.counted = false;
            return out;
        }
    };
    if buf.len() as u64 > MAX_FILE_BYTES {
        out.large = true;
        return out;
    }
    if looks_binary(&buf) {
        out.binary = true;
        return out;
    }

    match matcher {
        Matcher::LiteralCs(needle_bytes) => {
            if memmem::find(&buf, needle_bytes).is_none() {
                return out;
            }
        }
        Matcher::LiteralCiAscii(ac) => {
            if !ac.is_match(&buf) {
                return out;
            }
        }
        _ => {}
    }

    let finder_cs = match matcher {
        Matcher::LiteralCs(b) => Some(memmem::Finder::new(b)),
        _ => None,
    };

    let mut line_no = 0usize;
    let mut start = 0usize;

    while start <= buf.len() {
        if (line_no & 31) == 0 {
            if cancel.load(Ordering::Relaxed) {
                out.stopped_aborted = true;
                break;
            }
            if let Some(d) = deadline {
                if started.elapsed() >= d {
                    out.stopped_budget = true;
                    break;
                }
            }
        }
        if out.matches.len() >= max_matches {
            break;
        }

        let end = match memchr::memchr(b'\n', &buf[start..]) {
            Some(pos) => start + pos,
            None => buf.len(),
        };
        let mut line_bytes = &buf[start..end];
        if line_bytes.ends_with(b"\r") {
            line_bytes = &line_bytes[..line_bytes.len() - 1];
        }
        line_no += 1;
        let next_start = end + 1;

        let line_cow = std::str::from_utf8(line_bytes)
            .map(std::borrow::Cow::Borrowed)
            .unwrap_or_else(|_| String::from_utf8_lossy(line_bytes));

        let hit = match matcher {
            Matcher::LiteralCs(_) => finder_cs.as_ref().unwrap().find(line_bytes).is_some(),
            Matcher::LiteralCiAscii(ac) => ac.is_match(line_bytes),
            Matcher::LiteralCiUnicode(lower_needle) => {
                line_cow.to_lowercase().contains(lower_needle)
            }
            Matcher::Regex(re) => {
                let char_count = if line_cow.len() <= MAX_REGEX_LINE_CHARS {
                    line_cow.len()
                } else {
                    line_cow.chars().count()
                };
                let subject: &str = if char_count > MAX_REGEX_LINE_CHARS {
                    if edge_capped {
                        out.long_regex_unchecked += 1;
                        if end == buf.len() {
                            break;
                        }
                        start = next_start;
                        continue;
                    }
                    out.long_regex += 1;
                    slice_max_chars(&line_cow, MAX_REGEX_LINE_CHARS)
                } else {
                    &line_cow
                };

                if subject.len() >= SLOW_TEST_FROM_CHARS {
                    let t0 = Instant::now();
                    let ok = re.is_match(subject);
                    if t0.elapsed().as_millis() >= SLOW_TEST_MS {
                        out.slow_regex = true;
                        out.stopped_costly = true;
                        stop_costly.store(true, Ordering::Relaxed);
                        break;
                    }
                    ok
                } else {
                    re.is_match(subject)
                }
            }
            Matcher::ByNameOnly => false,
        };

        if hit {
            out.matches.push(MatchItem {
                file: cand.rel.clone(),
                line: line_no,
                text: truncate_chars(&line_cow, max_line_chars),
            });
            if out.matches.len() >= max_matches {
                break;
            }
        }

        if end == buf.len() {
            break;
        }
        start = next_start;
    }

    out
}

fn class_has_no_letters_outside_shorthands(body: &str) -> bool {
    let mut chars = body.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            chars.next();
            continue;
        }
        if c.is_alphabetic() {
            return false;
        }
    }
    true
}

fn expand_class_body_unicode(body: &str, out: &mut String) {
    let mut chars = body.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                None => out.push('\\'),
                Some('w') => out.push_str("0-9A-Za-z_"),
                Some('W') => out.push_str(r"\x00-\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\u{10ffff}"),
                Some('d') => out.push_str("0-9"),
                Some('D') => out.push_str(r"\x00-\x2f\x3a-\u{10ffff}"),
                Some('s') => out.push_str(r" \t\n\r\f\x0b"),
                Some('S') => out.push_str(r"\x00-\x08\x0e-\x1f\x21-\u{10ffff}"),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
            }
        } else {
            out.push(c);
        }
    }
}

/// Rewrites JS regex character-class shorthands (`\w`, `\W`, `\d`, `\D`, `\s`, `\S`, `\b`, `\B`)
/// to ASCII semantics while keeping Unicode mode active for literal case-folding (e.g. Cyrillic).
fn rewrite_js_regex_shorthands(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 16);
    let mut chars = pattern.chars();

    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                None => out.push('\\'),
                Some('w') => out.push_str(r"(?-u:\w)"),
                Some('W') => out.push_str(r"(?-u:\W)"),
                Some('d') => out.push_str(r"(?-u:\d)"),
                Some('D') => out.push_str(r"(?-u:\D)"),
                Some('s') => out.push_str(r"(?-u:\s)"),
                Some('S') => out.push_str(r"(?-u:\S)"),
                Some('b') => out.push_str(r"(?-u:\b)"),
                Some('B') => out.push_str(r"(?-u:\B)"),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
            }
            continue;
        }

        if c == '[' {
            let mut body = String::new();
            let mut class_start = true;
            let mut closed = false;
            while let Some(cc) = chars.next() {
                if cc == '\\' {
                    class_start = false;
                    body.push('\\');
                    if let Some(esc) = chars.next() {
                        body.push(esc);
                    }
                    continue;
                }
                if class_start && cc == '^' {
                    body.push('^');
                    continue;
                }
                if class_start && cc == ']' {
                    body.push(']');
                    class_start = false;
                    continue;
                }
                class_start = false;
                if cc == ']' {
                    closed = true;
                    break;
                }
                body.push(cc);
            }

            if !closed {
                out.push('[');
                out.push_str(&body);
            } else if class_has_no_letters_outside_shorthands(&body) {
                out.push_str("(?-i:[");
                expand_class_body_unicode(&body, &mut out);
                out.push_str("])");
            } else {
                out.push('[');
                expand_class_body_unicode(&body, &mut out);
                out.push(']');
            }
            continue;
        }

        out.push(c);
    }

    out
}

pub fn run_search<F>(req: SearchRequest, cancel: Arc<AtomicBool>, mut emit: F)
where
    F: FnMut(&SearchOut<'_>),
{
    let needle = req.query.as_str();
    let by_name_only = needle.trim().is_empty();

    let glob_re = match &req.glob_regex {
        Some(pat) if !pat.is_empty() => match RegexBuilder::new(pat)
            .case_insensitive(true)
            .unicode(true)
            .build()
        {
            Ok(r) => Some(r),
            Err(e) => {
                emit(&SearchOut::Fallback {
                    reason: "glob_unsupported",
                    error: e.to_string(),
                });
                return;
            }
        },
        _ => None,
    };

    if by_name_only && glob_re.is_none() {
        emit(&SearchOut::Error {
            error: "Нужен query или glob: без обоих непонятно, что искать.".to_string(),
        });
        return;
    }

    let matcher = if by_name_only {
        Matcher::ByNameOnly
    } else if req.regex {
        let rewritten = rewrite_js_regex_shorthands(needle);
        match RegexBuilder::new(&rewritten)
            .case_insensitive(req.ignore_case)
            .unicode(true)
            .build()
        {
            Ok(re) => Matcher::Regex(re),
            Err(e) => {
                emit(&SearchOut::Fallback {
                    reason: "regex_unsupported",
                    error: e.to_string(),
                });
                return;
            }
        }
    } else if !req.ignore_case {
        Matcher::LiteralCs(needle.as_bytes().to_vec())
    } else if needle.is_ascii() {
        let ac = AhoCorasickBuilder::new()
            .ascii_case_insensitive(true)
            .build([needle])
            .expect("aho-corasick build");
        Matcher::LiteralCiAscii(ac)
    } else {
        Matcher::LiteralCiUnicode(needle.to_lowercase())
    };

    if cancel.load(Ordering::Relaxed) {
        emit(&SearchOut::Done {
            files: 0,
            skipped: SkippedStats::default(),
            truncated: true,
            stopped: Some("aborted"),
        });
        return;
    }

    if matches!(req.budget_ms, Some(0)) {
        emit(&SearchOut::Done {
            files: 0,
            skipped: SkippedStats::default(),
            truncated: true,
            stopped: Some("budget"),
        });
        return;
    }

    if req.max_matches == 0 || req.max_files == 0 {
        emit(&SearchOut::Done {
            files: 0,
            skipped: SkippedStats::default(),
            truncated: true,
            stopped: None,
        });
        return;
    }

    let started = Instant::now();
    let deadline = req.budget_ms.map(Duration::from_millis);
    let threads = req.threads.unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map(|n| n.get().clamp(2, 8))
            .unwrap_or(4)
    });

    let mut candidates: Vec<Candidate> = Vec::with_capacity(512);
    let mut stopped_reason: Option<&'static str> = None;

    for (root_idx, root_spec) in req.roots.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            stopped_reason = Some("aborted");
            break;
        }
        if let Some(d) = deadline {
            if started.elapsed() >= d {
                stopped_reason = Some("budget");
                break;
            }
        }

        let (root_canon, within_canon) =
            match resolve_within(Path::new(&root_spec.root), &req.within) {
                Ok(Some(pair)) => pair,
                Ok(None) => continue,
                Err(err_msg) => {
                    emit(&SearchOut::Error { error: err_msg });
                    return;
                }
            };

        let label = root_spec.label.clone();
        let local_candidates = Arc::new(Mutex::new(Vec::<Candidate>::new()));
        let glob_re_ref = glob_re.as_ref();

        let mut builder = WalkBuilder::new(&within_canon);
        builder
            .hidden(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .ignore(false)
            .parents(false)
            .follow_links(false)
            .threads(threads)
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                    if let Some(name) = entry.file_name().to_str() {
                        return !is_skip_dir(name);
                    }
                }
                true
            });

        let cancel_walk = Arc::clone(&cancel);
        let budget_walk = Arc::new(AtomicBool::new(false));
        let budget_walk_flag = Arc::clone(&budget_walk);

        builder.build_parallel().run(|| {
            let root_canon = root_canon.clone();
            let label = label.clone();
            let cancel_walk = Arc::clone(&cancel_walk);
            let budget_walk_flag = Arc::clone(&budget_walk_flag);
            let mut buf = ThreadCandidateBuf {
                items: Vec::with_capacity(64),
                sink: Arc::clone(&local_candidates),
            };

            Box::new(move |entry_res| {
                if cancel_walk.load(Ordering::Relaxed) {
                    return ignore::WalkState::Quit;
                }
                if let Some(d) = deadline {
                    if started.elapsed() >= d {
                        budget_walk_flag.store(true, Ordering::Relaxed);
                        return ignore::WalkState::Quit;
                    }
                }

                let entry = match entry_res {
                    Ok(e) => e,
                    Err(_) => return ignore::WalkState::Continue,
                };
                if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                    return ignore::WalkState::Continue;
                }
                let path = entry.path();
                if is_skip_ext(path) {
                    return ignore::WalkState::Continue;
                }

                let rel = format_rel(&root_canon, path, &label);
                if let Some(gre) = glob_re_ref {
                    let rel_for_glob = if label.is_empty() {
                        rel.as_str()
                    } else {
                        rel.strip_prefix(&format!("{label}/")).unwrap_or(&rel)
                    };
                    if !gre.is_match(rel_for_glob) {
                        return ignore::WalkState::Continue;
                    }
                }

                buf.items.push(Candidate {
                    root_idx,
                    rel,
                    full: path.to_path_buf(),
                });
                if buf.items.len() >= 64 {
                    if let Ok(mut g) = buf.sink.lock() {
                        g.append(&mut buf.items);
                    }
                }
                ignore::WalkState::Continue
            })
        });

        let mut taken = local_candidates.lock().unwrap();
        candidates.append(&mut *taken);

        if cancel.load(Ordering::Relaxed) {
            stopped_reason = Some("aborted");
            break;
        }
        if budget_walk.load(Ordering::Relaxed) {
            stopped_reason = Some("budget");
            break;
        }
    }

    candidates.sort_unstable_by(|a, b| a.root_idx.cmp(&b.root_idx).then_with(|| a.rel.cmp(&b.rel)));

    let mut files_count = 0usize;
    let mut skipped = SkippedStats::default();
    let mut file_limit_hit = false;
    let mut match_limit_hit = false;
    let mut total_matches = 0usize;
    let mut pending_batch: Vec<MatchItem> = Vec::with_capacity(128);

    if matches!(matcher, Matcher::ByNameOnly) {
        for cand in candidates {
            if stopped_reason.is_some() {
                break;
            }
            if cancel.load(Ordering::Relaxed) {
                stopped_reason = Some("aborted");
                break;
            }
            if let Some(d) = deadline {
                if started.elapsed() >= d {
                    stopped_reason = Some("budget");
                    break;
                }
            }
            if files_count >= req.max_files {
                file_limit_hit = true;
                break;
            }
            files_count += 1;
            pending_batch.push(MatchItem {
                file: cand.rel,
                line: 0,
                text: String::new(),
            });
            total_matches += 1;
            if req.stream_batches && pending_batch.len() >= 100 {
                emit(&SearchOut::Batch {
                    matches: &pending_batch,
                });
                pending_batch.clear();
            }
            if total_matches >= req.max_matches {
                match_limit_hit = true;
                break;
            }
        }
    } else if stopped_reason.is_none() {
        let stop_costly = AtomicBool::new(false);
        let mut idx = 0usize;
        while idx < candidates.len() && stopped_reason.is_none() && !file_limit_hit && !match_limit_hit {
            if cancel.load(Ordering::Relaxed) {
                stopped_reason = Some("aborted");
                break;
            }
            if let Some(d) = deadline {
                if started.elapsed() >= d {
                    stopped_reason = Some("budget");
                    break;
                }
            }

            let rem_matches = req.max_matches.saturating_sub(total_matches);
            let rem_files = req.max_files.saturating_sub(files_count);
            if rem_matches == 0 {
                match_limit_hit = true;
                break;
            }
            if rem_files == 0 {
                file_limit_hit = true;
                break;
            }
            let chunk_len = rem_matches.min(rem_files).min(64);
            let end_idx = (idx + chunk_len).min(candidates.len());
            let chunk = &candidates[idx..end_idx];
            idx = end_idx;

            let outcomes: Vec<FileOutcome> = chunk
                .par_iter()
                .map(|c| {
                    process_file(
                        c,
                        &matcher,
                        rem_matches,
                        req.max_line_chars,
                        req.edge_capped,
                        started,
                        deadline,
                        &cancel,
                        &stop_costly,
                    )
                })
                .collect();

            for mut o in outcomes {
                if files_count >= req.max_files {
                    file_limit_hit = true;
                    break;
                }
                if o.stopped_aborted {
                    stopped_reason = Some("aborted");
                    break;
                }
                if o.stopped_costly {
                    stopped_reason = Some("costly");
                } else if o.stopped_budget && stopped_reason.is_none() {
                    stopped_reason = Some("budget");
                }
                if o.counted {
                    files_count += 1;
                }
                if o.large {
                    skipped.large += 1;
                }
                if o.binary {
                    skipped.binary += 1;
                }
                skipped.long_regex += o.long_regex;
                skipped.long_regex_unchecked += o.long_regex_unchecked;
                if o.slow_regex {
                    skipped.slow_regex += 1;
                }

                let room = req.max_matches.saturating_sub(total_matches);
                if room > 0 && !o.matches.is_empty() {
                    let take = o.matches.len().min(room);
                    total_matches += take;
                    pending_batch.extend(o.matches.drain(..take));
                    if req.stream_batches && pending_batch.len() >= 100 {
                        emit(&SearchOut::Batch {
                            matches: &pending_batch,
                        });
                        pending_batch.clear();
                    }
                }

                if total_matches >= req.max_matches {
                    match_limit_hit = true;
                    break;
                }
                if stopped_reason.is_some() {
                    break;
                }
            }
        }
    }

    if !pending_batch.is_empty() {
        emit(&SearchOut::Batch {
            matches: &pending_batch,
        });
    }

    let truncated = total_matches >= req.max_matches
        || match_limit_hit
        || file_limit_hit
        || stopped_reason.is_some();

    emit(&SearchOut::Done {
        files: files_count,
        skipped,
        truncated,
        stopped: stopped_reason,
    });
}

#[cfg(test)]
mod tests {
    use super::rewrite_js_regex_shorthands;
    use regex::RegexBuilder;

    fn compile_js_like(pat: &str, ignore_case: bool) -> regex::Regex {
        let rewritten = rewrite_js_regex_shorthands(pat);
        RegexBuilder::new(&rewritten)
            .case_insensitive(ignore_case)
            .unicode(true)
            .build()
            .expect("regex should compile")
    }

    #[test]
    fn ascii_word_and_boundary_parity_with_cyrillic_case_folding() {
        let word = compile_js_like(r"^\w+$", true);
        assert!(word.is_match("hello_123"));
        assert!(!word.is_match("кот"));

        let cyr = compile_js_like(r"(?i)привет", false);
        assert!(cyr.is_match("Привет"));
        assert!(cyr.is_match("ПРИВЕТ"));

        let bound = compile_js_like(r"\bword\b", true);
        assert!(bound.is_match("word"));
        assert!(bound.is_match("котword"));
        assert!(bound.is_match("wordкот"));
        assert!(!bound.is_match("sword"));
        assert!(!bound.is_match("words"));
    }

    #[test]
    fn escaping_and_character_classes() {
        assert_eq!(rewrite_js_regex_shorthands(r"\\w"), r"\\w");
        assert_eq!(rewrite_js_regex_shorthands(r"\\\w"), r"\\(?-u:\w)");
        assert_eq!(rewrite_js_regex_shorthands(r"\[\w\]"), r"\[(?-u:\w)\]");

        let lit_bs_w = compile_js_like(r"^\\w$", false);
        assert!(lit_bs_w.is_match(r"\w"));
        assert!(!lit_bs_w.is_match("a"));

        let class_w = compile_js_like(r"^[\w.-]+$", false);
        assert!(class_w.is_match("a_b-1.js"));
        assert!(!class_w.is_match("кот"));

        let class_d = compile_js_like(r"^[\d]+$", false);
        assert!(class_d.is_match("123"));
        assert!(!class_d.is_match("١٢٣")); // Arabic-Indic digits must not match \d

        let class_neg_big_w = compile_js_like(r"^[^\W]+$", true);
        assert!(class_neg_big_w.is_match("abc_123"));
        assert!(class_neg_big_w.is_match("sword"));
        assert!(!class_neg_big_w.is_match("кот"));

        let class_mixed_unicode = compile_js_like(r"^[а-я\w]+$", true);
        assert!(class_mixed_unicode.is_match("Привет_123"));

        let class_leading_bracket = compile_js_like(r"^[]\w]+$", false);
        assert!(class_leading_bracket.is_match("]a_1"));
        assert!(!class_leading_bracket.is_match("кот"));
    }
}
