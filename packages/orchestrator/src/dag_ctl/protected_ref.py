import os, re, subprocess
from .db import fail
COMMIT_RE, TRAIN_BRANCH_RE = re.compile(r"^[0-9a-f]{40}$"), re.compile(r"^train/batch-\d+$")
def _git(args, *, env=None, check=True):
    proc = subprocess.run(["git", *args], capture_output=True, text=True, env=env)
    if check and proc.returncode != 0: fail("git_failed", f"git {' '.join(args[:3])} failed", stderr=(proc.stderr or proc.stdout)[-400:])
    return proc
def resolve(git_dir, rev):
    proc = _git(["-C", str(git_dir), "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}"], check=False); sha = proc.stdout.strip()
    if proc.returncode != 0 or not COMMIT_RE.match(sha): fail("unknown_revision", f"{rev} is not a commit in {git_dir}", rev=str(rev))
    return sha
def tree_of(git_dir, commit): return _git(["-C", str(git_dir), "rev-parse", f"{resolve(git_dir, commit)}^{{tree}}"]).stdout.strip()
def is_ancestor(git_dir, ancestor, descendant): return _git(["-C", str(git_dir), "merge-base", "--is-ancestor", ancestor, descendant], check=False).returncode == 0
def diff_summary(git_dir, base, head):
    base, head = resolve(git_dir, base), resolve(git_dir, head); g = ["-C", str(git_dir), "diff", "--no-ext-diff", "--no-textconv"]
    tokens = [t for t in _git([*g, "--name-status", "-z", f"{base}...{head}"]).stdout.split("\0") if t]; files, i = set(), 0
    while i < len(tokens):
        st = tokens[i]; i += 1
        if st.startswith(("R", "C")): files.update((tokens[i], tokens[i + 1])); i += 2
        elif st[0] in ("A", "M", "D", "T"): files.add(tokens[i]); i += 1
        else: fail("non_diffable", f"diff entry status {st!r} is not diffable")
    parts = [p.split("\t") for p in _git([*g, "--numstat", "-z", f"{base}...{head}"]).stdout.split("\0")]
    if any(len(f) == 3 and "-" in (f[0], f[1]) for f in parts): fail("binary_diff", "binary diff is not diffable by the rail")
    return {"files": sorted(files), "loc": sum(int(f[0]) + int(f[1]) for f in parts if len(f) == 3)}
def verify_candidate(git_dir, base, head, *, max_files=15, lt_lines=800):
    s = diff_summary(git_dir, base, head)
    if not s["files"]: fail("empty_diff", f"{head} has no diff against {base}", head=head)
    if len(s["files"]) > max_files: fail("file_limit_exceeded", f"candidate changes {len(s['files'])} files (limit {max_files})", head=head)
    if s["loc"] >= lt_lines: fail("line_limit_exceeded", f"candidate changes {s['loc']} lines (limit <{lt_lines})", head=head)
    return s
def integrate(git_dir, *, base, heads, branch, car_id, created_ms=0):
    if not isinstance(branch, str) or not TRAIN_BRANCH_RE.match(branch): fail("invalid_train_branch", "train branch must match train/batch-N", branch=branch)
    base, resolved = resolve(git_dir, base), [resolve(git_dir, h) for h in heads]
    if len(set(resolved)) != len(resolved): fail("duplicate_member", "car members must have distinct exact heads")
    stamp = f"{int(created_ms) // 1000} +0000"; env = {**os.environ, "GIT_AUTHOR_NAME": "Dirgha Rail", "GIT_AUTHOR_EMAIL": "rail@dirgha.invalid", "GIT_COMMITTER_NAME": "Dirgha Rail", "GIT_COMMITTER_EMAIL": "rail@dirgha.invalid", "GIT_AUTHOR_DATE": stamp, "GIT_COMMITTER_DATE": stamp}; cur = base
    for index, head in enumerate(resolved, 1):
        proc = _git(["-C", str(git_dir), "merge-tree", "--write-tree", "--messages", cur, head], env=env, check=False)
        if proc.returncode != 0: fail("integration_conflict", f"member {index} ({head[:12]}) does not merge cleanly", head=head, ordinal=index)
        if not COMMIT_RE.match(tree := (proc.stdout.splitlines()[0].strip() if proc.stdout else "")): fail("integration_failed", "merge-tree did not yield a tree", head=head)
        cur = _git(["-C", str(git_dir), "commit-tree", tree, "-p", cur, "-p", head, "-m", f"train(batch): integrate {head[:12]} ({index}/{len(resolved)}) for {car_id}"], env=env).stdout.strip()
    if tree_of(git_dir, cur) == tree_of(git_dir, base): fail("empty_integration", "integrated tree has no diff against base")
    _git(["-C", str(git_dir), "update-ref", f"refs/heads/{branch}", cur]); return {"commit": cur, "tree": tree_of(git_dir, cur), "branch": branch, "base": base, "heads": resolved}
def ls_remote(git_dir, remote, ref):
    proc = _git(["-C", str(git_dir), "ls-remote", str(remote), ref], check=False)
    if proc.returncode != 0: fail("remote_unreachable", f"cannot read {ref} from {remote}")
    hits = [l.split("\t")[0] for l in proc.stdout.splitlines() if l.partition("\t")[2] == ref and COMMIT_RE.match(l.split("\t")[0])]
    return hits[0] if hits else None
def push_branch(git_dir, remote, branch, commit):
    commit, ref = resolve(git_dir, commit), f"refs/heads/{branch}"
    if ls_remote(git_dir, remote, ref) == commit: return {"branch": branch, "commit": commit, "replayed": True}
    proc = _git(["-C", str(git_dir), "push", str(remote), f"{commit}:{ref}"], check=False)
    if proc.returncode != 0: fail("push_rejected", f"push of {branch} was rejected", branch=branch)
    if ls_remote(git_dir, remote, ref) != commit: fail("push_readback_mismatch", f"{ref} did not land at {commit}", branch=branch)
    return {"branch": branch, "commit": commit, "replayed": False}
def cas_fast_forward(git_dir, *, remote, branch, expected_old, new_commit):
    new_commit, ref = resolve(git_dir, new_commit), f"refs/heads/{branch}"; current = ls_remote(git_dir, remote, ref)
    if current != expected_old: fail("expected_old_main_mismatch", f"{branch} is {current}, expected old {expected_old}; rebuild instead of forcing", branch=branch, expected_old=expected_old, current=current)
    if not is_ancestor(git_dir, expected_old, new_commit): fail("non_fast_forward", f"{new_commit} does not descend from {expected_old}")
    proc = _git(["-C", str(git_dir), "push", f"--force-with-lease={ref}:{expected_old}", str(remote), f"{new_commit}:{ref}"], check=False)
    if proc.returncode != 0: fail("cas_push_rejected", f"CAS push to {branch} was rejected", branch=branch)
    if ls_remote(git_dir, remote, ref) != new_commit: fail("cas_readback_mismatch", f"{ref} did not land at {new_commit} after CAS push")
    return {"branch": branch, "old": expected_old, "new": new_commit, "fast_forward": True}
