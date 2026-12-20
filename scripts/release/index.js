// Directory entrypoint so `node --test scripts/release/` resolves and runs the
// release-gate test suite on Node 22 (which treats an explicit directory path
// as a module entrypoint). Running the individual *.test.mjs files directly
// remains supported.
import "./check-provenance.test.mjs";
import "./check-competitor-names.test.mjs";
import "./licence-evidence.test.mjs";
import "./neutralise-vendored-names.test.mjs";
import "./licence-evidence.test.mjs";
