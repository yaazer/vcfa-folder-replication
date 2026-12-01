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
