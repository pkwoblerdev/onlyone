use rayon::prelude::*;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

const MAX_FILES: usize = 4000;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 24 * 1024 * 1024;
const MAX_LINE: usize = 600;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lang {
    Js,
    Py,
    Go,
    Rs,
}

fn ext_lang(ext: &str) -> Option<Lang> {
    match ext.to_ascii_lowercase().as_str() {
        "js" | "cjs" | "mjs" | "jsx" | "ts" | "tsx" => Some(Lang::Js),
        "py" => Some(Lang::Py),
        "go" => Some(Lang::Go),
        "rs" => Some(Lang::Rs),
        _ => None,
    }
}

fn is_skip_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    matches!(
        name.to_ascii_lowercase().as_str(),
        "node_modules"
            | ".git"
            | ".hg"
            | ".svn"
            | "dist"
            | "build"
            | "out"
            | "release"
            | "target"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".next"
            | ".nuxt"
            | ".cache"
            | "coverage"
            | ".turbo"
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepomapRequest {
    pub root: String,
}

#[derive(Clone, Serialize)]
pub struct Symbol {
    pub name: String,
    pub lower: String,
    pub kind: String,
    pub file: String,
    pub line: usize,
    pub exported: bool,
}

#[derive(Serialize)]
pub struct IndexOutput {
    pub root: String,
    pub files: Vec<String>,
    pub symbols: Vec<Symbol>,
    pub truncated: bool,
    pub ms: u128,
}

struct CompiledRules {
    js: Vec<(&'static str, Regex)>,
    py: Vec<(&'static str, Regex)>,
    go: Vec<(&'static str, Regex)>,
    rs: Vec<(&'static str, Regex)>,
    export_line: Regex,
    mod_exports: Regex,
    exports_dot: Regex,
    export_braces: Regex,
    ident: Regex,
    as_split: Regex,
}

fn rules() -> &'static CompiledRules {
    static RULES: OnceLock<CompiledRules> = OnceLock::new();
    RULES.get_or_init(|| {
        let name = "([A-Za-z_$][A-Za-z0-9_$]*)";
        let py_name = "([A-Za-z_][A-Za-z0-9_]*)";
        CompiledRules {
            js: vec![
                (
                    "function",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:export(?-u:\s)+)?(?:default(?-u:\s)+)?(?:async(?-u:\s)+)?function(?-u:\s)*\*?(?-u:\s)*{name}(?-u:\s)*\("
                    ))
                    .unwrap(),
                ),
                (
                    "class",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:export(?-u:\s)+)?(?:default(?-u:\s)+)?(?:abstract(?-u:\s)+)?class(?-u:\s)+{name}"
                    ))
                    .unwrap(),
                ),
                (
                    "function",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:export(?-u:\s)+)?(?:const|let|var)(?-u:\s)+{name}(?-u:\s)*=(?-u:\s)*(?:async(?-u:\s)*)?(?:\([^)]*\)|{name})(?-u:\s)*=>"
                    ))
                    .unwrap(),
                ),
                (
                    "const",
                    Regex::new(
                        r"^(?-u:\s)*(?:export(?-u:\s)+)?(?:const|let|var)(?-u:\s)+([A-Z][A-Z0-9_]{2,})(?-u:\s)*=",
                    )
                    .unwrap(),
                ),
                (
                    "type",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:export(?-u:\s)+)?(?:interface|type|enum)(?-u:\s)+{name}"
                    ))
                    .unwrap(),
                ),
                (
                    "ipc",
                    Regex::new(r#"\bipcMain\.(?:handle|on|once)\((?-u:\s)*['"`]([^'"`]+)['"`]"#)
                        .unwrap(),
                ),
            ],
            py: vec![
                (
                    "function",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:async(?-u:\s)+)?def(?-u:\s)+{py_name}(?-u:\s)*\("
                    ))
                    .unwrap(),
                ),
                (
                    "class",
                    Regex::new(&format!(r"^(?-u:\s)*class(?-u:\s)+{py_name}")).unwrap(),
                ),
            ],
            go: vec![
                (
                    "function",
                    Regex::new(&format!(
                        r"^func(?-u:\s)+(?:\([^)]*\)(?-u:\s)*)?{py_name}(?-u:\s)*\("
                    ))
                    .unwrap(),
                ),
                (
                    "class",
                    Regex::new(&format!(
                        r"^type(?-u:\s)+{py_name}(?-u:\s)+(?:struct|interface)\b"
                    ))
                    .unwrap(),
                ),
            ],
            rs: vec![
                (
                    "function",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:pub(?:\([^)]*\))?(?-u:\s)+)?(?:async(?-u:\s)+)?fn(?-u:\s)+{py_name}"
                    ))
                    .unwrap(),
                ),
                (
                    "class",
                    Regex::new(&format!(
                        r"^(?-u:\s)*(?:pub(?:\([^)]*\))?(?-u:\s)+)?(?:struct|enum|trait)(?-u:\s)+{py_name}"
                    ))
                    .unwrap(),
                ),
            ],
            export_line: Regex::new(r"^(?-u:\s)*export\b").unwrap(),
            mod_exports: Regex::new(r"module\.exports(?-u:\s)*=(?-u:\s)*\{([^}]{0,1500})\}")
                .unwrap(),
            exports_dot: Regex::new(r"\bexports\.([A-Za-z_$][A-Za-z0-9_$]*)(?-u:\s)*=").unwrap(),
            export_braces: Regex::new(r"\bexport(?-u:\s)*\{([^}]{0,1500})\}").unwrap(),
            ident: Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap(),
            as_split: Regex::new(r"(?-u:\s)+as(?-u:\s)+").unwrap(),
        }
    })
}

