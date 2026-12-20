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
  gap: 1.25rem;
  flex-wrap: wrap;
  margin: 0;
  padding: 0.5rem 0 1rem;
  list-style: none;
}
nav[aria-label="Console sections"] a {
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
  gap: 1rem 1.5rem;
  align-items: end;
  margin-bottom: 0.9rem;
}
.field { display: flex; flex-direction: column; gap: 0.3rem; }
.field label { font-size: 0.85rem; font-weight: 650; color: var(--muted); }
.field input, .field select {
  font: inherit;
  color: var(--ink);
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0.45rem 0.6rem;
  min-width: 15rem;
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
.status { font-weight: 600; white-space: nowrap; }
.status.pending { color: var(--warn); }
.status.good { color: var(--good); }
.status.bad { color: var(--bad); }
footer {
  border-top: 1px solid var(--line);
  background: var(--surface);
  padding: 1.1rem 0 1.4rem;
  color: var(--muted);
  font-size: 0.88rem;
}
footer p { margin: 0.2rem 0; }
@media (max-width: 640px) {
  .field input, .field select { min-width: 100%; }
  .field { width: 100%; }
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
      <p class="subtitle">Read-only inventory of Lab JSON artifacts in one directory tree.</p>
    </div>
    <nav aria-label="Console sections">
      <ul>
        <li><a href="#health">Runtime health</a></li>
        <li><a href="#inventory">Artifact inventory</a></li>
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
          <caption>Recognized Lab artifacts found under the configured root. Evidence rows are verified against the campaign bundle contract.</caption>
          <thead>
            <tr>
              <th scope="col">Path</th>
              <th scope="col">Category</th>
              <th scope="col">Schema</th>
              <th scope="col">Size</th>
              <th scope="col">Evidence</th>
            </tr>
          </thead>
          <tbody id="artifact-rows"></tbody>
        </table>
      </div>
    </section>
  </div>
</main>
<footer>
  <div class="wrap">
    <p>Loopback only: the server binds 127.0.0.1 or ::1 and refuses every other host.</p>
    <p>Read-only: it serves parsed JSON from disk and never writes, executes, or contacts anything. There is no authentication, so do not proxy or expose it.</p>
  </div>
</footer>
<script>
(function () {
  'use strict';

  var state = { artifacts: [], filter: '', category: '' };
  var verificationCache = {};
  var tbody = document.getElementById('artifact-rows');
  var summary = document.getElementById('summary');
  var errorBox = document.getElementById('error');
  var filterInput = document.getElementById('filter');
  var categorySelect = document.getElementById('category');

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

  function visibleArtifacts() {
    return state.artifacts.filter(function (artifact) {
      if (state.category && artifact.category !== state.category) return false;
      if (state.filter && artifact.path.toLowerCase().indexOf(state.filter) === -1) return false;
      return true;
    });
  }

  function applyVerification(statusCell, result) {
    if (!result || result.status !== 200 || !result.body || !result.body.ok) {
      statusCell.textContent = 'unavailable';
      statusCell.className = 'status bad';
      return;
    }
    var body = result.body;
    if (body.verified) {
      var trust = body.trust || 'unsigned';
      statusCell.textContent = 'verified (' + trust + (trust === 'unsigned-dev' ? ', development-only' : '') + ')';
      statusCell.className = 'status good';
    } else {
      var errors = body.errors || [];
      statusCell.textContent = 'failed (' + errors.length + ' error' + (errors.length === 1 ? '' : 's') + ')';
      statusCell.className = 'status bad';
      statusCell.title = errors.join('; ');
    }
  }

  function verify(artifact, statusCell) {
    if (verificationCache[artifact.path]) {
      applyVerification(statusCell, verificationCache[artifact.path]);
      return;
    }
    statusCell.textContent = 'verifying';
    statusCell.className = 'status pending';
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
        statusCell.textContent = 'unavailable';
        statusCell.className = 'status bad';
      });
  }

  function render() {
    var rows = visibleArtifacts();
    tbody.replaceChildren();
    rows.forEach(function (artifact) {
      var row = document.createElement('tr');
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
      var statusCell = cell('not checked', 'status');
      row.appendChild(statusCell);
      tbody.appendChild(row);
      if (artifact.category === 'campaign-bundle') verify(artifact, statusCell);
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
