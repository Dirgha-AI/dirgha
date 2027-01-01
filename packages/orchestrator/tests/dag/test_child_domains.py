"""DAG-F03: focused tests do not assert production authentication or capacity."""
import os, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

_HERE = Path(__file__).resolve()
sys.path.insert(0, str(_HERE.parents[2] / "src"))
from dag_ctl.child_graph import BUDGET_KEYS, Budget, ChildCard, PathGrant, child_request
from dag_ctl.db import DagError
from dag_ctl.domain_registry import DomainRegistry, Scope

ROOT = {"org_id": "org-a", "tenant_id": "tenant-a", "repo_id": "repo-a", "root_dag_id": "root-a"}
OTHER = {**ROOT, "org_id": "org-b", "tenant_id": "tenant-b"}
BUDGET = {"tokens": 1000, "cost_micros": 100, "storage_bytes": 4096, "effects": 5}
MIGRATION = _HERE.parents[3] / "control-plane/migrations/pg/0101_tenant_partitions.sql"
DOMAIN_COLUMNS = "org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_domain_id,parent_version,depth,manifest_sha256,tokens_limit,cost_micros_limit,storage_bytes_limit,effects_limit,tokens_available,cost_micros_available,storage_bytes_available,effects_available"

def card(**changes):
    value = dict(parent_domain_id="root-a", expected_parent_version=1, budget=Budget(tokens=70, cost_micros=30, storage_bytes=64, effects=1),
                 read_paths=(PathGrant("repo-a", "src/"),), write_paths=())
    return ChildCard(**{**value, **changes})

def registry(conn, scope=ROOT): return DomainRegistry(conn, Scope(**scope))

def _scope(conn, scope): conn.execute("SELECT " + ",".join(f"set_config('app.{key}',%s,false)" for key in scope), tuple(scope.values()))

def test_compile_normalizes_paths_and_binds_manifest():
    req = child_request(card(read_paths=(PathGrant("repo-a", "./src/"),)))
    assert req.domain_id.startswith("child-") and req.idempotency_key.startswith("sha256:")
    assert child_request(card()) == req and req.body["read_paths"][0]["path"] == "src/"
    for value in ("../etc/", "/etc/", "a\\..\\b", "src/../outside/"):
        with pytest.raises(DagError) as error:
            PathGrant("repo-a", value)
        assert error.value.code == "invalid_path"
    with pytest.raises(DagError) as error:
        Budget(tokens=True)
    assert error.value.code == "invalid_budget"
    duplicate = (PathGrant("repo-a", "src"),) * 2
    with pytest.raises(DagError) as error:
        child_request(card(read_paths=duplicate, write_paths=()))
    assert error.value.code == "duplicate_path"

def test_budget_paths_nested_children_and_replay(pg_env):
    conn, reg = pg_env.conn, registry(pg_env.conn)
    reg.install_root(BUDGET, (PathGrant("repo-a", "src/"), PathGrant("repo-a", "docs/README.md")))
    assert reg.install_root(BUDGET, (PathGrant("repo-a", "src/"), PathGrant("repo-a", "docs/README.md"))).available["tokens"] == 1000
    conn.commit()
    with pytest.raises(Exception, match="idempotency_conflict"):
        reg.install_root({**BUDGET, "tokens": 999}, (PathGrant("repo-a", "src/"), PathGrant("repo-a", "docs/README.md")))
    conn.rollback()
    first = reg.create_child(card())
    conn.commit()
    assert first.depth == 1 and first.version == 1 and first.paths == (PathGrant("repo-a", "src/"),); conn.commit()
    assert reg.create_child(card()).domain_id == first.domain_id and first.budget.tokens == 70 and reg.create_child(card(budget=Budget(tokens=69), read_paths=(), write_paths=())).domain_id != first.domain_id
    conn.commit()
    for requested, error in [
        (card(budget=Budget(tokens=1001)), "blocked_budget"),
        (card(parent_domain_id=first.domain_id, budget=Budget(tokens=71)), "blocked_budget"),
        (card(read_paths=(PathGrant("repo-a", "src-secret/"),), write_paths=()), "read_path_expansion"),
        (card(read_paths=(PathGrant("repo-b", "src/"),), write_paths=()), "read_path_expansion"),
        (card(write_paths=(PathGrant("repo-a", "elsewhere/"),)), "write_path_expansion"),
        (card(parent_domain_id=first.domain_id, write_paths=(PathGrant("repo-a", "src/feature/file.py"),)), "write_path_expansion"),
        (card(expected_parent_version=2), "stale_parent_version"),
        (card(parent_domain_id="missing"), "parent_not_found"),
    ]:
        with pytest.raises(DagError, match=error):
            reg.create_child(requested)
        conn.rollback()
    assert reg.domain("root-a").available["tokens"] == 861
    nested = card(parent_domain_id=first.domain_id, budget=Budget(tokens=70), read_paths=(PathGrant("repo-a", "src/feature/"),), write_paths=())
    assert reg.create_child(nested).depth == 2
    conn.commit()
    with pytest.raises(DagError, match="blocked_budget"): reg.create_child(card(parent_domain_id=first.domain_id, budget=Budget(tokens=1)))
    conn.rollback(); assert (reg.domain("root-a").available["tokens"], reg.domain(first.domain_id).available["tokens"]) == (791, 0)