fn exported_names(text: &str) -> HashSet<String> {
    let r = rules();
    let mut names = HashSet::new();
    for cap in r.mod_exports.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            for part in m.as_str().split(',') {
                let n = part
                    .split(':')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .trim_start_matches("...");
                if r.ident.is_match(n) {
                    names.insert(n.to_string());
                }
            }
        }
    }
    for cap in r.exports_dot.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            names.insert(m.as_str().to_string());
        }
    }
    for cap in r.export_braces.captures_iter(text) {
        if let Some(m) = cap.get(1) {
            for part in m.as_str().split(',') {
                let trimmed = part.trim();
                let n = r.as_split.split(trimmed).next().unwrap_or("");
                if r.ident.is_match(n) {
                    names.insert(n.to_string());
                }
            }
        }
    }
    names
}

fn symbols_of(text: &str, lang: Lang, rel: &str) -> Vec<Symbol> {
    let r = rules();
    let exported = if lang == Lang::Js {
        exported_names(text)
    } else {
        HashSet::new()
    };
    let lang_rules = match lang {
        Lang::Js => &r.js,
        Lang::Py => &r.py,
        Lang::Go => &r.go,
        Lang::Rs => &r.rs,
    };
    let mut out = Vec::new();
    for (idx, line) in text.split('\n').enumerate() {
        if line.is_empty() || (line.len() > MAX_LINE && line.chars().count() > MAX_LINE) {
            continue;
        }
        for (kind, re) in lang_rules {
            if let Some(cap) = re.captures(line) {
                if let Some(m) = cap.get(1) {
                    let name = m.as_str();
                    let is_exp = exported.contains(name) || r.export_line.is_match(line);
                    out.push(Symbol {
                        name: name.to_string(),
                        lower: name.to_ascii_lowercase(),
                        kind: (*kind).to_string(),
                        file: rel.to_string(),
                        line: idx + 1,
                        exported: is_exp,
                    });
                    break;
                }
            }
        }
    }
    out
}

