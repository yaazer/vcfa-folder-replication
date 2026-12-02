"""Compare a source inventory with a target inventory. Pure function, no I/O.

Per source folder the outcome is exactly one of:

  create   - missing on the target; will be created
  exists   - already there (exact name match); nothing to do
  conflict - the target has a folder differing only by letter case, or the name is
             not legal; skipped (we never rename or merge)
  blocked  - its parent is a conflict/blocked, so it is skipped too

Datacenters missing on the target are reported ("missing_dc") and never created.
Target folders that the source does not have are listed as "extra" and never touched.

Selection
---------
``build_plan`` can be restricted to a subset of the source folder tree instead of
replicating everything:

  selection=None            - no restriction; every datacenter and folder in the
                               source is in scope (used by ``--all`` and anywhere
                               the caller really does want the whole tree).
  selection={}               - nothing is selected anywhere; the plan is empty.
  selection={"DC1": [...]}   - only the listed datacenters are in scope. A
                               datacenter with an empty or missing list is left
                               out of the plan entirely (no actions, no
                               "missing_dc" warning, no extras) - it is simply not
                               part of this run.

Each entry in a datacenter's list is a path (list of segments) the caller chose.
``build_plan`` expands every chosen path to itself plus every one of its
descendants that exists in the source capture (``origin: "selected"``), then adds
whatever ancestor folders are needed to create those paths at all
(``origin: "ancestor"`` - the caller did not pick them, but they must exist first).

Nesting under a destination parent
----------------------------------
``dest_parent={"DC1": ["Migrated", "SiteA"]}`` re-homes everything replicated in that
datacenter beneath that folder path on the target: source ``Prod/Web`` lands at
``Migrated/SiteA/Prod/Web``. The source tree keeps its own shape (plain prefixing, not
re-rooting). The parent's own folders are planned like any other (exists / create /
conflict) with ``origin: "dest_parent"``, so a missing parent is created first and a
parent that differs only by case blocks everything beneath it. Without a ``dest_parent``
entry a datacenter replicates 1:1 exactly as before.

Every action's ``path`` is the folder's path *on the target* (what the executor and
rollback act on); ``source_path`` is where it came from in the source (``None`` for the
parent folders themselves).
"""

from .model import MAX_NAME_LEN, path_str


class SelectionError(ValueError):
    pass


def _lower(p):
    return tuple(s.lower() for s in p)


def expand_roots(folders, roots):
    """Expand ``roots`` (paths the caller chose) to the explicit set of source
    folders they cover: each root itself, plus every folder in ``folders`` that
    is that root or a descendant of it. Raises SelectionError if a root is not
    itself one of ``folders``."""
    folder_set = {tuple(f) for f in folders}
    roots_t = [tuple(r) for r in roots]
    for r in roots_t:
        if r not in folder_set:
            raise SelectionError("Folder not found in this capture: %s" % path_str(r))
    return {f for f in folder_set if any(f[:len(r)] == r for r in roots_t)}


def _required_ancestors(selected):
    anc = set()
    for p in selected:
        for i in range(1, len(p)):
            anc.add(p[:i])
    return anc - selected


def build_plan(source, target, selection=None, dest_parent=None):
    dest_parent = {dc: tuple(p) for dc, p in (dest_parent or {}).items() if p}
    unknown_parent = set(dest_parent) - {d["name"] for d in source["datacenters"]}
    if unknown_parent:
        raise SelectionError("Unknown datacenter(s) in destination parent: %s" % ", ".join(sorted(unknown_parent)))
    tgt = {d["name"]: d for d in target["datacenters"]}
    actions, dcs, extras = [], [], []
    counts = {"create": 0, "exists": 0, "conflict": 0, "blocked": 0, "missing_dc": 0, "extra": 0}
    if selection is not None:
        unknown = set(selection) - {d["name"] for d in source["datacenters"]}
        if unknown:
            raise SelectionError("Unknown datacenter(s) in selection: %s" % ", ".join(sorted(unknown)))
    nothing_selected = selection is not None and not any(selection.get(d["name"]) for d in source["datacenters"])

    for sdc in source["datacenters"]:
        name = sdc["name"]
        if selection is None:
            effective = {tuple(f) for f in sdc["folders"]}
            origin = {p: "selected" for p in effective}
        else:
            roots = selection.get(name) or []
            if not roots:
                continue  # this datacenter is simply not part of this run
            selected = expand_roots(sdc["folders"], roots)
            ancestors = _required_ancestors(selected)
            origin = {p: "selected" for p in selected}
            origin.update({p: "ancestor" for p in ancestors})
            effective = selected | ancestors
        # Map every in-scope source folder to its place on the target. With no parent this
        # is the identity, so behaviour is unchanged.
        parent = dest_parent.get(name, ())
        source_of = {parent + p: p for p in effective}
        origin = {parent + p: o for p, o in origin.items()}
        for i in range(1, len(parent) + 1):
            origin[parent[:i]] = "dest_parent"
            source_of[parent[:i]] = None
        effective = set(origin)
        if name not in tgt:
            dcs.append({"name": name, "status": "missing_dc", "folders": len(effective), "reason":
                        "Datacenter '%s' does not exist on the target. Datacenters are never created by "
                        "this tool - create it in vCenter first, then re-run the plan." % name})
            counts["missing_dc"] += 1
            continue
        dcs.append({"name": name, "status": "ok", "folders": len(effective), "reason": ""})
        exact = {tuple(p) for p in tgt[name]["folders"]}
        by_lower = {}
        for p in exact:
            by_lower.setdefault(_lower(p), p)
        status = {}
        for p in sorted(effective, key=lambda f: (len(f), [s.lower() for s in f])):
            reason = ""
            parent = p[:-1]
            if parent and status.get(parent) in ("conflict", "blocked"):
                st, reason = "blocked", "Skipped because its parent folder '%s' is %s." % (
                    "/".join(parent), status[parent])
            elif len(p[-1]) > MAX_NAME_LEN or not p[-1].strip():
                st, reason = "conflict", "Folder name is empty or longer than %d characters." % MAX_NAME_LEN
            elif p in exact:
                st = "exists"
            elif _lower(p) in by_lower:
                st = "conflict"
                reason = "Target already has '%s', which differs only by letter case." % "/".join(by_lower[_lower(p)])
            else:
                st = "create"
            status[p] = st
            counts[st] += 1
            actions.append({"dc": name, "path": list(p), "status": st, "reason": reason, "origin": origin[p],
                            "source_path": None if source_of[p] is None else list(source_of[p])})
        source_lower = {_lower(p) for p in effective}
        for p in sorted(exact, key=lambda f: (len(f), f)):
            if _lower(p) not in source_lower:
                extras.append({"dc": name, "path": list(p)})
                counts["extra"] += 1

    return {"actions": actions, "datacenters": dcs, "extras": extras, "summary": counts,
            "source_host": source["vcenter"].get("host"), "target_host": target["vcenter"].get("host"),
            "nothing_selected": nothing_selected,
            "dest_parent": {dc: list(p) for dc, p in dest_parent.items()
                            if selection is None or selection.get(dc)}}
