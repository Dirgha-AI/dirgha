import json

import pytest

from app_server import AppServer, ArtifactStore, PluginCatalog, RpcError
from app_server.workflow import WorkflowRunner


@pytest.fixture()
def plugins_dir(tmp_path):
    root = tmp_path / "plugins"
    (root / "sim-pack").mkdir(parents=True)
    (root / "sim-pack" / "plugin.toml").write_text(
        '[plugin]\nname = "sim-pack"\nversion = "1.0.0"\n'
        'triggers = ["cmd:sim"]\n\n'
        "[skills]\nassembled = [\"sim-basic\"]\n\n"
        "[safety_mapping]\ns0_read_only = [\"dirgha_sim_observe\"]\n"
        "s1_simulation = [\"dirgha_sim_step\"]\n",
        "utf-8",
    )
    broken = root / "broken-pack"
    broken.mkdir()
    (broken / "plugin.toml").write_text("not [valid toml", "utf-8")
    return root


@pytest.fixture()
def catalog(plugins_dir, tmp_path):
    return PluginCatalog(plugins_dir, state_path=tmp_path / "state.json")


@pytest.fixture()
def server(catalog, tmp_path):
    return AppServer(None, plugins=catalog)


def test_list_describes_manifests(catalog):
    result = catalog.list()
    by_id = {p["id"]: p for p in result["plugins"]}
    assert by_id["sim-pack"]["status"] == "active"
    assert by_id["sim-pack"]["version"] == "1.0.0"
    assert by_id["sim-pack"]["manifestRevision"]
    assert by_id["sim-pack"]["components"][0]["kind"] == "skills"
    assert by_id["sim-pack"]["components"][0]["itemCount"] == 1
    assert by_id["broken-pack"]["status"] == "invalid"
    assert by_id["broken-pack"]["error"]


def test_set_enabled_persists_and_flips_status(catalog, tmp_path):
    catalog.set_enabled("sim-pack", False)
    listed = {p["id"]: p for p in catalog.list()["plugins"]}
    assert listed["sim-pack"]["status"] == "disabled"
    # a fresh catalog reads the same state file
    again = PluginCatalog(catalog.root, state_path=catalog.state_path)
    again_listed = {p["id"]: p for p in again.list()["plugins"]}
    assert again_listed["sim-pack"]["enabled"] is False
    assert json.loads(catalog.state_path.read_text())["disabled"] == ["sim-pack"]


def test_add_links_external_directory(catalog, plugins_dir, tmp_path):
    external = tmp_path / "external-pack"
    external.mkdir()
    (external / "plugin.toml").write_text(
        '[plugin]\nname = "external-pack"\ndescription = "linked"\n', "utf-8"
    )
    result = catalog.add(str(external))
    added = {p["id"]: p for p in result["plugins"]}["external-pack"]
    assert added["deletable"] is True
    assert added["path"] == str(external)
    built_in = {p["id"]: p for p in result["plugins"]}["sim-pack"]
    assert built_in["deletable"] is False


def test_add_requires_manifest(catalog, tmp_path):
    with pytest.raises(RpcError):
        catalog.add(str(tmp_path / "empty"))


def test_remove_only_linked(catalog, tmp_path):
    external = tmp_path / "removable"
    external.mkdir()
    (external / "plugin.toml").write_text('[plugin]\nname = "removable"\n', "utf-8")
    catalog.add(str(external))
    catalog.remove("removable")
    assert "removable" not in {p["id"] for p in catalog.list()["plugins"]}
    with pytest.raises(RpcError, match="cannot be removed"):
        catalog.remove("sim-pack")
    with pytest.raises(RpcError, match="unknown plugin"):
        catalog.remove("ghost")


def test_gateway_authorizes_declared_actions_only(catalog):
    catalog.authorize("sim-pack", "cmd:sim")
    catalog.authorize("sim-pack", "dirgha_sim_step")
    with pytest.raises(RpcError, match="does not declare"):
        catalog.authorize("sim-pack", "dirgha_hardware_command")
    with pytest.raises(RpcError, match="unknown plugin"):
        catalog.authorize("ghost", "anything")


def test_gateway_blocks_disabled_plugin(catalog):
    catalog.set_enabled("sim-pack", False)
    with pytest.raises(RpcError, match="plugin disabled"):
        catalog.authorize("sim-pack", "cmd:sim")


def test_server_dispatches_plugin_methods(server, catalog):
    listed = server.handle_request({"jsonrpc": "2.0", "id": 1, "method": "plugins/list"})
    assert listed["result"]["plugins"][0]["id"] in {"sim-pack", "broken-pack"}
    disabled = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "plugins/set-enabled",
            "params": {"pluginId": "sim-pack", "enabled": False},
        }
    )
    assert disabled["result"]["plugins"][0]["id"] in {"sim-pack", "broken-pack"}
    flipped = {p["id"]: p for p in disabled["result"]["plugins"]}
    assert flipped["sim-pack"]["status"] == "disabled"
    missing = server.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "plugins/remove",
         "params": {"pluginId": "ghost"}}
    )
    assert missing["error"]["code"] == -32602


def test_workflow_start_gates_on_plugin_actions(plugins_dir, tmp_path):
    from app_server import ArtifactStore
    from app_server.workflow import WorkflowRunner

    catalog = PluginCatalog(plugins_dir, state_path=tmp_path / "state.json")
    runner = WorkflowRunner(ArtifactStore(tmp_path / "artifacts"), plugins=catalog)
    noop = lambda method, payload: None  # noqa: E731

    # sim-pack declares cmd:sim in its manifest triggers
    runner.start(
        {"threadId": "t1", "source": "demo", "kind": "cmd:sim", "pluginId": "sim-pack"},
        noop,
    )
    with pytest.raises(RpcError, match="does not declare"):
        runner.start(
            {
                "threadId": "t1",
                "source": "demo",
                "kind": "cmd:other",
                "pluginId": "sim-pack",
            },
            noop,
        )
    catalog.set_enabled("sim-pack", False)
    with pytest.raises(RpcError, match="plugin disabled"):
        runner.start(
            {"threadId": "t1", "source": "demo", "kind": "cmd:sim", "pluginId": "sim-pack"},
            noop,
        )


def test_workflow_start_without_plugin_id_runs_ungated(plugins_dir, tmp_path):
    from app_server import ArtifactStore
    from app_server.workflow import WorkflowRunner

    catalog = PluginCatalog(plugins_dir, state_path=tmp_path / "state.json")
    runner = WorkflowRunner(ArtifactStore(tmp_path / "artifacts"), plugins=catalog)
    result = runner.start({"threadId": "t1", "source": "plain"}, lambda m, p: None)
    assert result["workflow"]["status"] == "completed"
