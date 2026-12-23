//! Writes the tool list, which the plugin kit takes as a constant.

use std::path::PathBuf;

use taskies_tools::rpc::{Access, list};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let read_only = std::env::var_os("CARGO_FEATURE_READ_ONLY").is_some();
    let access = if read_only {
        Access::ReadOnly
    } else {
        Access::Full
    };
    let file = PathBuf::from(std::env::var("OUT_DIR")?).join("tools.json");
    std::fs::write(file, serde_json::to_string(&list(access))?)?;
    println!("cargo::rerun-if-changed=build.rs");
    Ok(())
}
