import pytest

from vcfa_folder_replication import executor
from vcfa_folder_replication.backends import BackendError, DemoBackend
from vcfa_folder_replication.model import InventoryError, _csv_safe, summarize, to_csv, validate_inventory
from vcfa_folder_replication.planner import SelectionError, build_plan, expand_roots


@pytest.fixture(autouse=True)
def _home(tmp_path, monkeypatch):
    monkeypatch.setenv("VCFA_HOME", str(tmp_path))


def pair():
    s, t = DemoBackend("source", delay=0), DemoBackend("target", delay=0)
    return s, t


def test_plan_covers_every_outcome():
    s, t = pair()
    plan = build_plan(s.capture(), t.capture())
    by = {(a["dc"], "/".join(a["path"])): a for a in plan["actions"]}
    assert by[("DC-East", "Production")]["status"] == "exists"
    assert by[("DC-East", "Production/App")]["status"] == "create"
    assert by[("DC-East", "Development")]["status"] == "conflict"       # target has 'development'
    assert by[("DC-East", "Development/Web")]["status"] == "blocked"
    assert any(d["name"] == "DC-Branch" and d["status"] == "missing_dc" for d in plan["datacenters"])
    assert [e["path"] for e in plan["extras"]] == [["Lab-Sandbox"]]  # 'development' matches source's 'Development'
    assert plan["summary"]["create"] > 10
    assert not plan["nothing_selected"]


def test_selection_scopes_to_chosen_subtree():
    s, t = pair()
    plan = build_plan(s.capture(), t.capture(), selection={"DC-East": [["Production", "Database", "Oracle"]]})
    assert [d["name"] for d in plan["datacenters"]] == ["DC-East"]  # DC-West/DC-Branch left out entirely
    by = {tuple(a["path"]): a for a in plan["actions"]}
    assert set(by) == {("Production",), ("Production", "Database"), ("Production", "Database", "Oracle")}
    assert by[("Production",)]["status"] == "exists" and by[("Production",)]["origin"] == "ancestor"
    assert by[("Production", "Database")]["status"] == "create" and by[("Production", "Database")]["origin"] == "ancestor"
    assert by[("Production", "Database", "Oracle")]["origin"] == "selected"
    assert plan["summary"]["create"] == 2
    assert not plan["nothing_selected"]
    # DC-East is in scope, so everything outside the chosen subtree shows as untouched, not replicated
    assert {tuple(e["path"]) for e in plan["extras"]} == {
        ("Production", "Web"), ("development",), ("Lab-Sandbox",), ("Templates",)}


def test_empty_selection_replicates_nothing():
    s, t = pair()
    plan = build_plan(s.capture(), t.capture(), selection={})
    assert plan["actions"] == [] and plan["datacenters"] == [] and plan["extras"] == []
    assert plan["nothing_selected"]


def test_selection_rejects_a_root_not_in_the_capture():
    s, t = pair()
    with pytest.raises(SelectionError):
        build_plan(s.capture(), t.capture(), selection={"DC-East": [["Nonexistent"]]})


def test_selection_rejects_a_typo_d_datacenter_even_when_mixed_with_a_valid_one():
    # A typo must raise, not silently replicate only the datacenters it did recognise.
    s, t = pair()
    with pytest.raises(SelectionError):
        build_plan(s.capture(), t.capture(),
                   selection={"DC-East": [["Production"]], "DC-Wset": [["Production"]]})


def test_expand_roots_includes_descendants_only():
    folders = [["A"], ["A", "B"], ["A", "B", "C"], ["A", "D"]]
    assert expand_roots(folders, [["A", "B"]]) == {("A", "B"), ("A", "B", "C")}


def test_dry_run_writes_nothing():
    s, t = pair()
    before = t.capture()
    run = executor.execute(build_plan(s.capture(), t.capture()), t, dry_run=True)
    assert run["counts"]["would_create"] > 0 and run["counts"]["created"] == 0
    assert t.capture()["datacenters"] == before["datacenters"]


def test_apply_is_idempotent_and_replicates():
    s, t = pair()
    run = executor.execute(build_plan(s.capture(), t.capture()), t, dry_run=False)
    assert run["ok"] and run["counts"]["created"] > 0
    again = build_plan(s.capture(), t.capture())
    assert again["summary"]["create"] == 0
    run2 = executor.execute(again, t, dry_run=False)
    assert run2["counts"]["created"] == 0
    # conflict & blocked folders were never created, existing target-only folders untouched
    names = {tuple(f) for f in [x for d in t.capture()["datacenters"] if d["name"] == "DC-East" for x in d["folders"]]}
    assert ("development",) in names and ("Lab-Sandbox",) in names and ("Development",) not in names


