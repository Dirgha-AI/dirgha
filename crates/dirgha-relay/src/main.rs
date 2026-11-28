//! `dirgha-relay` binary: run a loopback relay for the demos and tests.

use dirgha_relay::{bind, serve, stderr_log};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|index| args.get(index + 1)).cloned();

    let listen = flag("--listen").unwrap_or_else(|| "127.0.0.1:7430".to_string());
    let listener = match bind(&listen) {
        Ok(listener) => listener,
        Err(error) => fail(&format!("cannot bind {listen}: {error}")),
    };
    let addr = match listener.local_addr() {
        Ok(addr) => addr,
        Err(error) => fail(&format!("listener has no address: {error}")),
    };
    println!("dirgha-relay listening on {addr} (opaque: holds no key, terminates no session)");
    use std::io::Write;
    let _ = std::io::stdout().flush();

    if let Err(error) = serve(listener, stderr_log()) {
        fail(&format!("relay loop ended: {error}"));
    }
    loop {
        std::thread::park();
    }
}

fn fail(message: &str) -> ! {
    eprintln!("dirgha-relay: {message}");
    std::process::exit(1);
}
