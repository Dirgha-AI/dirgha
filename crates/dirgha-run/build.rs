//! Builds the narrow C shim over llama.cpp when the `llama` feature is on.
//!
//! The shim is compiled against the pinned llama.cpp headers named by
//! `DIRGHA_LLAMA_CPP_DIR` (default `/opt/llama.cpp`) and linked against the
//! shared libraries in `DIRGHA_LLAMA_LIB_DIR` (default `<cpp dir>/build/bin`).
//! With the feature off (the default, and what CI runs) this script does
//! nothing and the crate builds with the scripted engine only.

use std::path::{Path, PathBuf};
use std::process::Command;

fn run(cmd: &mut Command, what: &str) {
    let status = cmd.status().unwrap_or_else(|error| panic!("failed to start {what}: {error}"));
    if !status.success() {
        panic!("{what} failed with {status}");
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=DIRGHA_LLAMA_CPP_DIR");
    println!("cargo:rerun-if-env-changed=DIRGHA_LLAMA_LIB_DIR");
    println!("cargo:rerun-if-env-changed=CC");
    println!("cargo:rerun-if-changed=csrc/llama_shim.c");

    if std::env::var_os("CARGO_FEATURE_LLAMA").is_none() {
        return;
    }

    let cpp_dir = PathBuf::from(
        std::env::var("DIRGHA_LLAMA_CPP_DIR").unwrap_or_else(|_| "/opt/llama.cpp".to_string()),
    );
    let include_dir = if cpp_dir.join("include").join("llama.h").exists() {
        cpp_dir.join("include")
    } else {
        cpp_dir.clone()
    };
    let lib_dir = std::env::var("DIRGHA_LLAMA_LIB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| cpp_dir.join("build").join("bin"));
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR is set by cargo"));
    let obj = out_dir.join("llama_shim.o");
    let archive = out_dir.join("libdirgha_llama_shim.a");

    let cc = std::env::var("CC").unwrap_or_else(|_| "cc".to_string());
    let mut compile = Command::new(&cc);
    compile
        .arg("-O2")
        .arg("-fPIC")
        .arg("-std=c11")
        .arg("-Wall")
        .arg("-Wextra")
        .arg("-c")
        .arg("csrc/llama_shim.c")
        .arg("-I")
        .arg(&include_dir);
    let ggml_include = cpp_dir.join("ggml").join("include");
    if ggml_include.join("ggml.h").exists() {
        compile.arg("-I").arg(&ggml_include);
    }
    compile.arg("-o").arg(&obj);
    run(&mut compile, "compile csrc/llama_shim.c");

    let mut archive_cmd = Command::new("ar");
    archive_cmd.arg("rcs").arg(&archive).arg(&obj);
    run(&mut archive_cmd, "archive libdirgha_llama_shim.a");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=dirgha_llama_shim");
    println!("cargo:rustc-link-search=native={}", lib_dir.display());

    let mut linked = Vec::new();
    for name in ["llama", "ggml", "ggml-base", "ggml-cpu", "ggml-cuda"] {
        let shared = lib_dir.join(format!("lib{name}.so"));
        let static_lib = lib_dir.join(format!("lib{name}.a"));
        if shared.exists() {
            println!("cargo:rustc-link-lib=dylib={name}");
            linked.push(name);
        } else if static_lib.exists() {
            println!("cargo:rustc-link-lib=static={name}");
            linked.push(name);
        }
    }
    if !linked.iter().any(|name| *name == "llama") {
        panic!(
            "libllama was not found in {} (build llama.cpp with -DBUILD_SHARED_LIBS=ON or set DIRGHA_LLAMA_LIB_DIR)",
            lib_dir.display()
        );
    }
    if lib_dir.join("libllama.so").exists() {
        println!("cargo:rustc-link-arg=-Wl,-rpath,{}", lib_dir.display());
    }
    if !Path::new("csrc/llama_shim.c").exists() {
        panic!("csrc/llama_shim.c is missing");
    }
}