def test_writes_blocked_outside_executor():
    _, t = pair()
    with pytest.raises(BackendError):
        t.create_folder("DC-East", [], "Nope")


def test_skips_folder_that_appeared_after_planning():
    s, t = pair()
    plan = build_plan(s.capture(), t.capture())
    with t.writes_enabled():
        t.create_folder("DC-East", [], "Infrastructure")  # someone else creates it meanwhile
    run = executor.execute(plan, t, dry_run=False)
    assert any(e["result"] == "skipped" for e in run["entries"])
    assert run["ok"]


def test_rollback_removes_only_empty_created_folders():
    s, t = pair()
    run = executor.execute(build_plan(s.capture(), t.capture()), t, dry_run=False)
    t.dcs["DC-East"]["vms"].append({"name": "x", "path": ["Production", "App"]})  # now occupied
    rb = executor.rollback(run, t)
    assert rb["counts"]["kept"] == 1 and rb["counts"]["removed"] > 0
    left = {tuple(f) for f in t.dcs["DC-East"]["folders"]}
    assert ("Production", "App") in left and ("Production", "Web") in left  # pre-existing + kept
    assert ("Production", "Database") not in left


def test_validate_and_csv():
    s, _ = pair()
    inv = s.capture()
    assert validate_inventory(inv) is inv
    assert summarize(inv)["folders"] > 20
    assert to_csv(inv).startswith("datacenter,type,path")
    with pytest.raises(InventoryError):
        validate_inventory({"schema": 99})
    with pytest.raises(InventoryError):
        validate_inventory({"schema": 1, "vcenter": {}, "datacenters": [{"name": "a", "folders": [["ok", ""]]}]})


def test_validate_inventory_requires_captured_at():
    with pytest.raises(InventoryError):
        validate_inventory({"schema": 1, "vcenter": {}, "datacenters": []})


def test_validate_inventory_requires_a_vm_name():
    with pytest.raises(InventoryError):
        validate_inventory({"schema": 1, "vcenter": {}, "datacenters": [
            {"name": "a", "folders": [], "vms": [{"path": []}]}]})
    with pytest.raises(InventoryError):
        validate_inventory({"schema": 1, "vcenter": {}, "datacenters": [
            {"name": "a", "folders": [], "vms": [{"path": [], "name": ""}]}]})


def test_csv_safe_neutralises_leading_formula_characters():
    # a folder/VM/datacenter name an attacker controls in vCenter could start a formula
    # that Excel/Sheets executes on open - these must come back prefixed so they read as text
    for bad in ("=1+1", "+1", "-1", "@SUM(A1)", "\t=x", "\rcmd"):
        assert _csv_safe(bad) == "'" + bad
    assert _csv_safe("Production") == "Production"  # ordinary names must round-trip untouched


def test_to_csv_neutralises_a_malicious_folder_name():
    s, _ = pair()
    inv = s.capture()
    malicious = "=cmd|'/C calc'!A0"
    inv["datacenters"][0]["folders"].append([malicious])
    out = to_csv(inv)
    assert ("'" + malicious) in out
    assert (",folder," + malicious) not in out  # never appears unescaped


def test_rollback_refuses_a_target_that_is_not_the_one_the_log_was_made_on():
    s, t = pair()
    run = executor.execute(build_plan(s.capture(), t.capture()), t, dry_run=False)
    assert run["ok"] and run["counts"]["created"] > 0
    # under "Production", whose parent already exists on a fresh target backend by default
    created_path = next(e["path"] for e in run["entries"] if e["result"] == "created" and e["path"][:-1] == ["Production"])
    other = DemoBackend("target", delay=0)
    other._host = "a-totally-different-vcenter.local"
    with other.writes_enabled():  # same path happens to exist on this other vCenter too
        other.create_folder("DC-East", created_path[:-1], created_path[-1])
    with pytest.raises(BackendError):
        executor.rollback(run, other)
    assert tuple(created_path) in other.dcs["DC-East"]["folders"]  # untouched


# ---- nesting under a destination parent -------------------------------------------------

def _plan_nested(parent, sel=None, dc="DC-East"):
    s, t = pair()
    sel = {dc: [["Production", "App"]]} if sel is None else sel
    return s, t, build_plan(s.capture(), t.capture(), selection=sel, dest_parent={dc: parent})


