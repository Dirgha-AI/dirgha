# Ticket RS-204

`clamp_percent` in `src/lib.rs` does not clamp values above 100. Fix it so
`cargo test` passes.