def test_sql_and_typed_paths_match(pg_env):
    reg = registry(pg_env.conn)
    for value in (".", "./", "src/./feature/"): assert pg_env.conn.execute("SELECT dag_tenant.path(%s)", (value,)).fetchone()[0] == PathGrant("repo-a", value).path
    for value in ("src/../outside/", "src/.."):
        assert pytest.raises(DagError, PathGrant, "repo-a", value).value.code == "invalid_path"
        with pytest.raises(Exception, match="invalid_path"):
            pg_env.conn.execute("SELECT dag_tenant.path(%s)", (value,))
        pg_env.conn.rollback(); _scope(pg_env.conn, ROOT)
    reg.install_root(BUDGET, (PathGrant("repo-a", "./"),))
    paths = (PathGrant("repo-a", "./src/"), PathGrant("repo-a", "src/feature/"))
    assert reg.create_child(card(read_paths=paths[:1], write_paths=paths[1:])).paths == paths

def test_direct_writes_cannot_expand_contracts(pg_env):
    conn, reg = pg_env.conn, registry(pg_env.conn)
    reg.install_root(BUDGET, (PathGrant("repo-a", "src/"), PathGrant("repo-a", "docs/README.md")))
    conn.commit()
    fake = "INSERT INTO dag_tenant.domains(" + DOMAIN_COLUMNS + ") VALUES ('org-a','tenant-a','repo-a','root-a','stolen','root-a',1,1,%s,1001,0,0,0,1001,0,0,0)"
    with pytest.raises(Exception, match="blocked_budget"):
        conn.execute(fake, ("0" * 64,))
    conn.rollback()
    with pytest.raises(Exception, match="domain_contract_immutable"):
        conn.execute("UPDATE dag_tenant.domains SET tokens_limit=tokens_limit+1")
    conn.rollback()
    forged = card(budget=Budget(tokens=20))
    request = child_request(forged)
    with pytest.raises(Exception, match="blocked_budget"):
        reg.create_child(card(budget=Budget(tokens=1001)))
    conn.rollback()
    h = request.manifest_digest[7:]
    budget = forged.budget.as_dict()
    amounts = tuple(budget[k] for _ in range(2) for k in BUDGET_KEYS)
    conn.execute("INSERT INTO dag_tenant.domains(" + DOMAIN_COLUMNS + ") SELECT org_id,tenant_id,repo_id,root_dag_id,%s,root_dag_id,1,1,%s," + ",".join(["%s"] * 8) + " FROM dag_tenant.roots", (request.domain_id, h, *amounts))
    conn.execute("INSERT INTO dag_tenant.child_edges SELECT org_id,tenant_id,repo_id,root_dag_id,%s,root_dag_id,1,%s,%s FROM dag_tenant.roots", (request.manifest_digest, request.domain_id, h))
    conn.execute("INSERT INTO dag_tenant.domain_paths SELECT org_id,tenant_id,repo_id,root_dag_id,%s,'read',0,'repo-a','src/' FROM dag_tenant.roots", (request.domain_id,))
    with pytest.raises(Exception, match="budget_without_parent_debit"):
        conn.commit()
    assert conn.execute("SELECT tokens_available FROM dag_tenant.domains WHERE domain_id='root-a'").fetchone()[0] == 1000
    conn.rollback()
    child = reg.create_child(card())
    conn.commit()
    for path in ("src/other/", "../etc", "docs/README.md"):
        with pytest.raises(Exception):
            conn.execute("INSERT INTO dag_tenant.domain_paths VALUES ('org-a','tenant-a','repo-a','root-a',%s,'read',99,'repo-a',%s)", (child.domain_id, path))
            conn.commit()
        conn.rollback()
    _scope(conn, ROOT)
    assert conn.execute("SELECT COUNT(*) FROM dag_tenant.domain_paths WHERE domain_id=%s", (child.domain_id,)).fetchone()[0] == 1
    for path in ("secret/", "../etc"):
        with pytest.raises(Exception):
            conn.execute("INSERT INTO dag_tenant.domain_paths VALUES ('org-a','tenant-a','repo-a','root-a','root-a','read',99,'repo-a',%s)", (path,))
            conn.commit()
        conn.rollback()

