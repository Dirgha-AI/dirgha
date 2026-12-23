# Deploying the site (dirgha.ai)

`deploy.sh` replaces the manual tarball-extract-and-upload procedure with one
command that refuses a bad artifact, keeps a timestamped backup, publishes what
it staged, and checks what the public URL actually serves.

## How dirgha.ai is served

Two copies matter, and only one of them is what the public sees:

- **The public site is a Cloudflare Pages project**, `dirgha-ai`, using *direct
  upload* (no Git integration). Nothing appears at `https://dirgha.ai` until
  `wrangler pages deploy` uploads a directory to that project.
- **`/var/www/dirgha-web` on the host is the source copy.** Caddy serves it
  locally (`root * /var/www/dirgha-web` in `/etc/caddy/caddy.d/20-core.conf`),
  so it is what you check by hand and what a local server can serve — but it is
  not the public site.

Those two are independent. Writing a file into the host tree does not change
`https://dirgha.ai`; a probe file placed there returns Pages' own 404 while
Caddy serves it happily. That is the failure mode this script is built around:
**a directory swap that is verified against the public URL is either a false
failure (the CDN is unchanged, so the marker never appears) or a false pass (the
markers already match an older release the CDN happens to serve).** Both are
worse than no check, so publishing is an explicit `--pages-upload` flag and a run
that neither publishes nor verifies a local server is refused outright.

## What a deploy does

1. **Verify the tarball.** `sha256sum` against `<tarball>.sha256` when the sidecar
   is present (missing sidecar is a warning, and `--write-sha256` creates one),
   and refuse any archive member that is absolute or climbs out with `..`.
2. **Stage.** Extract into a temporary directory on the same filesystem as the
   target and check that the tree has a non-empty `index.html`, a non-empty
   `sitemap.xml` and a `<title>` the verification step can look for.
3. **Normalise permissions.** Directories `755`, files `644` — see the
   permissions note below.
4. **Swap.** `mv` the live source copy to `<target>.prev-<UTC stamp>` and `mv` the
   staged tree to the live path. Two renames, never a partial in-place write.
5. **Publish** (only with `--pages-upload`). `wrangler pages deploy <target>
   --project-name dirgha-ai --branch main`. If the upload fails, the source copy
   is restored from the backup before the script exits.
6. **Verify.** Request each route and require HTTP 200 plus a marker string taken
   from the tree that was just staged. Against `https://dirgha.ai` after a
   publish, or `http://127.0.0.1:<port>` with `--port`.
7. **Roll back on failure.** If any route fails, the new tree is moved aside to
   `<target>.rejected-<UTC stamp>`, the backup is renamed back into place and the
   restored tree is verified again. The script exits non-zero either way.

Nothing is deleted. Old backups stay until someone removes them by hand, which is
deliberate: disk is cheaper than an unrollbackable deploy.

## Usage

```bash
# plan only: verify and stage the tarball, print what would change
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --dry-run

# publish the new release: swap the source copy, upload to Pages, verify the URL
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --pages-upload

# rehearse against a local server, no publish (Caddy's copy, or any http.server)
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --port 8080

# pin the artifact once, when it is published to the host
deploy/site/deploy.sh --write-sha256 /root/dirgha-web-0.1.25.tgz
```

Options: `--target <dir>` (default `/var/www/dirgha-web`), `--base-url <url>`
(default `https://dirgha.ai`), `--expect '<path>=<text>'` to pin a marker for a
route (repeatable), `--retries` / `--retry-delay` / `--timeout` for the HTTP
check.

The default route set is `/`, `/about/`, `/sitemap.xml` and `/robots.txt`. A
route that is not in the release is reported as skipped; a route that is present
but returns a non-200, or 200 without the expected marker, fails the deploy.

### Why the flags are explicit

| Invocation | What happens | What it proves |
|---|---|---|
| `--pages-upload` | swap, upload, verify public URL | the public site serves this tarball |
| `--port` / `--base-url` | swap, verify that URL | the tree you staged is what that server serves |
| neither | refused (exit 2) | nothing — so the script will not pretend |

A `--port` run says `local only: the public site was not changed` in its output,
so a rehearsal can never be mistaken for a deploy.

### Where the markers come from

A marker is derived from the staged tree, so the check answers the question that
matters — *is the page being served the tree I just staged?* — without anyone
maintaining a copy of the copy:

| Route | Marker |
|---|---|
| HTML page | the `<title>` text of the staged file |
| `sitemap*.xml` | `<urlset` |
| `robots.txt` | `User-agent` |

For a specific string (a headline, a release tag) pin it instead:

```bash
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --pages-upload --expect '/=2.1.4'
```

The check sends `Cache-Control: no-cache` and a unique `?v=<stamp>` query so an
edge cache cannot answer with the previous version, and retries (`--retries 3`,
`--retry-delay 5`) cover the seconds a Pages deployment takes to go live.

### Dry run

`--dry-run` runs steps 1–3 and prints the renames and the publish it would
perform, then stops. It changes nothing outside a temporary directory: no backup
is made, the source copy is not touched, nothing is uploaded.

