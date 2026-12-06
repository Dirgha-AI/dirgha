import { appendFileSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

/**
 * Transport-layer guard for the offline demo test.
 *
 * Loaded with `node --import`, before the CLI. Any socket, DNS, HTTP or fetch
 * call throws and is recorded, so the test asserts on the transport layer
 * instead of trusting the demo's output.
 */

const log = process.env.DIRGHA_DEMO_NET_LOG;
const ready = process.env.DIRGHA_DEMO_NET_READY;

if (log) writeFileSync(log, "");
if (ready) writeFileSync(ready, "installed\n");

function hit(kind) {
  if (log) appendFileSync(log, `${kind}\n`);
  throw new Error(`network access is disabled for this test: ${kind}`);
}

net.connect = () => hit("net.connect");
net.createConnection = () => hit("net.createConnection");
net.Socket.prototype.connect = function patchedConnect() {
  return hit("net.Socket.connect");
};
tls.connect = () => hit("tls.connect");
http.request = () => hit("http.request");
http.get = () => hit("http.get");
https.request = () => hit("https.request");
https.get = () => hit("https.get");
dns.lookup = () => hit("dns.lookup");
dns.resolve = () => hit("dns.resolve");
globalThis.fetch = () => hit("fetch");
