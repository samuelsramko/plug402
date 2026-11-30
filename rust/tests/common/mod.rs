#![allow(dead_code)]

use std::path::PathBuf;

use serde_json::Value;

/// `spec/vectors/<name>`, relative to this crate.
pub fn vector_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("spec")
        .join("vectors")
        .join(name)
}

/// Loads a vector file, or `None` (with a printed reason) when it does not exist yet.
pub fn load_vectors(name: &str) -> Option<Value> {
    let path = vector_path(name);
    match std::fs::read_to_string(&path) {
        Ok(text) => {
            Some(serde_json::from_str(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display())))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            eprintln!(
                "SKIPPED: {} does not exist yet (generated from the official TypeScript SDK)",
                path.display()
            );
            None
        }
        Err(e) => panic!("{}: {e}", path.display()),
    }
}
