# Deploying the site (dirgha.ai)

`deploy.sh` replaces the manual tarball-and-`extract` procedure with one command
that refuses a bad artifact, keeps a timestamped backup and checks what is
actually served. The site tree is static: `dirgha.ai` is served straight from
`/var/www/dirgha-web`, so a deploy is a directory swap and needs no build step on
the host.

Every deploy so far has been by hand. This script is the same procedure with the
checks the manual version skipped.

## What a deploy does

1. **Verify the tarball.** `sha256sum` against `<tarball>.sha256` when the sidecar
   is present, and refuse any archive member that is absolute or climbs out with
   `..`.
2. **Stage.** Extract into a temporary directory on the same filesystem as the
   target and check that the tree has a non-empty `index.html`, a non-empty
   `sitemap.xml` and a `<title>` the verification step can look for.
3. **Normalise permissions.** Directories `755`, files `644` — see the
   permissions note below.
4. **Swap.** `mv` the live tree to `<target>.prev-<UTC stamp>` and `mv` the staged
   tree to the live path. Two renames, never a partial in-place write: a request
   either sees the whole old tree or the whole new one.
5. **Verify.** Request each route and require HTTP 200 plus a marker string taken
   from the tree that was just staged. Against `https://dirgha.ai` by default, or
   `http://127.0.0.1:<port>` with `--port`.
6. **Roll back on failure.** If any route fails, the new tree is moved aside to
   `<target>.rejected-<UTC stamp>`, the backup is renamed back into place and the
   restored tree is verified again. The script exits non-zero either way.

Nothing is deleted. Old backups stay until someone removes them by hand, which is
deliberate: disk is cheaper than an unrollbackable deploy.

## Usage

```bash
# plan only: verify and stage the tarball, print what would change
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --dry-run

# deploy and verify against the public site
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz

# deploy and verify against a local server on the host (no CDN in the way)
python3 -m http.server 8080 --bind 127.0.0.1 --directory /var/www/dirgha-web &
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --port 8080
```

Options: `--target <dir>` (default `/var/www/dirgha-web`), `--base-url <url>`
(default `https://dirgha.ai`), `--expect '<path>=<text>'` to pin a marker for a
route (repeatable), `--retries` / `--retry-delay` / `--timeout` for the HTTP
check.

The default route set is `/`, `/about/`, `/sitemap.xml` and `/robots.txt`. A
route that is not in the release is reported as skipped; a route that is present
but returns a non-200, or 200 without the expected marker, fails the deploy.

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
deploy/site/deploy.sh /root/dirgha-web-0.1.25.tgz --expect '/=2.1.4'
```

The check sends `Cache-Control: no-cache` and a unique `?v=<stamp>` query so a
CDN edge cannot answer with the previous version.

### Dry run

`--dry-run` runs steps 1–3 and prints the two renames it would perform, then
stops. It changes nothing outside a temporary directory: no backup is made and
the live tree is not touched. Use it on every tarball before the real run, and
after changing anything in this script.

## Rollback

The deploy prints the undo command at the end:

```bash
deploy/site/deploy.sh --rollback /var/www/dirgha-web.prev-20261223T101500Z
```

That restores exactly that backup, verifies the restored routes, and keeps the
tree it replaced at `<target>.replaced-<UTC stamp>`. Add `--target` when the
target is not the default, and `--port`/`--base-url` to verify somewhere other
than the public site. A rollback consumes the backup directory: after it runs,
the backup no longer exists and the tree that was live is at `.replaced-*`.

A failed verification rolls back by itself, so the ordinary recovery is "read the
failure, fix the release, deploy again". Manual rollback is for a deploy that
passed verification but was wrong anyway, or for going further back than the
immediately previous tree.

### Rollback drill

Run this on a rehearsal tree, not on the live site, after changing the script:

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
| 0 | deployed and verified, or `--rollback` restored a tree and verified it |
| 1 | refused the tarball, failed a check, or verification failed and the previous tree is live again (automatic rollback still exits 1) |
| 2 | usage error |

## What this does not do

- No build and no upload: the tarball must already exist, as
  `dirgha-web-<version>.tgz`, with `.sha256` next to it when it is published.
- No pristine/cache purge. A CDN in front of `dirgha.ai` may keep serving the old
  page past the swap; the verification's cache-busting query is what makes that
  visible instead of silent.
- No pruning of `*.prev-*` / `*.rejected-*` / `*.replaced-*` directories.
- No web-server reload. The live path keeps its name, so a server that resolves
  the path per request needs nothing; if the server caches file descriptors
  (nginx `open_file_cache`), reload it after the swap.