def test_dest_parent_missing_is_created_first_and_children_nest_under_it():
    s, t, plan = _plan_nested(["Migrated", "SiteA"])
    by = {tuple(a["path"]): a for a in plan["actions"]}
    assert set(by) == {("Migrated",), ("Migrated", "SiteA"), ("Migrated", "SiteA", "Production"),
                       ("Migrated", "SiteA", "Production", "App")}
    assert by[("Migrated",)]["origin"] == "dest_parent" and by[("Migrated",)]["status"] == "create"
    assert by[("Migrated", "SiteA")]["origin"] == "dest_parent" and by[("Migrated", "SiteA")]["source_path"] is None
    nested = by[("Migrated", "SiteA", "Production", "App")]
    assert nested["origin"] == "selected" and nested["source_path"] == ["Production", "App"]
    assert by[("Migrated", "SiteA", "Production")]["origin"] == "ancestor"
    assert plan["summary"]["create"] == 4  # nothing exists under the new parent yet
    assert plan["dest_parent"] == {"DC-East": ["Migrated", "SiteA"]}


def test_dest_parent_that_already_exists_is_exists():
    s, t, plan = _plan_nested(["Production"])  # 'Production' exists on the demo target
    by = {tuple(a["path"]): a for a in plan["actions"]}
    assert by[("Production",)]["status"] == "exists" and by[("Production",)]["origin"] == "dest_parent"
    assert by[("Production", "Production", "App")]["status"] == "create"


def test_dest_parent_differing_only_by_case_conflicts_and_blocks_everything_below():
    s, t, plan = _plan_nested(["PRODUCTION"])  # target has 'Production'
    by = {tuple(a["path"]): a for a in plan["actions"]}
    assert by[("PRODUCTION",)]["status"] == "conflict"
    assert {a["status"] for a in plan["actions"] if len(a["path"]) > 1} == {"blocked"}
    assert plan["summary"]["create"] == 0


def test_dest_parent_applies_to_whole_datacenter_when_replicating_everything():
    s, t = pair()
    src = s.capture()
    plan = build_plan(src, t.capture(), dest_parent={"DC-East": ["Nest"]})
    east = [a for a in plan["actions"] if a["dc"] == "DC-East"]
    assert all(a["path"][0] == "Nest" for a in east)
    assert len(east) == len(next(d for d in src["datacenters"] if d["name"] == "DC-East")["folders"]) + 1
    west = [a for a in plan["actions"] if a["dc"] == "DC-West"]
    assert west and all(a["path"] == a["source_path"] for a in west)  # untouched dc stays 1:1


def test_no_dest_parent_is_identical_to_before():
    s, t = pair()
    src, tgt = s.capture(), t.capture()
    a = build_plan(src, tgt, selection={"DC-East": [["Production", "App"]]})
    b = build_plan(src, tgt, selection={"DC-East": [["Production", "App"]]}, dest_parent={"DC-East": []})
    assert a["actions"] == b["actions"] and a["dest_parent"] == {}
    assert all(x["source_path"] == x["path"] for x in a["actions"])


def test_dest_parent_unknown_datacenter_is_rejected():
    s, t = pair()
    with pytest.raises(SelectionError):
        build_plan(s.capture(), t.capture(), dest_parent={"DC-Nope": ["X"]})


def test_executor_creates_the_parent_before_its_children_and_rollback_removes_it_when_empty():
    s, t, plan = _plan_nested(["Migrated", "SiteA"])
    run = executor.execute(plan, t, dry_run=False)
    assert run["ok"] and run["counts"]["created"] == 4
    created = [tuple(e["path"]) for e in run["entries"] if e["result"] == "created"]
    assert created.index(("Migrated",)) < created.index(("Migrated", "SiteA"))         < created.index(("Migrated", "SiteA", "Production")) < created.index(("Migrated", "SiteA", "Production", "App"))
    assert ("Migrated", "SiteA", "Production", "App") in {tuple(f) for f in t.dcs["DC-East"]["folders"]}
    rb = executor.rollback(run, t)
    assert rb["counts"]["removed"] == 4 and rb["ok"]
    assert ("Migrated",) not in {tuple(f) for f in t.dcs["DC-East"]["folders"]}


def test_cli_dest_parent_typo_in_datacenter_is_rejected_not_made_a_folder_name():
    from vcfa_folder_replication.cli import main
    with pytest.raises(SystemExit) as e:
        main(["plan", "--demo", "--only", "DC-East:Production", "--dest-parent", "DC-Esat:Migrated"])
    assert "unknown datacenter" in str(e.value)
