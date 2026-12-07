import io
import json

import pytest

from app_server import AppServer, ArtifactStore, MemoryStore, RpcError


def render(entry):
    # Mirrors renderEntry in src/context/memory.ts.
    lines = [
        "---",
        f"id: {entry['id']}",
        f"type: {entry['type']}",
        f"name: {entry['name']}",
        f"description: {entry['description']}",
        f"createdAt: {entry['createdAt']}",
        f"updatedAt: {entry['updatedAt']}",
        "---",
        "",
    ]
    return "\n".join(lines) + entry["body"]


def entry(entry_id, **overrides):
    base = {
        "id": entry_id,
        "type": "user",
        "name": entry_id,
        "description": "",
        "body": "",
        "createdAt": "2026-12-01T09:00:00Z",
        "updatedAt": "2026-12-01T09:00:00Z",
    }
    return {**base, **overrides}


def write(memory_dir, value, name=None):
    memory_dir.mkdir(parents=True, exist_ok=True)
    text = value if isinstance(value, str) else render(value)
    (memory_dir / (name or f"{value['id']}.md")).write_text(text, encoding="utf-8")


@pytest.fixture()
def memory_dir(tmp_path):
    return tmp_path / "memory"


@pytest.fixture()
def store(memory_dir):
    return MemoryStore(memory_dir)


@pytest.fixture()
def server(memory_dir, tmp_path):
    return AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        memory_dir=memory_dir,
    )


def test_list_returns_summaries_sorted_by_updated_at_desc(store, memory_dir):
    write(
        memory_dir,
        entry(
            "older",
            name="Older note",
            description="written first",
            updatedAt="2026-12-02T10:00:00Z",
            body="body that must not leak into the list",
        ),
    )
    write(
        memory_dir,
        entry(
            "newer",
            type="project",
            name="Newer note",
            description="written second",
            updatedAt="2026-12-03T10:00:00Z",
            body="nor this one",
        ),
    )
    listed = store.list()
    assert [e["id"] for e in listed] == ["newer", "older"]
    assert listed[0] == {
        "id": "newer",
        "type": "project",
        "name": "Newer note",
        "description": "written second",
        "createdAt": "2026-12-01T09:00:00Z",
        "updatedAt": "2026-12-03T10:00:00Z",
    }
    assert all("body" not in e for e in listed)


def test_list_skips_index_non_markdown_and_unparseable(store, memory_dir):
    write(memory_dir, entry("kept"))
    write(memory_dir, entry("index", name="Index"), name="MEMORY.md")
    (memory_dir / "index.db").write_bytes(b"not a note")
    (memory_dir / "notes.txt").write_text("plain text", encoding="utf-8")
    (memory_dir / "broken.md").write_text("# no frontmatter\n", encoding="utf-8")
    write(memory_dir, entry("bad id"), name="bad id.md")
    (memory_dir / "folder.md").mkdir()
    assert [e["id"] for e in store.list()] == ["kept"]


def test_list_missing_directory_is_empty(server):
    response = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "memory/list", "params": {}}
    )
    assert response["result"] == {"entries": []}


def test_read_returns_full_entry_with_body(store, memory_dir):
    write(
        memory_dir,
        entry(
            "prefers-dark",
            name="Prefers dark mode",
            description="Always use dark themes.",
            body="Use dark themes in every tool.",
            createdAt="2026-12-01T09:00:00Z",
            updatedAt="2026-12-03T10:00:00Z",
        ),
    )
    result = store.read("prefers-dark")
    assert result["truncated"] is False
    assert result["entry"] == {
        "id": "prefers-dark",
        "type": "user",
        "name": "Prefers dark mode",
        "description": "Always use dark themes.",
        "body": "Use dark themes in every tool.",
        "createdAt": "2026-12-01T09:00:00Z",
        "updatedAt": "2026-12-03T10:00:00Z",
    }


def test_read_truncates_body_at_cap(memory_dir):
    write(memory_dir, entry("long", body="1234567890"))
    result = MemoryStore(memory_dir, max_bytes=4).read("long")
    assert result["entry"]["body"] == "1234"
    assert result["truncated"] is True


def test_read_accepts_dots_dashes_and_underscores(store, memory_dir):
    write(memory_dir, entry("my.note-1_x", body="ok"))
    assert store.read("my.note-1_x")["entry"]["body"] == "ok"


@pytest.mark.parametrize(
    "bad_id", ["../secret", "..", "a/b", "a\\b", ".hidden", "", "a b", "a:b"]
)
def test_read_rejects_traversal_and_separator_ids(store, bad_id):
    with pytest.raises(RpcError) as caught:
        store.read(bad_id)
    assert caught.value.code == -32602


def test_read_rejects_non_string_id(store):
    with pytest.raises(RpcError):
        store.read(123)


def test_read_missing_or_unparseable_entry(store, memory_dir):
    with pytest.raises(RpcError) as caught:
        store.read("ghost")
    assert caught.value.code == -32602
    (memory_dir / "broken.md").parent.mkdir(parents=True, exist_ok=True)
    (memory_dir / "broken.md").write_text("# no frontmatter\n", encoding="utf-8")
    with pytest.raises(RpcError):
        store.read("broken")


def test_quoted_frontmatter_value_with_colon_parses(store, memory_dir):
    write(memory_dir, entry("quoted", name=json.dumps("a: b"), body="text"))
    assert store.read("quoted")["entry"]["name"] == "a: b"


def test_dispatch_roundtrip_and_neighbouring_errors(server, memory_dir):
    write(memory_dir, entry("note-1", name="Note one", body="hello"))
    listed = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "memory/list", "params": {}}
    )
    assert [e["id"] for e in listed["result"]["entries"]] == ["note-1"]

    read = server.handle_request(
        {"jsonrpc": "2.0", "id": 2, "method": "memory/read", "params": {"id": "note-1"}}
    )
    assert read["result"]["entry"]["body"] == "hello"
    assert read["result"]["truncated"] is False

    missing_id = server.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "memory/read", "params": {}}
    )
    assert missing_id["error"]["code"] == -32602

    traversal = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "memory/read",
            "params": {"id": "../../etc/passwd"},
        }
    )
    assert traversal["error"]["code"] == -32602


def test_dispatch_list_ignores_caller_supplied_path(server, memory_dir):
    write(memory_dir, entry("only-memory", body="x"))
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "memory/list",
            "params": {"path": "/etc", "directory": "../elsewhere"},
        }
    )
    assert [e["id"] for e in response["result"]["entries"]] == ["only-memory"]