fn cmp_rel_segments(a: &str, b: &str) -> std::cmp::Ordering {
    let mut it_a = a.split('/');
    let mut it_b = b.split('/');
    loop {
        match (it_a.next(), it_b.next()) {
            (Some(sa), Some(sb)) => {
                if sa != sb {
                    return sa.cmp(sb);
                }
            }
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

struct Candidate {
    rel: String,
    full: PathBuf,
    lang: Lang,
}

enum Processed {
    Skip,
    Ok {
        rel: String,
        size: usize,
        symbols: Vec<Symbol>,
    },
}

pub fn run_repomap(root_str: &str, cancel: Arc<AtomicBool>) -> IndexOutput {
    let root = Path::new(root_str);
    let started = Instant::now();
    let candidates: Mutex<Vec<Candidate>> = Mutex::new(Vec::with_capacity(1024));

    fn walk_dir<'scope>(
        s: &rayon::Scope<'scope>,
        dir: PathBuf,
        rel_prefix: String,
        candidates: &'scope Mutex<Vec<Candidate>>,
        cancel: &'scope AtomicBool,
    ) {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => return,
        };
        let mut local_files = Vec::new();
        for entry_res in entries {
            if cancel.load(Ordering::Relaxed) {
                return;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };
            let ft = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => continue,
            };
            let name_os = entry.file_name();
            let name = name_os.to_string_lossy();
            let rel = if rel_prefix.is_empty() {
                name.to_string()
            } else {
                format!("{}/{}", rel_prefix, name)
            };
            let full = entry.path();
            if ft.is_dir() {
                if !is_skip_dir(&name) {
                    s.spawn(move |s2| walk_dir(s2, full, rel, candidates, cancel));
                }
            } else if ft.is_file() {
                if let Some(ext) = full.extension().and_then(|e| e.to_str()) {
                    if let Some(lang) = ext_lang(ext) {
                        local_files.push(Candidate { rel, full, lang });
                    }
                }
            }
        }
        if !local_files.is_empty() {
            candidates.lock().unwrap().extend(local_files);
        }
    }

    rayon::scope(|s| {
        walk_dir(s, root.to_path_buf(), String::new(), &candidates, &cancel);
    });

    if cancel.load(Ordering::Relaxed) {
        return IndexOutput {
            root: root_str.to_string(),
            files: Vec::new(),
            symbols: Vec::new(),
            truncated: false,
            ms: started.elapsed().as_millis(),
        };
    }

    let mut list = candidates.into_inner().unwrap();
    list.sort_unstable_by(|a, b| cmp_rel_segments(&a.rel, &b.rel));

    let mut files_out = Vec::new();
    let mut symbols_out = Vec::new();
    let mut total_bytes: usize = 0;
    let mut truncated = false;

    const BATCH: usize = 256;
    for chunk in list.chunks(BATCH) {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let processed: Vec<Processed> = chunk
            .par_iter()
            .map(|c| {
                if cancel.load(Ordering::Relaxed) {
                    return Processed::Skip;
                }
                let meta = match fs::metadata(&c.full) {
                    Ok(m) => m,
                    Err(_) => return Processed::Skip,
                };
                let size = meta.len();
                if size > MAX_FILE_BYTES {
                    return Processed::Skip;
                }
                let buf = match fs::read(&c.full) {
                    Ok(b) => b,
                    Err(_) => return Processed::Skip,
                };
                if buf.len() as u64 > MAX_FILE_BYTES {
                    return Processed::Skip;
                }
                let check_len = buf.len().min(2048);
                if buf[..check_len].contains(&0) {
                    return Processed::Skip;
                }
                let text = std::str::from_utf8(&buf)
                    .map(std::borrow::Cow::Borrowed)
                    .unwrap_or_else(|_| String::from_utf8_lossy(&buf));
                let syms = symbols_of(&text, c.lang, &c.rel);
                Processed::Ok {
                    rel: c.rel.clone(),
                    size: buf.len(),
                    symbols: syms,
                }
            })
            .collect();

        for item in processed {
            match item {
                Processed::Skip => {}
                Processed::Ok { rel, size, symbols } => {
                    if files_out.len() >= MAX_FILES || total_bytes >= MAX_TOTAL_BYTES {
                        truncated = true;
                        break;
                    }
                    total_bytes += size;
                    files_out.push(rel);
                    symbols_out.extend(symbols);
                }
            }
        }
        if truncated {
            break;
        }
    }

    IndexOutput {
        root: root_str.to_string(),
        files: files_out,
        symbols: symbols_out,
        truncated,
        ms: started.elapsed().as_millis(),
    }
}
