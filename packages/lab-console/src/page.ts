/**
 * The console's single-page UI. Everything is inline: no fonts, images,
 * scripts or styles are fetched from anywhere, so the page works on a machine
 * with no network access beyond the loopback API it talks to.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export const CONSOLE_PAGE_TITLE = "Dirgha Lab Operations Console";

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${CONSOLE_PAGE_TITLE}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f4f4f0;
  --surface: #ffffff;
  --surface-alt: #fafaf7;
  --ink: #20201d;
  --muted: #62625b;
  --line: #d9d9d1;
  --accent: #1d5c46;
  --accent-soft: #e3efe9;
  --focus: #0b5fff;
  --good: #1d6b3a;
  --bad: #8f2323;
  --warn: #8a5300;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141513;
    --surface: #1c1d1a;
    --surface-alt: #20211e;
    --ink: #e8e8e2;
    --muted: #a3a39a;
    --line: #33342f;
    --accent: #6fbf9b;
    --accent-soft: #1f3329;
    --focus: #7fb0ff;
    --good: #7fd39b;
    --bad: #ef9a9a;
    --warn: #e0b36a;
  }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  overflow-wrap: anywhere;
}
:focus-visible {
  outline: 3px solid var(--focus);
  outline-offset: 2px;
}
a { color: var(--accent); }
a:hover { text-decoration-thickness: 2px; }
.skip-link {
  position: absolute;
  left: 1rem;
  top: -4rem;
  z-index: 10;
  padding: 0.6rem 1rem;
  background: var(--surface);
  color: var(--ink);
  border: 2px solid var(--focus);
  border-radius: 6px;
  font-weight: 600;
  text-decoration: none;
}
.skip-link:focus { top: 1rem; }
.site-header {
  border-bottom: 1px solid var(--line);
  background: var(--surface);
}
.wrap {
  max-width: 1100px;
  margin: 0 auto;
  padding: 0 1.25rem;
}
.brand {
  display: flex;
  align-items: baseline;
  gap: 0.85rem;
  flex-wrap: wrap;
  padding: 1.5rem 0 0.5rem;
}
.brand h1 {
  margin: 0;
  font-size: clamp(1.35rem, 2.4vw, 1.8rem);
  letter-spacing: -0.01em;
}
.brand .subtitle {
  margin: 0;
  color: var(--muted);
  font-size: 0.95rem;
}
.mark {
  display: inline-block;
  padding: 0.15rem 0.45rem;
  border: 1px solid var(--accent);
  border-radius: 4px;
  color: var(--accent);
  font: 700 0.8rem/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 0.08em;
}
nav[aria-label="Console sections"] ul {
  display: flex;
  gap: 0.5rem 1.25rem;
  flex-wrap: wrap;
  margin: 0;
  padding: 0.5rem 0 1rem;
  list-style: none;
}
nav[aria-label="Console sections"] a {
  display: inline-block;
  font-weight: 600;
  text-decoration: none;
  border-bottom: 2px solid transparent;
  padding-bottom: 0.1rem;
}
nav[aria-label="Console sections"] a:hover { border-bottom-color: var(--accent); }
main { padding: 2rem 0 3rem; }
section + section { margin-top: 2.5rem; }
h2 {
  margin: 0 0 0.75rem;
  font-size: 1.2rem;
  letter-spacing: -0.01em;
}
h3 {
  margin: 0 0 0.6rem;
  font-size: 1.02rem;
  letter-spacing: -0.01em;
}
h4 {
  margin: 0 0 0.35rem;
  font-size: 0.95rem;
}
.panel {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 1.1rem 1.25rem;
}
.live-line { margin: 0.15rem 0; }
.live-line strong { font-weight: 650; }
.muted { color: var(--muted); }
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.9em;
  word-break: break-all;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1.5rem;
  align-items: end;
  margin-bottom: 0.9rem;
}
.field { display: flex; flex-direction: column; gap: 0.3rem; flex: 1 1 15rem; min-width: 0; }
.field label { font-size: 0.85rem; font-weight: 650; color: var(--muted); }
.field input, .field select {
  font: inherit;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0.45rem 0.6rem;
  width: 100%;
  min-width: 0;
}
.status-line { margin: 0 0 0.75rem; color: var(--muted); }
.error-box {
  margin: 0 0 0.75rem;
  padding: 0.65rem 0.8rem;
  border: 1px solid var(--bad);
  border-radius: 6px;
  color: var(--bad);
  background: var(--surface);
}
.table-wrap {
  overflow-x: auto;
  max-width: 100%;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}
table { width: 100%; border-collapse: collapse; font-size: 0.94rem; }
caption {
  text-align: left;
  padding: 0.75rem 0.9rem;
  color: var(--muted);
  font-size: 0.85rem;
}
th, td { padding: 0.6rem 0.9rem; text-align: left; vertical-align: top; }
thead th {
  font-size: 0.8rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  background: var(--surface-alt);
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
tbody tr + tr td { border-top: 1px solid var(--line); }
tbody tr:hover td { background: var(--surface-alt); }
tbody tr[aria-current="true"] td { background: var(--accent-soft); }
td.path { max-width: 24rem; }
td.schema { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; }
td.size { white-space: nowrap; font-variant-numeric: tabular-nums; }
.category-pill {
  display: inline-block;
  padding: 0.05rem 0.45rem;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--accent-soft);
  font-size: 0.8rem;
  white-space: nowrap;
}
.status { font-weight: 600; }
.status.pending { color: var(--warn); }
.badge {
  display: inline-block;
  padding: 0.05rem 0.5rem;
  border: 1px solid currentColor;
  border-radius: 999px;
  font-size: 0.82rem;
  white-space: nowrap;
}
.badge.good { color: var(--good); }
.badge.warn { color: var(--warn); }
.badge.bad { color: var(--bad); }
.badge.neutral { color: var(--muted); }
button {
  font: inherit;
  font-weight: 600;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0.35rem 0.65rem;
  cursor: pointer;
}
button:hover { border-color: var(--accent); }
button.view-button { white-space: nowrap; }
.report-shell { display: grid; gap: 1rem; }
.report-panel {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 1.1rem 1.25rem;
}
.report-panel[hidden] { display: none; }
.report-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 1rem;
  margin-bottom: 0.6rem;
}
.report-head h3 { margin: 0; }
.facts {
  display: grid;
  grid-template-columns: minmax(7rem, 12rem) minmax(0, 1fr);
  gap: 0.35rem 0.9rem;
  margin: 0.6rem 0 0;
}
.facts dt { color: var(--muted); font-size: 0.85rem; font-weight: 650; }
.facts dd { margin: 0; min-width: 0; }
.timeline, .steps { list-style: none; margin: 0.6rem 0 0; padding: 0; display: grid; gap: 0.7rem; }
.timeline-item, .protocol-step {
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 0.75rem 0.85rem;
  background: var(--surface-alt);
  min-width: 0;
}
.timeline-head { display: flex; flex-wrap: wrap; gap: 0.4rem 0.75rem; align-items: baseline; }
.timeline-head time { color: var(--muted); font-size: 0.85rem; }
.timeline-item p { margin: 0.35rem 0 0; }
.timeline-item details { margin-top: 0.4rem; }
.timeline-item summary { cursor: pointer; color: var(--accent); font-weight: 600; }
pre {
  margin: 0.4rem 0 0;
  padding: 0.65rem 0.75rem;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 6px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-width: 100%;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.82rem;
}
.hash-line { margin: 0.35rem 0 0; color: var(--muted); font-size: 0.8rem; }
.sublist { margin: 0.4rem 0 0; padding-left: 1.2rem; }
.sublist li { margin: 0.15rem 0; }
.artifact-list { list-style: none; margin: 0.5rem 0 0; padding: 0; display: grid; gap: 0.4rem; }
.artifact-list li { border: 1px solid var(--line); border-radius: 6px; padding: 0.45rem 0.6rem; background: var(--surface-alt); }
footer {
  border-top: 1px solid var(--line);
  background: var(--surface);
  padding: 1.1rem 0 1.4rem;
  color: var(--muted);
  font-size: 0.88rem;
}
footer p { margin: 0.2rem 0; }
@media (min-width: 760px) {
  .report-shell { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
  .report-panel.wide { grid-column: 1 / -1; }
}
@media (max-width: 640px) {
  .wrap { padding: 0 0.85rem; }
  .brand { padding: 1rem 0 0.4rem; }
  .field { flex-basis: 100%; }
  .panel, .report-panel { padding: 0.9rem; }
  .facts { grid-template-columns: minmax(0, 1fr); gap: 0.1rem; }
  .facts dd { margin-bottom: 0.45rem; }
  table { font-size: 0.86rem; }
  th, td { padding: 0.5rem 0.6rem; }
}
@media (max-width: 380px) {
  body { font-size: 15px; }
  .wrap { padding: 0 0.65rem; }
  .panel, .report-panel { padding: 0.75rem; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
}
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>
<header class="site-header">
  <div class="wrap">
    <div class="brand">
      <span class="mark" aria-hidden="true">LAB</span>
      <h1>Dirgha Lab Operations Console</h1>
      <p class="subtitle">Read-only artifact, evidence, timeline and protocol viewer.</p>
    </div>
    <nav aria-label="Console sections">
      <ul>
        <li><a href="#health">Runtime health</a></li>
        <li><a href="#inventory">Artifact inventory</a></li>
        <li><a href="#report">Report viewer</a></li>
        <li><a href="#trust">Trust boundary</a></li>
      </ul>
    </nav>
  </div>
</header>
<main id="main" tabindex="-1">
  <div class="wrap">
    <section id="health" aria-labelledby="health-heading">
      <h2 id="health-heading">Runtime health</h2>
      <div class="panel">
        <p class="live-line" id="health-line" role="status" aria-live="polite">Checking the console API...</p>
        <p class="live-line muted">Root: <span class="mono" id="root-line">loading</span></p>
        <p class="live-line muted" id="counts-line">Loading artifact counts...</p>
        <p class="live-line muted" id="offline-line">Offline mode: every asset is inline; the page only calls this loopback console.</p>
      </div>
    </section>
    <section id="inventory" aria-labelledby="inventory-heading">
      <h2 id="inventory-heading">Artifact inventory</h2>
      <div class="toolbar">
        <div class="field">
          <label for="filter">Filter by path</label>
          <input id="filter" type="search" placeholder="e.g. evidence/" autocomplete="off" spellcheck="false">
        </div>
        <div class="field">
          <label for="category">Category</label>
          <select id="category">
            <option value="">All categories</option>
          </select>
        </div>
      </div>
      <p class="status-line" id="summary" role="status" aria-live="polite">Loading artifacts...</p>
      <p class="error-box" id="error" role="alert" hidden></p>
      <div class="table-wrap" role="region" aria-label="Artifact table" tabindex="0">
        <table>
          <caption>Recognized Lab artifacts found under the configured root. Evidence badges are green only for a verified signature and intact hash chain; unsigned, failed and tampered bundles are never green.</caption>
          <thead>
            <tr>
              <th scope="col">Path</th>
              <th scope="col">Category</th>
              <th scope="col">Schema</th>
              <th scope="col">Size</th>
              <th scope="col">Evidence</th>
              <th scope="col">Report</th>
            </tr>
          </thead>
          <tbody id="artifact-rows"></tbody>
        </table>
      </div>
    </section>
    <section id="report" aria-labelledby="report-heading">
      <h2 id="report-heading">Report viewer</h2>
      <p class="status-line" id="report-status" role="status" aria-live="polite">No artifact selected. Choose View report on an inventory row.</p>
      <p class="error-box" id="report-error" role="alert" hidden></p>
      <div class="report-shell" id="report-content" tabindex="-1">
        <div class="report-panel" id="report-empty">
          <p class="muted">Select an artifact to inspect its adapted report. Evidence bundles show a verification badge, receipt summary, artifacts and an event timeline. Protocols show an ordered step viewer.</p>
        </div>
        <section class="report-panel wide" id="report-evidence" aria-labelledby="evidence-heading" hidden>
          <div class="report-head">
            <h3 id="evidence-heading">Evidence report</h3>
            <span class="badge neutral" id="report-badge" data-badge-status="unavailable">not checked</span>
          </div>
          <dl class="facts" id="evidence-fields"></dl>
          <h4 id="receipt-heading">Receipt</h4>
          <dl class="facts" id="receipt-fields" aria-labelledby="receipt-heading"></dl>
          <h4 id="artifacts-heading">Attached artifacts</h4>
          <ul class="artifact-list" id="artifact-list" aria-labelledby="artifacts-heading"></ul>
        </section>
        <section class="report-panel wide" id="timeline" aria-labelledby="timeline-heading" hidden>
          <h3 id="timeline-heading">Campaign / run timeline</h3>
          <ol class="timeline" id="timeline-list" aria-label="Campaign event timeline"></ol>
        </section>
        <section class="report-panel wide" id="protocol" aria-labelledby="protocol-heading" hidden>
          <div class="report-head">
            <h3 id="protocol-heading">Protocol viewer</h3>
          </div>
          <dl class="facts" id="protocol-fields"></dl>
          <h4>Hazards</h4>
          <ul class="sublist" id="protocol-hazards"></ul>
          <h4>Stop conditions</h4>
          <ul class="sublist" id="protocol-stops"></ul>
          <h4 id="steps-heading">Steps</h4>
          <ol class="steps" id="protocol-steps" aria-labelledby="steps-heading"></ol>
        </section>
        <section class="report-panel wide" id="report-generic" aria-labelledby="generic-heading" hidden>
          <h3 id="generic-heading">Artifact JSON</h3>
          <p class="muted" id="generic-summary"></p>
          <pre id="report-json"></pre>
        </section>
      </div>
    </section>
    <section id="trust" aria-labelledby="trust-heading">
      <h2 id="trust-heading">Trust boundary</h2>
      <div class="panel">
        <p class="live-line">Loopback only: the server binds 127.0.0.1 or ::1 and refuses every other host.</p>
        <p class="live-line">Read-only: it serves parsed JSON from disk and never writes, executes, or contacts anything. There is no login, cookie, token, or write action.</p>
        <p class="live-line muted">Offline: no external fonts, scripts, images or network requests are used.</p>
      </div>
    </section>
  </div>
</main>
<footer>
  <div class="wrap">
    <p>Loopback only: the server binds 127.0.0.1 or ::1 and refuses every other host.</p>
    <p>Read-only: it serves parsed JSON from disk and never writes, executes, or contacts anything. There is no authentication, so do not proxy or expose it.</p>
    <p>Keyboard: press / to focus the path filter, use arrow keys between report buttons, and Escape to clear the filter.</p>
  </div>
</footer>
<script>
(function () {
  'use strict';

  var state = { artifacts: [], filter: '', category: '', selectedPath: '' };
  var verificationCache = {};
  var reportCache = {};
  var tbody = document.getElementById('artifact-rows');
  var summary = document.getElementById('summary');
  var errorBox = document.getElementById('error');
  var filterInput = document.getElementById('filter');
  var categorySelect = document.getElementById('category');
  var reportStatus = document.getElementById('report-status');
  var reportError = document.getElementById('report-error');
  var reportContent = document.getElementById('report-content');
  var reportEmpty = document.getElementById('report-empty');
  var evidencePanel = document.getElementById('report-evidence');
  var timelinePanel = document.getElementById('timeline');
  var protocolPanel = document.getElementById('protocol');
  var genericPanel = document.getElementById('report-generic');
  var reportBadge = document.getElementById('report-badge');

  function cell(textValue, className) {
    var td = document.createElement('td');
    td.textContent = String(textValue);
    if (className) td.className = className;
    return td;
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
  }

  function classifyBadge(result) {
    if (!result || result.status !== 200 || !result.body || !result.body.ok) {
      return { status: 'unavailable', tone: 'bad', label: 'unavailable', detail: 'Verification endpoint unavailable.', errors: [] };
    }
    var body = result.body;
    var errors = Array.isArray(body.errors) ? body.errors : [];
    if (!body.verified || !body.trust || errors.length > 0) {
      return {
        status: 'failed',
        tone: 'bad',
        label: errors.length > 0 ? 'failed (' + errors.length + ' error' + (errors.length === 1 ? '' : 's') + ')' : 'failed',
        detail: errors.length > 0 ? errors.join('; ') : 'Verification did not pass.',
        errors: errors
      };
    }
    if (body.trust === 'hmac-sha256-dev' || body.trust === 'ed25519-v1') {
      return { status: 'verified', tone: 'good', label: 'verified (' + body.trust + ')', detail: 'Hash chain and signature verified.', errors: [] };
    }
    if (body.trust === 'unsigned-dev') {
      return { status: 'unsigned', tone: 'warn', label: 'unsigned (unsigned-dev)', detail: 'Hash chain is intact but there is no signature.', errors: [] };
    }
    return { status: 'failed', tone: 'bad', label: 'failed', detail: 'Unsupported trust scheme.', errors: [] };
  }

  function applyBadge(element, badge) {
    element.textContent = badge.label;
    element.className = 'badge ' + badge.tone;
    element.title = badge.detail || '';
    element.setAttribute('data-badge-status', badge.status);
  }

  function visibleArtifacts() {
    return state.artifacts.filter(function (artifact) {
      if (state.category && artifact.category !== state.category) return false;
      if (state.filter && artifact.path.toLowerCase().indexOf(state.filter) === -1) return false;
      return true;
    });
  }

  function applyVerification(statusCell, result) {
    applyBadge(statusCell, classifyBadge(result));
  }

  function verify(artifact, statusCell) {
    if (artifact.category !== 'campaign-bundle') {
      statusCell.textContent = 'n/a';
      statusCell.className = 'badge neutral';
      statusCell.setAttribute('data-badge-status', 'not-applicable');
      return;
    }
    if (verificationCache[artifact.path]) {
      applyVerification(statusCell, verificationCache[artifact.path]);
      return;
    }
    statusCell.textContent = 'verifying';
    statusCell.className = 'badge neutral';
    statusCell.setAttribute('data-badge-status', 'pending');
    fetch('/api/evidence?path=' + encodeURIComponent(artifact.path))
      .then(function (response) {
        return response.json().then(function (body) {
          return { status: response.status, body: body };
        });
      })
      .then(function (result) {
        verificationCache[artifact.path] = result;
        applyVerification(statusCell, result);
      })
      .catch(function () {
        applyVerification(statusCell, { status: 0, body: null });
      });
  }

  function clearChildren(element) {
    while (element.firstChild) element.removeChild(element.firstChild);
  }

  function setFields(list, pairs) {
    clearChildren(list);
    pairs.forEach(function (pair) {
      var dt = document.createElement('dt');
      dt.textContent = pair[0];
      var dd = document.createElement('dd');
      dd.textContent = pair[1] === null || pair[1] === undefined || pair[1] === '' ? 'none' : String(pair[1]);
      list.appendChild(dt);
      list.appendChild(dd);
    });
  }

  function setStringList(list, values, emptyText) {
    clearChildren(list);
    var items = Array.isArray(values) ? values : [];
    if (items.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'muted';
      empty.textContent = emptyText;
      list.appendChild(empty);
      return;
    }
    items.forEach(function (value) {
      var li = document.createElement('li');
      li.textContent = String(value);
      list.appendChild(li);
    });
  }

  function renderTimeline(timeline) {
    var list = document.getElementById('timeline-list');
    clearChildren(list);
    if (!Array.isArray(timeline) || timeline.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'timeline-item muted';
      empty.textContent = 'No events recorded in this bundle.';
      list.appendChild(empty);
      return;
    }
    timeline.forEach(function (event) {
      var li = document.createElement('li');
      li.className = 'timeline-item';
      var head = document.createElement('div');
      head.className = 'timeline-head';
      var seq = document.createElement('span');
      seq.className = 'mono';
      seq.textContent = '#' + event.seq;
      var type = document.createElement('strong');
      type.textContent = event.type;
      var time = document.createElement('time');
      time.textContent = event.ts;
      if (event.ts) time.dateTime = event.ts;
      head.appendChild(seq);
      head.appendChild(type);
      head.appendChild(time);
      li.appendChild(head);
      var line = document.createElement('p');
      line.textContent = event.summary;
      li.appendChild(line);
      var details = document.createElement('details');
      var summaryEl = document.createElement('summary');
      summaryEl.textContent = 'Event payload';
      details.appendChild(summaryEl);
      var pre = document.createElement('pre');
      pre.textContent = JSON.stringify(event.payload, null, 2);
      details.appendChild(pre);
      li.appendChild(details);
      if (event.hash) {
        var hashLine = document.createElement('p');
        hashLine.className = 'hash-line mono';
        hashLine.textContent = 'hash ' + event.hash;
        li.appendChild(hashLine);
      }
      list.appendChild(li);
    });
  }

  function renderProtocol(view) {
    setFields(document.getElementById('protocol-fields'), [
      ['Protocol', view.protocolId],
      ['Version', view.version],
      ['Name', view.name],
      ['Path', view.path],
      ['Schema', view.schema]
    ]);
    setStringList(document.getElementById('protocol-hazards'), view.hazards, 'No hazards listed.');
    setStringList(document.getElementById('protocol-stops'), view.stopConditions, 'No stop conditions listed.');
    var list = document.getElementById('protocol-steps');
    clearChildren(list);
    if (!Array.isArray(view.steps) || view.steps.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'protocol-step muted';
      empty.textContent = 'No steps in this protocol.';
      list.appendChild(empty);
      return;
    }
    view.steps.forEach(function (step, index) {
      var li = document.createElement('li');
      li.className = 'protocol-step';
      var title = document.createElement('h4');
      title.textContent = (index + 1) + '. ' + step.id + ' (' + step.action + ')';
      li.appendChild(title);
      var meta = document.createElement('p');
      meta.className = 'muted';
      var parts = [];
      if (step.instrument) parts.push('instrument: ' + step.instrument);
      if (step.hazard) parts.push('hazard: ' + step.hazard);
      if (step.maxDurationS !== null && step.maxDurationS !== undefined) parts.push('max duration: ' + step.maxDurationS + 's');
      meta.textContent = parts.length ? parts.join(' | ') : 'no instrument or hazard metadata';
      li.appendChild(meta);
      var pre = document.createElement('pre');
      pre.textContent = JSON.stringify(step.parameters || {}, null, 2);
      li.appendChild(pre);
      if (Array.isArray(step.preconditions) && step.preconditions.length) {
        var preLabel = document.createElement('p');
        preLabel.className = 'muted';
        preLabel.textContent = 'Preconditions:';
        li.appendChild(preLabel);
        var preList = document.createElement('ul');
        preList.className = 'sublist';
        step.preconditions.forEach(function (value) {
          var item = document.createElement('li');
          item.textContent = String(value);
          preList.appendChild(item);
        });
        li.appendChild(preList);
      }
      if (Array.isArray(step.postconditions) && step.postconditions.length) {
        var postLabel = document.createElement('p');
        postLabel.className = 'muted';
        postLabel.textContent = 'Postconditions:';
        li.appendChild(postLabel);
        var postList = document.createElement('ul');
        postList.className = 'sublist';
        step.postconditions.forEach(function (value) {
          var item = document.createElement('li');
          item.textContent = String(value);
          postList.appendChild(item);
        });
        li.appendChild(postList);
      }
      list.appendChild(li);
    });
  }

  function hideReportPanels() {
    reportEmpty.hidden = true;
    evidencePanel.hidden = true;
    timelinePanel.hidden = true;
    protocolPanel.hidden = true;
    genericPanel.hidden = true;
  }

  function renderReport(payload) {
    var view = payload.report;
    hideReportPanels();
    if (view.kind === 'evidence') {
      evidencePanel.hidden = false;
      timelinePanel.hidden = false;
      applyBadge(reportBadge, view.badge);
      setFields(document.getElementById('evidence-fields'), [
        ['Campaign', view.campaignId],
        ['Path', view.path],
        ['Workcell', view.workcellId],
        ['Protocol', view.protocol ? (view.protocol.protocolId + ' ' + (view.protocol.version || '') + ' (' + (view.protocol.sha256 || 'no hash') + ')') : null],
        ['Agent', view.agent],
        ['Provenance', view.provenance],
        ['Created', view.createdAt],
        ['Events', view.timeline.length],
        ['Errors', view.errors.length ? view.errors.join('; ') : 'none']
      ]);
      if (view.receipt) {
        setFields(document.getElementById('receipt-fields'), [
          ['Scheme', view.receipt.scheme],
          ['Signed', view.receipt.signed ? 'yes' : 'no'],
          ['Issued', view.receipt.issuedAt],
          ['Last seq', view.receipt.lastSeq],
          ['Manifest hash', view.receipt.manifestSha256],
          ['Head hash', view.receipt.headHash],
          ['Signature', view.receipt.signature]
        ]);
      } else {
        setFields(document.getElementById('receipt-fields'), [['Receipt', 'none']]);
      }
      var artifactsList = document.getElementById('artifact-list');
      clearChildren(artifactsList);
      if (!view.artifacts.length) {
        var emptyArtifact = document.createElement('li');
        emptyArtifact.className = 'muted';
        emptyArtifact.textContent = 'No artifacts attached.';
        artifactsList.appendChild(emptyArtifact);
      } else {
        view.artifacts.forEach(function (artifact) {
          var li = document.createElement('li');
          li.className = 'mono';
          li.textContent = artifact.sha256 + (artifact.uri ? ' (' + artifact.uri + ')' : '') + (artifact.mediaType ? ' [' + artifact.mediaType + ']' : '');
          artifactsList.appendChild(li);
        });
      }
      renderTimeline(view.timeline);
    } else if (view.kind === 'protocol') {
      protocolPanel.hidden = false;
      renderProtocol(view);
    } else {
      genericPanel.hidden = false;
      document.getElementById('generic-summary').textContent = view.summary + ' - ' + view.path;
      document.getElementById('report-json').textContent = JSON.stringify(view.data, null, 2);
    }
  }

  function markSelectedRow(path) {
    state.selectedPath = path;
    var rows = tbody.querySelectorAll('tr');
    Array.prototype.forEach.call(rows, function (row) {
      if (row.getAttribute('data-path') === path) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    });
  }

  function openReport(artifact) {
    markSelectedRow(artifact.path);
    reportError.hidden = true;
    if (reportCache[artifact.path]) {
      renderReport(reportCache[artifact.path]);
      reportStatus.textContent = 'Showing report for ' + artifact.path + '.';
      reportContent.focus();
      return;
    }
    reportStatus.textContent = 'Loading report for ' + artifact.path + '...';
    fetch('/api/report?path=' + encodeURIComponent(artifact.path))
      .then(function (response) {
        return response.json().then(function (body) {
          return { status: response.status, body: body };
        });
      })
      .then(function (result) {
        if (result.status !== 200 || !result.body || !result.body.ok) {
          throw new Error(result.body && result.body.message ? result.body.message : 'The report endpoint returned an error.');
        }
        reportCache[artifact.path] = result.body;
        if (result.body.report && result.body.report.kind === 'evidence') {
          verificationCache[artifact.path] = { status: 200, body: { ok: true, verified: result.body.report.badge.status === 'verified' || result.body.report.badge.status === 'unsigned', trust: result.body.report.receipt ? result.body.report.receipt.scheme : null, errors: result.body.report.errors } };
        }
        renderReport(result.body);
        reportStatus.textContent = 'Showing report for ' + artifact.path + '.';
        reportContent.focus();
      })
      .catch(function (error) {
        reportStatus.textContent = 'Could not load the report.';
        reportError.hidden = false;
        reportError.textContent = String(error && error.message ? error.message : error);
      });
  }

  function render() {
    var rows = visibleArtifacts();
    tbody.replaceChildren();
    rows.forEach(function (artifact) {
      var row = document.createElement('tr');
      row.setAttribute('data-path', artifact.path);
      if (artifact.path === state.selectedPath) row.setAttribute('aria-current', 'true');
      var pathCell = cell(artifact.path, 'path mono');
      pathCell.title = artifact.path;
      row.appendChild(pathCell);
      var categoryCell = document.createElement('td');
      var pill = document.createElement('span');
      pill.className = 'category-pill';
      pill.textContent = artifact.category;
      categoryCell.appendChild(pill);
      row.appendChild(categoryCell);
      row.appendChild(cell(artifact.schema, 'schema'));
      row.appendChild(cell(formatBytes(artifact.size), 'size'));
      var statusCell = cell('not checked', 'badge neutral');
      row.appendChild(statusCell);
      var actionCell = document.createElement('td');
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'view-button';
      button.textContent = 'View report';
      button.setAttribute('aria-label', 'View report for ' + artifact.path);
      button.addEventListener('click', function () { openReport(artifact); });
      actionCell.appendChild(button);
      row.appendChild(actionCell);
      tbody.appendChild(row);
      verify(artifact, statusCell);
    });
    summary.textContent = rows.length + ' of ' + state.artifacts.length + ' artifacts shown.';
  }

  filterInput.addEventListener('input', function () {
    state.filter = filterInput.value.trim().toLowerCase();
    render();
  });

  categorySelect.addEventListener('change', function () {
    state.category = categorySelect.value;
    render();
  });

  document.addEventListener('keydown', function (event) {
    var target = event.target;
    var tag = target && target.tagName ? target.tagName.toLowerCase() : '';
    if (event.key === '/' && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
      event.preventDefault();
      filterInput.focus();
      return;
    }
    if (event.key === 'Escape' && tag === 'input' && target === filterInput) {
      filterInput.value = '';
      state.filter = '';
      render();
    }
  });

  tbody.addEventListener('keydown', function (event) {
    var target = event.target;
    if (!target || !target.classList || !target.classList.contains('view-button')) return;
    var buttons = Array.prototype.slice.call(tbody.querySelectorAll('.view-button'));
    var index = buttons.indexOf(target);
    if (index === -1) return;
    var next = null;
    if (event.key === 'ArrowDown') next = buttons[(index + 1) % buttons.length];
    else if (event.key === 'ArrowUp') next = buttons[(index - 1 + buttons.length) % buttons.length];
    else if (event.key === 'Home') next = buttons[0];
    else if (event.key === 'End') next = buttons[buttons.length - 1];
    if (next) {
      event.preventDefault();
      next.focus();
    }
  });

  fetch('/api/health')
    .then(function (response) { return response.json(); })
    .then(function (health) {
      document.getElementById('health-line').textContent =
        health.name + ' ' + health.version + ' is responding on this machine.';
    })
    .catch(function () {
      document.getElementById('health-line').textContent = 'The console API did not respond.';
    });

  fetch('/api/artifacts')
    .then(function (response) { return response.json(); })
    .then(function (inventory) {
      if (!inventory.ok) throw new Error('The inventory endpoint returned an error.');
      state.artifacts = inventory.artifacts || [];
      document.getElementById('root-line').textContent = inventory.root;
      var counts = inventory.counts || { total: 0, byCategory: {} };
      var parts = Object.keys(counts.byCategory || {}).sort().map(function (key) {
        return key + ': ' + counts.byCategory[key];
      });
      document.getElementById('counts-line').textContent =
        counts.total + ' artifacts (' + (parts.length ? parts.join(', ') : 'none') + ')';
      var seen = {};
      state.artifacts.forEach(function (artifact) { seen[artifact.category] = true; });
      Object.keys(seen).sort().forEach(function (category) {
        var option = document.createElement('option');
        option.value = category;
        option.textContent = category;
        categorySelect.appendChild(option);
      });
      render();
    })
    .catch(function (error) {
      summary.textContent = 'Could not load the artifact inventory.';
      errorBox.hidden = false;
      errorBox.textContent = String(error && error.message ? error.message : error);
    });
})();
</script>
</body>
</html>
`;

/** Render the single-page console UI. */
export function renderConsolePage(): string {
  return PAGE;
}