def test_forced_rls_rejects_cross_tenant_reads_and_writes(pg_env):
    registry(pg_env.conn).install_root(BUDGET, (PathGrant("repo-a", "src/"),))
    expected = registry(pg_env.conn).create_child(card())
    _scope(pg_env.conn, OTHER)
    registry(pg_env.conn, OTHER).install_root(BUDGET, (PathGrant("repo-a", "."),))
    # Bypassing RLS must not expose a duplicate local ID or paths from another scope.
    other = registry(pg_env.conn, OTHER).create_child(card())
    assert other.domain_id == expected.domain_id and other.scope == Scope(**OTHER) and other.paths == expected.paths
    pg_env.conn.commit()
    conn = pg_env.tenant
    assert conn.execute("SELECT current_user='postgres',session_user='postgres',NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname=current_user)").fetchone() == (False, False, True)
    assert conn.execute("SELECT COUNT(*) FROM dag_tenant.domains").fetchone()[0] == 2
    _scope(conn, OTHER)
    assert conn.execute("SELECT COUNT(*) FROM dag_tenant.domains").fetchone()[0] == 2
    # Same logical domain/root ID is permitted only under a distinct full scope.
    assert registry(conn, OTHER).create_child(card()) == other
    conn.commit()
    _scope(conn, ROOT)
    sql = ("INSERT INTO dag_tenant.roots VALUES ('org-b','tenant-b','repo-a','rogue',256,16,%s,%s)", ('sha256:' + '0' * 64, '0' * 64))
    with pytest.raises(Exception, match="permission denied"):
        conn.execute(*sql)
    conn.rollback()
    # Only this probe receives table INSERT: a privilege failure is not RLS evidence.
    pg_env.conn.execute("GRANT INSERT ON TABLE dag_tenant.roots TO " + pg_env.role)
    pg_env.conn.commit()
    conn.rollback()  # Access-rule changes must be visible to a fresh transaction.
    _scope(conn, ROOT)
    with pytest.raises(Exception, match="row-level security"):
        conn.execute(*sql)
    conn.rollback()
    pg_env.conn.execute("REVOKE INSERT ON TABLE dag_tenant.roots FROM " + pg_env.role)
    pg_env.conn.commit()
    _scope(conn, ROOT)  # The rejected-write rollback restored the prior session scope.
    rows = conn.execute("SELECT org_id,tenant_id,domain_id FROM dag_tenant.domains ORDER BY domain_id").fetchall()
    assert len(rows) == 2 and all(row[:2] == ("org-a", "tenant-a") for row in rows)
    assert any(row[2] == expected.domain_id for row in rows)
    with pytest.raises(DagError) as error:
        registry(conn, OTHER).create_child(card())
    assert error.value.code == "tenant_context_mismatch"
    conn.rollback()

def test_concurrent_carvings_are_atomic_root_debits(pg_env):
    registry(pg_env.conn).install_root(BUDGET, (PathGrant("repo-a", "src/"),))
    pg_env.conn.commit()
    import threading
    import psycopg
    gate = threading.Barrier(2)
    def attempt(request):
        with psycopg.connect(pg_env.dsn, user=pg_env.role, password=pg_env.password, autocommit=True) as conn:
            pg_env.set_role(conn)
            _scope(conn, ROOT)
            gate.wait()
            try:
                return registry(conn).create_child(request).domain_id
            except DagError as exc:
                return exc.code
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(attempt, (card(budget=Budget(tokens=600)), card(budget=Budget(tokens=500)))))
    assert sum(value == "blocked_budget" for value in results) == 1 and sum(value.startswith("child-") for value in results) == 1, results
    available = registry(pg_env.conn).domain("root-a").available["tokens"]
    assert available in (400, 500), (results, available)
    repeated = card()
    with ThreadPoolExecutor(max_workers=2) as pool:
        replays = list(pool.map(attempt, (repeated, repeated)))
    assert len(set(replays)) == 1 and replays[0].startswith("child-")
    assert registry(pg_env.conn).domain("root-a").available["tokens"] == available - repeated.budget.tokens
    before = registry(pg_env.conn).domain("root-a").available["tokens"]
    parents = [registry(pg_env.conn).create_child(card(budget=Budget(tokens=50), read_paths=(PathGrant("repo-a", f"src/{name}/"),))).domain_id for name in "ab"]
    pg_env.conn.commit()
    requests = [card(parent_domain_id=parent, budget=Budget(tokens=50), read_paths=(PathGrant("repo-a", f"src/{name}/child/"),)) for parent, name in zip(parents, "ab")]
    with ThreadPoolExecutor(max_workers=2) as pool: nested = list(pool.map(attempt, requests))
    assert all(value.startswith("child-") and registry(pg_env.conn).domain(value).depth == 2 for value in nested)
    assert registry(pg_env.conn).domain("root-a").available["tokens"] == before - 200
    assert all(registry(pg_env.conn).domain(parent).available["tokens"] == 0 for parent in parents)

