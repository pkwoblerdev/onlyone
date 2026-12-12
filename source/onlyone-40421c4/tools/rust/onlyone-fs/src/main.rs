mod repomap;
mod search;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::io::{self, BufRead, BufWriter, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Deserialize)]
struct WorkerMsg {
    id: u64,
    op: String,
    #[serde(default)]
    params: serde_json::Value,
    #[serde(rename = "targetId", default)]
    target_id: Option<u64>,
}

#[derive(Serialize)]
struct WorkerReply<'a, T: Serialize> {
    id: u64,
    #[serde(flatten)]
    payload: &'a T,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WorkerError {
    Error { error: String },
}

#[derive(Serialize)]
struct RepomapReply<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(flatten)]
    data: &'a repomap::IndexOutput,
}

fn write_json_line<W: Write, T: Serialize>(out: &Mutex<BufWriter<W>>, value: &T) {
    if let Ok(mut guard) = out.lock() {
        let _ = serde_json::to_writer(&mut *guard, value);
        let _ = guard.write_all(b"\n");
        let _ = guard.flush();
    }
}

fn run_cli_search() {
    let mut input = String::new();
    let stdout = io::stdout();
    let out = Mutex::new(BufWriter::new(stdout.lock()));

    if let Err(e) = io::stdin().read_to_string(&mut input) {
        write_json_line(
            &out,
            &search::SearchOut::Error {
                error: format!("stdin read failed: {e}"),
            },
        );
        std::process::exit(1);
    }

    let req: search::SearchRequest = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(e) => {
            write_json_line(
                &out,
                &search::SearchOut::Error {
                    error: format!("invalid JSON request: {e}"),
                },
            );
            std::process::exit(1);
        }
    };

    let cancel = Arc::new(AtomicBool::new(false));
    search::run_search(req, cancel, |msg| {
        write_json_line(&out, msg);
    });
}

fn run_cli_repomap(args: &[String]) {
    let mut root_arg: Option<String> = None;
    for a in args {
        if !a.starts_with('-') && root_arg.is_none() {
            root_arg = Some(a.clone());
        }
    }
    let root_str = match root_arg {
        Some(r) => r,
        None => {
            eprintln!("Usage: onlyone-fs repomap <root>");
            std::process::exit(2);
        }
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let res = repomap::run_repomap(&root_str, cancel);
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let _ = serde_json::to_writer(&mut out, &res);
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn run_worker() {
    let out = Arc::new(Mutex::new(BufWriter::new(io::stdout())));
    let active: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>> = Arc::new(Mutex::new(HashMap::new()));

    let stdin = io::stdin();
    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: WorkerMsg = match serde_json::from_str(trimmed) {
            Ok(m) => m,
            Err(e) => {
                write_json_line(
                    &out,
                    &WorkerReply {
                        id: 0,
                        payload: &WorkerError::Error {
                            error: format!("invalid worker JSON: {e}"),
                        },
                    },
                );
                continue;
            }
        };

        match msg.op.as_str() {
            "cancel" => {
                let target = msg.target_id.unwrap_or(msg.id);
                if let Ok(map) = active.lock() {
                    if let Some(flag) = map.get(&target) {
                        flag.store(true, Ordering::Relaxed);
                    }
                }
            }
            "search" => {
                let req: search::SearchRequest = match serde_json::from_value(msg.params) {
                    Ok(r) => r,
                    Err(e) => {
                        write_json_line(
                            &out,
                            &WorkerReply {
                                id: msg.id,
                                payload: &WorkerError::Error {
                                    error: format!("invalid search params: {e}"),
                                },
                            },
                        );
                        continue;
                    }
                };
                let id = msg.id;
                let cancel = Arc::new(AtomicBool::new(false));
                if let Ok(mut map) = active.lock() {
                    map.insert(id, Arc::clone(&cancel));
                }
                let out_c = Arc::clone(&out);
                let active_c = Arc::clone(&active);
                std::thread::spawn(move || {
                    search::run_search(req, cancel, |payload| {
                        write_json_line(&out_c, &WorkerReply { id, payload });
                    });
                    if let Ok(mut map) = active_c.lock() {
                        map.remove(&id);
                    }
                });
            }
            "repomap" => {
                let req: repomap::RepomapRequest = match serde_json::from_value(msg.params) {
                    Ok(r) => r,
                    Err(e) => {
                        write_json_line(
                            &out,
                            &WorkerReply {
                                id: msg.id,
                                payload: &WorkerError::Error {
                                    error: format!("invalid repomap params: {e}"),
                                },
                            },
                        );
                        continue;
                    }
                };
                let id = msg.id;
                let cancel = Arc::new(AtomicBool::new(false));
                if let Ok(mut map) = active.lock() {
                    map.insert(id, Arc::clone(&cancel));
                }
                let out_c = Arc::clone(&out);
                let active_c = Arc::clone(&active);
                std::thread::spawn(move || {
                    let data = repomap::run_repomap(&req.root, cancel);
                    write_json_line(
                        &out_c,
                        &WorkerReply {
                            id,
                            payload: &RepomapReply {
                                kind: "repomap",
                                data: &data,
                            },
                        },
                    );
                    if let Ok(mut map) = active_c.lock() {
                        map.remove(&id);
                    }
                });
            }
            other => {
                write_json_line(
                    &out,
                    &WorkerReply {
                        id: msg.id,
                        payload: &WorkerError::Error {
                            error: format!("unknown op: {other}"),
                        },
                    },
                );
            }
        }
    }

    // Stdin closed (parent exited or terminated): exit immediately so no orphan process remains.
    std::process::exit(0);
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(|s| s.as_str()) {
        Some("search") => run_cli_search(),
        Some("repomap") => run_cli_repomap(&args[1..]),
        Some("worker") => run_worker(),
        _ => {
            eprintln!("Usage: onlyone-fs <search|repomap|worker> [args]");
            std::process::exit(2);
        }
    }
}
