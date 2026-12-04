import pytest

from vcfa_folder_replication import executor
from vcfa_folder_replication.backends import DemoBackend
from vcfa_folder_replication.planner import SelectionError, build_plan
from vcfa_folder_replication.server import ApiError, AppState


def inv(**dcs):
    return {"vcenter": {"host": "h"}, "datacenters": [
        {"name": n, "folders": [f.split("/") for f in folders], "vms": []} for n, folders in dcs.items()]}


def rows(plan):
    return {(a["dc"], "/".join(a["path"])): a["status"] for a in plan["actions"]}


def test_maps_to_other_datacenter_with_parent():
    plan = build_plan(inv(A=["Web"]), inv(B=["Other"]), dest_dc={"A": "B"}, dest_parent={"A": ["In"]})
    assert rows(plan) == {("B", "In"): "create", ("B", "In/Web"): "create"}
    assert plan["actions"][1]["source_dc"] == "A"
    assert plan["extras"] == [{"dc": "B", "path": ["Other"]}]


def test_two_sources_merge_into_one_target():
    plan = build_plan(inv(A=["Prod", "Prod/x"], C=["Prod", "two"]), inv(B=[]), dest_dc={"A": "B", "C": "B"})
    assert plan["summary"]["create"] == 3
    assert [d["sources"] for d in plan["datacenters"]] == [["A", "C"]]


def test_merge_case_clash_is_conflict():
    plan = build_plan(inv(A=["Prod"], C=["prod"]), inv(B=[]), dest_dc={"A": "B", "C": "B"})
    assert (plan["summary"]["create"], plan["summary"]["conflict"]) == (1, 1)


def test_missing_and_unknown():
    plan = build_plan(inv(A=["Web"]), inv(A=[]), dest_dc={"A": "Nope"})
    assert plan["actions"] == [] and plan["datacenters"][0]["status"] == "missing_dc"
    with pytest.raises(SelectionError):
        build_plan(inv(A=[]), inv(A=[]), dest_dc={"Z": "A"})


def test_apply_and_undo_use_target_datacenter(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    source, target = DemoBackend("source", delay=0).capture(), DemoBackend("target", delay=0)
    src = source["datacenters"][0]
    tgt_dc = target.capture()["datacenters"][-1]["name"]
    plan = build_plan(source, target.capture(), selection={src["name"]: [src["folders"][0]]},
                      dest_dc={src["name"]: tgt_dc}, dest_parent={src["name"]: ["Landing"]})
    run = executor.execute(plan, target, dry_run=False)
    assert run["ok"] and run["counts"]["created"]
    assert {e["dc"] for e in run["entries"]} == {tgt_dc}
    assert "Landing" in target.folder_children(tgt_dc, [])
    undo = executor.rollback(run, target)
    assert undo["counts"]["removed"] == run["counts"]["created"]


def test_server_validates_destination(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))
    state = AppState()
    state.start_demo()
    dc = state.capture("source")["datacenters"][0]["name"]
    for bad in ([], {"nope": "x"}, {dc: 1}, {dc: "a\nb"}):
        with pytest.raises(ApiError):
            state.set_dest_parent({}, bad)
    state.set_dest_parent({}, {dc: "Other"})
    assert state.view()["dest_dc"] == {dc: "Other"}
    state.set_dest_parent({}, {dc: dc})
    assert state.view()["dest_dc"] == {}
