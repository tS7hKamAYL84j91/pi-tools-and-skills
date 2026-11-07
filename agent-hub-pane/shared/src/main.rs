#[cfg(target_os = "wasi")]
include!("plugin.rs");

#[cfg(not(target_os = "wasi"))]
fn main() {
    eprintln!("Build this Zellij plugin for wasm32-wasip1; use cargo test --lib for core tests.");
    std::process::exit(2);
}