def test_migration_shape_rollback_and_replay_preserve_history(pg_env):
    reg = registry(pg_env.conn)
    reg.install_root(BUDGET, (PathGrant("repo-a", "src/"),))
    original = reg.create_child(card())
    pg_env.conn.commit()
    before = pg_env.conn.execute("SELECT domain_id,parent_domain_id,depth,manifest_sha256 FROM dag_tenant.domains ORDER BY domain_id").fetchall()
    shape = pg_env.conn.execute("""SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,(SELECT count(*) FROM pg_inherits WHERE inhparent=c.oid),
      (SELECT array_agg(a.attname ORDER BY k.n) FROM pg_constraint pk JOIN LATERAL unnest(pk.conkey) WITH ORDINALITY k(attnum,n) ON true
       JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum WHERE pk.conrelid=c.oid AND pk.contype='p')
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='dag_tenant' AND c.relkind='p' ORDER BY c.relname""").fetchall()
    assert len(shape) == 4
    assert pg_env.conn.execute("SELECT count(*)=16,bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE nspname='dag_tenant' AND relkind='r'").fetchone() == (True, True)
    for row in shape: assert row[1:4] == (True, True, 4) and row[4][:4] == ["org_id", "tenant_id", "repo_id", "root_dag_id"]
    with pytest.raises(Exception, match="already exists"):
        pg_env.conn.execute(MIGRATION.read_text())
    pg_env.conn.rollback()
    assert pg_env.conn.execute("SELECT domain_id,parent_domain_id,depth,manifest_sha256 FROM dag_tenant.domains ORDER BY domain_id").fetchall() == before
    assert reg.domain(original.domain_id).depth == 1

@pytest.fixture()
def pg_env():
    dsn = os.environ.get("DAG_TEST_POSTGRES_URL")
    if not dsn:
        pytest.skip("real PostgreSQL integration requires DAG_TEST_POSTGRES_URL")
    psycopg = pytest.importorskip("psycopg")
    from psycopg import sql
    from psycopg.conninfo import make_conninfo
    name, role, password = ("dag_f03_" + uuid4().hex for _ in range(3))
    test_dsn = make_conninfo(dsn, dbname=name)
    admin = psycopg.connect(dsn, autocommit=True)
    conn = tenant = None
    admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        conn = psycopg.connect(test_dsn)
        conn.execute(MIGRATION.read_text())
        conn.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS").format(sql.Identifier(role), sql.Literal(password)))
        conn.execute(sql.SQL("GRANT USAGE ON SCHEMA dag_tenant TO {}").format(sql.Identifier(role)))
        for table in ("roots", "domains", "domain_paths", "child_edges"): conn.execute(sql.SQL("GRANT SELECT ON TABLE dag_tenant.{} TO {}").format(sql.Identifier(table), sql.Identifier(role)))
        for function in ("register_root", "register_child"): conn.execute(sql.SQL("GRANT EXECUTE ON FUNCTION dag_tenant.{}(jsonb) TO {}").format(sql.Identifier(function), sql.Identifier(role)))
        conn.commit()  # Make the cluster role visible to the separate restricted connection.
        tenant = psycopg.connect(test_dsn, user=role, password=password)
        def set_role(connection):
            connection.execute(sql.SQL("SET ROLE {}").format(sql.Identifier(role)))
        set_role(tenant)
        _scope(conn, ROOT)
        _scope(tenant, ROOT)
        yield SimpleNamespace(conn=conn, tenant=tenant, dsn=test_dsn, role=role, password=password, set_role=set_role)
    finally:
        for connection in filter(None, (tenant, conn)): connection.close()
        admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))
        admin.execute(sql.SQL("DROP ROLE IF EXISTS {}").format(sql.Identifier(role)))
        admin.close()