## Cloudflare Pages credentials

`wrangler` reads `CLOUDFLARE_API_TOKEN` from the environment. The script reads a
root-owned file (default `/root/.cloudflare-pages.env`, override with
`DIRGHA_PAGES_ENV_FILE`) into its own shell, stripping the `\r` that a
Windows-edited file carries, and never echoes any value. Missing file or missing
token is a hard failure before anything is uploaded. The file needs:

```
CLOUDFLARE_API_TOKEN=...        # Pages:Edit for the account
CLOUDFLARE_ACCOUNT_ID=...       # optional, wrangler can pick it up from the token
```

`wrangler` is resolved in this order: `WRANGLER_CMD` if set (a command line),
then `wrangler` on `PATH`, then a cached `wrangler` under `/root/.npm/_npx`,
then `npx --yes wrangler` (the first such run installs it). Project and branch
default to `dirgha-ai` and `main`; override with `DIRGHA_PAGES_PROJECT` and
`DIRGHA_PAGES_BRANCH`.

## Rollback

A rollback restores the **source copy**. It reaches the public site only with
`--pages-upload`, because the public site is a Pages deployment:

```bash
# public rollback: restore the tree and publish it again
deploy/site/deploy.sh --rollback /var/www/dirgha-web.prev-20261223T101500Z --pages-upload

# local check first: restore, verify a local server, publish nothing
deploy/site/deploy.sh --rollback /var/www/dirgha-web.prev-20261223T101500Z --port 8080
```

The deploy prints the exact command at the end. A rollback keeps the tree it
replaced at `<target>.replaced-<UTC stamp>` and consumes the backup directory it
restored: after it runs, that backup no longer exists.

A failed verification rolls back by itself, so the ordinary recovery is "read the
failure, fix the release, deploy again". Manual rollback is for a deploy that
passed verification but was wrong anyway, or for going further back than the
immediately previous tree.

### Rollback drill

Run this on a rehearsal tree with a stub uploader, never on the live site, after
changing the script:

```bash
export T=/root/site-drill
rm -rf $T && mkdir -p $T/live/about $T/new/about
printf '<title>drill one</title>\n'        > $T/live/index.html
printf '<title>drill one about</title>\n'  > $T/live/about/index.html
printf '<title>drill two</title>\n'        > $T/new/index.html
printf '<title>drill two about</title>\n'  > $T/new/about/index.html
for d in live new; do
  printf '<urlset/>\n'     > $T/$d/sitemap.xml
  printf 'User-agent: *\n' > $T/$d/robots.txt
done
tar czf $T/two.tgz -C $T/new .
( cd $T && sha256sum two.tgz > two.tgz.sha256 )

python3 -m http.server 8080 --bind 127.0.0.1 --directory $T/live &
deploy/site/deploy.sh $T/two.tgz --target $T/live --port 8080   # expect 4/4 OK
deploy/site/deploy.sh --rollback $T/live.prev-<stamp> --target $T/live --port 8080
```

The second command prints the timestamped backup path it made; use that path in
the third. Both runs must end with `4/4 routes served the staged markers`.

To rehearse the publish path without touching production, point `WRANGLER_CMD` at
a stub that records its arguments and exits 0 — the script then treats it as a
successful upload and goes on to verify:

```bash
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> /tmp/wrangler-called\n' > /tmp/wrangler-stub
chmod +x /tmp/wrangler-stub
printf 'CLOUDFLARE_API_TOKEN=stub\n' > /tmp/pages.env
WRANGLER_CMD=/tmp/wrangler-stub DIRGHA_PAGES_ENV_FILE=/tmp/pages.env \
  deploy/site/deploy.sh $T/two.tgz --target $T/live --pages-upload --port 8080
```

## Permissions

The tree on the host has been `777` (from the tarball's own modes and a permissive
umask) — world-writable files under a web root. The script sets directories to
`755` and files to `644` on the staged tree before the swap, so every deployed
tree lands consistent. Run it as root (or as the owner of the target and its
parent); the swap needs write permission on the target's parent directory, not on
the target itself.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | published and verified, or `--rollback` restored a tree and verified it, or the sidecar was written |
| 1 | refused the tarball, failed a check, failed the upload, or verification failed and the previous tree is live again (an automatic rollback still exits 1) |
| 2 | usage error, including a run that would neither publish nor verify |

## What this does not do

- No build and no upload of the tarball to the host: the tarball must already
  exist, as `dirgha-web-<version>.tgz`, with its `.sha256` next to it.
- No Cloudflare Pages *project* management: the project `dirgha-ai` and its
  custom domain are set up in the dashboard, not here.
- No cache purge beyond the cache-busting query the check uses.
- No pruning of `*.prev-*` / `*.rejected-*` / `*.replaced-*` directories.
- No web-server reload. The source copy keeps its path, so Caddy needs nothing;
  if a config caches file descriptors (nginx `open_file_cache`), reload it.
