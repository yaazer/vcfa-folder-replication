import json
import threading
import time
import urllib.error
import urllib.request

import pytest

from vcfa_folder_replication.server import ApiError, AppState, make_server

TOKEN = "testtoken"


@pytest.fixture()
def srv(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    state = AppState()
    httpd = make_server(state, TOKEN)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = "http://127.0.0.1:%d" % httpd.server_address[1]
    yield base
    httpd.shutdown()


def call(base, path, body=None, token=TOKEN, host=None):
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers={"X-VCFA-Token": token} if token else {})
    if host:
        req.add_header("Host", host)
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def test_auth_required(srv):
    assert call(srv, "/api/state", token=None)[0] == 403
    assert call(srv, "/api/state", token="wrong")[0] == 403
    assert call(srv, "/api/state", host="evil.example.com")[0] == 403
    assert call(srv, "/api/state")[0] == 200


def test_demo_cannot_be_disabled_once_bound_non_loopback(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    state = AppState()
    httpd = make_server(state, TOKEN, host="0.0.0.0")  # make_server() itself sets demo_locked
    state.start_demo()
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        base = "http://127.0.0.1:%d" % httpd.server_address[1]
        code, body = call(base, "/api/demo", {"enable": False})
        assert code == 403
        assert call(base, "/api/state")[1]["demo"] is True
        assert call(base, "/api/state")[1]["demo_locked"] is True
    finally:
        httpd.shutdown()


def test_target_operations_refuse_while_a_job_is_running():
    state = AppState()
    state.start_demo()
    state.job = {"kind": "apply", "state": "running", "done": 0, "total": 1, "log": [], "result": None}
    with pytest.raises(ApiError):
        state.disconnect("target")
    with pytest.raises(ApiError):
        state.stop_demo()
    with pytest.raises(ApiError):
        state.start_demo()


def test_disconnecting_the_target_clears_undo_history():
    # both demo targets share one hostname, so this is the only thing stopping Undo from
    # running against a target you just reconnected to in the GUI's own demo flow
    state = AppState()
    state.start_demo()
    state.last_run = {"dry_run": False, "counts": {"created": 1}, "entries": []}
    assert state.view()["can_undo"] is True
    state.disconnect("target")
    assert state.view()["can_undo"] is False


def test_connect_rejects_control_characters_before_touching_the_network():
    state = AppState()  # not in demo mode
    with pytest.raises(ApiError):
        state.connect("source", {"host": "evil\r\nSet-Cookie: a=1", "user": "me", "password": "x"})
    with pytest.raises(ApiError):
        state.connect("source", {"host": "vcenter.local", "user": "me\r\nX-Bad: 1", "password": "x"})


def test_export_filename_is_sanitized_even_from_a_loaded_capture_file(srv):
    assert call(srv, "/api/demo", {"enable": False})[0] == 200
    inv = {"schema": 1, "captured_at": "2026-01-01T00:00:00+00:00",
           "vcenter": {"host": "evil\r\nSet-Cookie: a=1\r\nX-Injected: yes", "version": "1",
                       "build": "1", "full_name": "x"},
           "datacenters": [{"name": "DC1", "folders": [], "vms": []}]}
    assert call(srv, "/api/load-capture", {"inventory": inv})[0] == 200
    req = urllib.request.Request(srv + "/api/export?role=source&format=csv&t=" + TOKEN)
    with urllib.request.urlopen(req) as r:
        cd = r.headers.get("Content-Disposition")
        assert "\r" not in cd and "\n" not in cd
        assert r.headers.get("Set-Cookie") is None
        assert r.headers.get("X-Injected") is None


def test_non_ascii_token_is_rejected_not_a_crash(srv):
    # secrets.compare_digest raises TypeError on a non-ASCII str; _authed must not let that
    # become an unhandled exception for an unauthenticated request
    code, _ = call(srv, "/api/state", token="téken")
    assert code == 403


def test_lan_bind_accepts_ip_literal_host_but_still_blocks_a_rebound_hostname(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    state = AppState()
    httpd = make_server(state, TOKEN, host="0.0.0.0")
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        port = httpd.server_address[1]
        base = "http://127.0.0.1:%d" % port
        # a legitimate LAN client's Host header is an IP literal (its own view of our
        # address) - that must still work once bound non-loopback
        assert call(base, "/api/state", host="192.168.1.50:%d" % port)[0] == 200
        # localhost must still work too
        assert call(base, "/api/state", host="localhost:%d" % port)[0] == 200
        # DNS rebinding needs an attacker-controlled *hostname* - that must still be blocked
        assert call(base, "/api/state", host="evil.example.com:%d" % port)[0] == 403
    finally:
        httpd.shutdown()


def test_index_needs_token(srv):
    with pytest.raises(urllib.error.HTTPError) as e:
        urllib.request.urlopen(srv + "/")
    assert e.value.code == 403
    assert b"VCFA Folder Bridge" in urllib.request.urlopen(srv + "/?t=" + TOKEN).read()


def select_everything(base):
    """Select every top-level folder in every datacenter - expand_roots pulls in the
    rest, so this reproduces the old "replicate everything" behaviour via the new,
    opt-in selection API."""
    inv = call(base, "/api/inventory?role=source")[1]
    selection = {dc["name"]: [f for f in dc["folders"] if len(f) == 1] for dc in inv["datacenters"]}
    code, body = call(base, "/api/select", {"selection": selection})
    assert code == 200
    return body


def test_nothing_selected_by_default_and_plan_is_empty(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    st = call(srv, "/api/state")[1]
    assert st["selection"] == {} and st["selection_total"] == 0
    plan = call(srv, "/api/plan", {})[1]["plan"]
    assert plan["actions"] == [] and plan["nothing_selected"] and plan["summary"]["create"] == 0


def test_selective_apply_and_undo(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    assert call(srv, "/api/select", {"selection": {"DC-East": [["Nonexistent"]]}})[0] == 400
    assert call(srv, "/api/select", {"selection": {"Nope": [["Production"]]}})[0] == 400
    code, body = call(srv, "/api/select", {"selection": {"DC-East": [["Production", "Database", "Oracle"]]}})
    assert code == 200 and body["selection_total"] == 1
    plan = call(srv, "/api/plan", {})[1]["plan"]
    assert plan["summary"]["create"] == 2 and [d["name"] for d in plan["datacenters"]] == ["DC-East"]

    def wait():
        for _ in range(100):
            st = call(srv, "/api/state")[1]
            if st["job"] and st["job"]["state"] != "running":
                return st
            time.sleep(0.1)
        raise AssertionError("job did not finish")

    call(srv, "/api/apply", {"dry_run": False, "confirm": "REPLICATE"})
    st = wait()
    assert st["job"]["result"]["counts"]["created"] == 2 and st["plan"]["summary"]["create"] == 0
    assert st["can_undo"]
    # a dry run afterwards must not clobber last_run / hide Undo (bug fixed alongside this feature)
    call(srv, "/api/apply", {"dry_run": True})
    wait()
    assert call(srv, "/api/state")[1]["can_undo"]
    call(srv, "/api/undo", {"confirm": "UNDO"})
    st = wait()
    assert st["job"]["result"]["counts"]["removed"] == 2


def test_recapture_prunes_stale_selection():
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        import os
        os.environ["VCFA_HOME"] = tmp
        state = AppState()
        state.start_demo()
        state.capture("source")
        state.select({"DC-East": [["Production"]]})
        assert state.selection == {"DC-East": [["Production"]]}
        state._prune_selection({"datacenters": [{"name": "DC-East", "folders": []}]})
        assert state.selection == {} and state.selection_pruned == 1


def test_select_requires_a_capture():
    state = AppState()
    state.start_demo()
    with pytest.raises(ApiError):
        state.select({"DC-East": [["Production"]]})


def test_prefs_default_and_validation(srv):
    st = call(srv, "/api/state")[1]
    assert st["prefs"]["theme"] == "bridge"
    assert call(srv, "/api/prefs", {"prefs": {"motion": "sideways"}})[0] == 400
    code, body = call(srv, "/api/prefs", {"prefs": {"theme": "classic", "shift": 30}})
    assert code == 200 and body["prefs"]["theme"] == "classic" and body["prefs"]["shift"] == 30
    assert body["prefs"]["glow"] == 100  # untouched fields keep their previous value


def test_prefs_persist_across_a_restart(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    AppState().set_prefs({"theme": "clarity", "density": "compact"})
    reloaded = AppState()  # a fresh process reading the same VCFA_HOME
    assert reloaded.prefs["theme"] == "clarity" and reloaded.prefs["density"] == "compact"


def test_preview_is_separate_from_the_real_plan(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    call(srv, "/api/select", {"selection": {"DC-East": [["Production", "Database", "Oracle"]]}})
    assert call(srv, "/api/state")[1]["preview"] is None  # no target snapshot taken yet
    call(srv, "/api/snapshot-target", {})
    st = call(srv, "/api/state")[1]
    assert st["plan"] is None  # a preview must never populate the real plan
    assert st["preview"]["summary"]["create"] == 2
    # the real plan is still built independently, by re-capturing the target live -
    # never from the cached preview snapshot
    plan = call(srv, "/api/plan", {})[1]["plan"]
    assert plan["summary"]["create"] == 2


def test_target_inventory_prefers_the_snapshot_so_the_workspace_never_contradicts_itself(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    # before a snapshot (or a plan/job that would populate one), there is nothing to show yet
    assert call(srv, "/api/inventory?role=target")[0] == 404
    call(srv, "/api/snapshot-target", {})
    code, inv = call(srv, "/api/inventory?role=target")
    assert code == 200 and any(d["name"] == "DC-East" for d in inv["datacenters"])
    # building a plan alone must NOT change what the workspace's tree shows - the preview's
    # statuses are built from target_snapshot (see view()), so the tree has to stay pinned to
    # that same capture, never quietly swap to a fresher one make_plan() happened to take
    call(srv, "/api/select", {"selection": {"DC-East": [["Production"]]}})
    call(srv, "/api/plan", {})
    code, inv2 = call(srv, "/api/inventory?role=target")
    assert code == 200 and inv2 == inv


def test_target_inventory_catches_up_after_a_real_run(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    call(srv, "/api/snapshot-target", {})
    call(srv, "/api/select", {"selection": {"DC-East": [["Production", "Database", "Oracle"]]}})
    call(srv, "/api/plan", {})
    code, body = call(srv, "/api/apply", {"dry_run": False, "confirm": "REPLICATE"})
    assert code == 200
    for _ in range(50):
        if call(srv, "/api/state")[1]["job"]["state"] != "running":
            break
        time.sleep(0.05)
    # the folders the run just created must show up as "already there" in the workspace's own
    # tree too, not still look pending - the tree and the preview must describe one capture
    code, inv = call(srv, "/api/inventory?role=target")
    dc = next(d for d in inv["datacenters"] if d["name"] == "DC-East")
    assert ["Production", "Database", "Oracle"] in dc["folders"]


def test_full_demo_flow_and_undo(srv):
    assert call(srv, "/api/demo", {})[1]["demo"] is True
    assert call(srv, "/api/capture", {"role": "source"})[1]["source"]["captured"]["folders"] > 20
    select_everything(srv)
    plan = call(srv, "/api/plan", {})[1]["plan"]
    assert plan["summary"]["create"] == 16
    # real run is refused without the typed confirmation
    code, body = call(srv, "/api/apply", {"dry_run": False, "confirm": "yes"})
    assert code == 400 and "REPLICATE" in body["error"]

    def wait():
        for _ in range(100):
            st = call(srv, "/api/state")[1]
            if st["job"] and st["job"]["state"] != "running":
                return st
            time.sleep(0.1)
        raise AssertionError("job did not finish")

    call(srv, "/api/apply", {"dry_run": True})
    st = wait()
    assert st["job"]["result"]["counts"]["would_create"] == 16 and st["plan"]["summary"]["create"] == 16
    call(srv, "/api/apply", {"dry_run": False, "confirm": "REPLICATE"})
    st = wait()
    assert st["job"]["result"]["counts"]["created"] == 16 and st["plan"]["summary"]["create"] == 0
    assert st["can_undo"]
    assert call(srv, "/api/undo", {"confirm": "nope"})[0] == 400
    call(srv, "/api/undo", {"confirm": "UNDO"})
    st = wait()
    assert st["job"]["result"]["counts"]["removed"] == 16 and st["plan"]["summary"]["create"] == 16


def test_exports_and_bad_input(srv):
    call(srv, "/api/demo", {})
    call(srv, "/api/capture", {"role": "source"})
    req = urllib.request.Request(srv + "/api/export?role=source&format=csv&t=" + TOKEN)
    assert urllib.request.urlopen(req).read().startswith(b"datacenter,type")
    assert call(srv, "/api/connect", {"role": "source", "host": "x"})[0] == 400  # demo blocks real connect
    call(srv, "/api/demo", {"enable": False})
    assert call(srv, "/api/load-capture", {"inventory": {"schema": 7}})[0] == 400
    assert call(srv, "/api/connect", {"role": "source", "host": "", "user": "", "password": ""})[0] == 400


def test_dest_parent_is_validated_and_drives_the_plan(srv):
    base = srv
    call(base, "/api/demo", {"enable": True})
    call(base, "/api/capture", {"role": "source"})
    call(base, "/api/select", {"selection": {"DC-East": [["Production", "App"]]}})
    for bad in ({"DC-Nope": ["X"]}, ["X"], {"DC-East": "X"}, {"DC-East": [1]}, {"DC-East": ["a", ""]},
                {"DC-East": ["a/b"]}, {"DC-East": ["x" * 81]}, {"DC-East": ["a\x00b"]}):
        code, body = call(base, "/api/dest-parent", {"dest_parent": bad})
        assert code == 400 and "error" in body, bad
    code, st = call(base, "/api/dest-parent", {"dest_parent": {"DC-East": [" Migrated "]}})
    assert code == 200 and st["dest_parent"] == {"DC-East": ["Migrated"]}
    code, st = call(base, "/api/plan", {})
    paths = {tuple(a["path"]) for a in st["plan"]["actions"]}
    assert ("Migrated", "Production", "App") in paths and ("Production", "App") not in paths
    # changing the parent invalidates a built plan; clearing it restores 1:1
    code, st = call(base, "/api/dest-parent", {"dest_parent": {}})
    assert st["plan"] is None and st["dest_parent"] == {}


def test_dest_parent_requires_a_capture(srv):
    call(srv, "/api/demo", {"enable": True})
    assert call(srv, "/api/dest-parent", {"dest_parent": {}})[0] == 400


def test_loading_another_capture_prunes_a_stale_dest_parent():
    state = AppState()
    state.start_demo()
    state.capture("source")
    state.select({"DC-East": [["Production"]]})
    state.set_dest_parent({"DC-East": ["Nest"]})
    state.demo = False  # load_capture is refused in demo mode; swap in a capture with other datacenters
    other = json.loads(json.dumps(state.side["source"]["inventory"]))
    other["datacenters"] = [{"name": "DC-Other", "folders": [["X"]], "vms": []}]
    state.load_capture(other)
    assert state.dest_parent == {}
    assert state.view()["dest_parent"] == {}
