"""Local GUI server. Standard library only.

Security model (it handles vCenter credentials, so it is deliberately strict):
  * binds to 127.0.0.1 by default - never reachable from the network unless the
    caller explicitly opts in with a non-loopback --host (see cmd_gui in cli.py)
  * every API call needs a random per-run token (given in the URL we open)
  * the Host header must match localhost or the server's own bind address/hostname
    (blocks DNS-rebinding); when bound to a LAN address this is plain HTTP, so the
    token (and, outside demo mode, vCenter passwords typed into the Connect form)
    cross the network unencrypted - only meant for a trusted LAN, never the internet
  * passwords live in memory only, are never logged and never written to disk
"""

import html
import ipaddress
import json
import os
import re
import secrets
import socket
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from . import __version__, executor
from .backends import BackendError, DemoBackend
from .model import InventoryError, summarize, to_csv, validate_inventory
from .model import MAX_NAME_LEN
from .planner import SelectionError, build_plan

WEB = Path(__file__).parent / "web"
STATIC = {"/app.js": "application/javascript", "/theme.js": "application/javascript",
          "/style.css": "text/css", "/favicon.svg": "image/svg+xml"}
CONFIRM_APPLY, CONFIRM_UNDO = "REPLICATE", "UNDO"

# Theme ids this build knows about: the 7 OKLCH-generated palettes plus this app's own
# default ("bridge"), plus the two flat design-language skins. Kept in sync by hand with
# the THEMES list in web/theme.js - adding a theme there means adding its id here too.
THEME_IDS = {"bridge", "aurora", "nebula", "solar", "phosphor", "graphite", "glacier", "daylight",
             "clarity", "classic"}
DEFAULT_PREFS = {"theme": "bridge", "shift": 0, "glow": 100, "motion": "auto", "quality": "auto", "density": "comfortable"}
PREFS_CHECKS = {
    "theme": lambda v: v in THEME_IDS,
    "shift": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and -180 <= v <= 180,
    "glow": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= 160,
    "motion": lambda v: v in ("auto", "full", "calm", "off"),
    "quality": lambda v: v in ("auto", "full", "lite"),
    "density": lambda v: v in ("comfortable", "compact"),
}


def prefs_path():
    d = Path(os.environ.get("VCFA_HOME", Path.home() / ".vcfa-folder-replication"))
    d.mkdir(parents=True, exist_ok=True)
    return d / "prefs.json"


def load_prefs():
    p = prefs_path()
    if p.exists():
        try:
            saved = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                return {**DEFAULT_PREFS, **{k: v for k, v in saved.items() if k in PREFS_CHECKS and PREFS_CHECKS[k](v)}}
        except (OSError, json.JSONDecodeError):
            pass
    return dict(DEFAULT_PREFS)


def validate_prefs(current, patch):
    if not isinstance(patch, dict):
        raise ApiError("Malformed preferences.")
    out = dict(current)
    for k, v in patch.items():
        if k not in PREFS_CHECKS:
            continue  # forward-compatible: ignore anything this build doesn't recognise
        if not PREFS_CHECKS[k](v):
            raise ApiError("Bad preference value for '%s'." % k)
        out[k] = int(v) if k in ("shift", "glow") else v
    return out


class ApiError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


class AppState:
    def __init__(self):
        self.lock = threading.RLock()
        self.demo = False
        self.demo_locked = False  # set by make_server() when bound non-loopback - see stop_demo()
        self.prefs = load_prefs()  # appearance only; survives demo toggles and reset()
        self.reset()

    def reset(self):
        self.side = {"source": self._blank(), "target": self._blank()}
        self.plan = None
        self.job = None
        self.last_run = None
        self.selection = {}        # {dc_name: [path, ...]} - folders the user chose to replicate;
        self.selection_pruned = 0  # empty/absent dc = not part of this run. Nothing picked -> empty plan.
        self.dest_parent = {}      # {dc_name: [segment, ...]} - nest that dc's replicated folders under this
        # target folder path. Absent/empty = replicate 1:1 (the original behaviour).
        self.dest_dc = {}          # {source_dc: target_dc}; absent = the target datacenter of the same name
        self.target_snapshot = None  # a target capture cached for the Select step's live preview only -
        # never read by make_plan()/start_job(), which always re-capture the target fresh before a real run.

    @staticmethod
    def _blank():
        return {"backend": None, "inventory": None, "kind": None, "info": None}

    def close(self):
        for s in self.side.values():
            if s["backend"]:
                s["backend"].close()

    # -- views ---------------------------------------------------------------
    def view(self):
        def side(s):
            return {"connected": s["kind"] is not None, "kind": s["kind"], "info": s["info"],
                    "captured": summarize(s["inventory"]) if s["inventory"] else None,
                    "captured_at": s["inventory"]["captured_at"] if s["inventory"] else None}
        j = self.job
        preview = None
        if self.target_snapshot is not None and self.side["source"]["inventory"]:
            try:  # a view purely for Select's "what would land on the target" panel - never self.plan
                preview = build_plan(self.side["source"]["inventory"], self.target_snapshot, selection=self.selection,
                                     dest_parent=self.dest_parent, dest_dc=self.dest_dc)
            except SelectionError:
                preview = None  # a capture/selection race between requests; the next refresh recovers
        return {"version": __version__, "demo": self.demo, "demo_locked": self.demo_locked,
                "prefs": self.prefs, "source": side(self.side["source"]),
                "target": side(self.side["target"]), "plan": self.plan, "preview": preview,
                "has_target_snapshot": self.target_snapshot is not None,
                "selection": self.selection, "selection_total": sum(len(v) for v in self.selection.values()),
                "selection_pruned": self.selection_pruned, "dest_parent": self.dest_parent,
                "dest_dc": self.dest_dc,
                "job": None if not j else {k: j[k] for k in ("kind", "state", "done", "total", "log", "result")},
                "can_undo": bool(self.last_run and not self.last_run.get("dry_run") and not self.last_run.get("undone")
                                 and self.last_run.get("counts", {}).get("created"))}

    # -- actions ---------------------------------------------------------------
    def _require_idle(self):
        """Call with self.lock held. A background apply/undo thread uses the target
        backend object outside the lock (see start_job), so swapping or closing it out
        from under a running job - via connect/disconnect/demo toggle - could hand the
        job a disconnected session mid-write, or point a later Undo at the wrong
        vCenter entirely. Refuse the switch instead of racing it."""
        if self.job and self.job["state"] == "running":
            raise ApiError("Another operation is still running.", 409)

    def _set(self, role, backend, kind):
        s = self.side[role]
        if s["backend"]:
            s["backend"].close()
        s.update(backend=backend, kind=kind, info=backend.info() if backend else None, inventory=None)
        self.plan = None
        if role == "source":
            self.selection, self.selection_pruned = {}, 0  # a new source backend invalidates any prior selection
            self.dest_parent, self.dest_dc = {}, {}
        else:
            self.target_snapshot = None  # a new target backend invalidates the cached preview snapshot
            self.last_run = None  # and any cached "what Undo would remove" - it described the OLD target

    def _prune_selection(self, inv):
        """Keep only selected paths that still exist in a freshly (re)captured source
        inventory, dropping the rest; never silently keep acting on a stale selection."""
        valid = {d["name"]: {tuple(f) for f in d["folders"]} for d in inv["datacenters"]}
        cleaned, dropped = {}, 0
        for dc, paths in self.selection.items():
            kept = [p for p in paths if dc in valid and tuple(p) in valid[dc]]
            dropped += len(paths) - len(kept)
            if kept:
                cleaned[dc] = kept
        self.selection, self.selection_pruned = cleaned, dropped
        # a parent for a datacenter that is gone from this capture would make every plan raise
        self.dest_parent = {dc: p for dc, p in self.dest_parent.items() if dc in valid}
        self.dest_dc = {dc: t for dc, t in self.dest_dc.items() if dc in valid}

    def start_demo(self):
        with self.lock:
            self._require_idle()
            self.close()
            self.reset()
            self.demo = True
            self._set("source", DemoBackend("source"), "demo")
            self._set("target", DemoBackend("target"), "demo")

    def stop_demo(self):
        with self.lock:
            self._require_idle()
            if self.demo_locked:
                raise ApiError("This server was started with --host for LAN demo viewing. Leaving demo "
                               "mode is disabled here, since a real vCenter connection would send its "
                               "password across the network unencrypted.", 403)
            self.close()
            self.demo = False
            self.reset()

    def connect(self, role, b):
        from .vcenter import VCenterBackend
        if self.demo:
            raise ApiError("Leave demo mode before connecting to a real vCenter.")
        host, user, pw = (b.get("host") or "").strip(), (b.get("user") or "").strip(), b.get("password") or ""
        if not host or not user or not pw:
            raise ApiError("Host, username and password are all required.")
        if re.search(r"[\x00-\x1f\x7f]", host) or re.search(r"[\x00-\x1f\x7f]", user):
            raise ApiError("Host and username must not contain control characters.")
        with self.lock:
            self._require_idle()
        port = int(b.get("port") or 443)
        backend = VCenterBackend(host, user, pw, port=port, insecure=bool(b.get("insecure")))
        with self.lock:
            try:
                self._require_idle()
                other = self.side["target" if role == "source" else "source"]
                if other["info"] and other["info"].get("host") == backend.info()["host"] and other["kind"] == "live":
                    raise ApiError("Source and target are the same vCenter. Pick two different ones.")
                self._set(role, backend, "live")
            except Exception:
                backend.close()
                raise

    def disconnect(self, role):
        with self.lock:
            self._require_idle()
            self._set(role, None, None)

    def capture(self, role):
        with self.lock:
            s = self.side[role]
            if not s["backend"]:
                raise ApiError("%s is not connected." % role.title())
            s["inventory"] = s["backend"].capture()
            self.plan = None
            if role == "source":
                self._prune_selection(s["inventory"])
            return s["inventory"]

    def load_capture(self, inv):
        with self.lock:
            if self.demo:
                raise ApiError("Leave demo mode to load a capture file.")
            try:
                validate_inventory(inv)
            except InventoryError as e:
                raise ApiError(str(e))
            s = self.side["source"]
            if s["backend"]:
                s["backend"].close()
            s.update(backend=None, kind="file", info={**inv["vcenter"], "from_file": True}, inventory=inv)
            self.plan = None
            self._prune_selection(inv)

    def select(self, selection):
        """Replace the set of source folders chosen for replication. ``selection`` comes
        from the browser, so every bit of its shape and content is checked against the
        current source capture before it is trusted."""
        with self.lock:
            src = self.side["source"]
            if not src["inventory"]:
                raise ApiError("Capture the source first.")
            if not isinstance(selection, dict):
                raise ApiError("Malformed selection.")
            valid = {d["name"]: {tuple(f) for f in d["folders"]} for d in src["inventory"]["datacenters"]}
            cleaned = {}
            for dc, paths in selection.items():
                if dc not in valid:
                    raise ApiError("Unknown datacenter: %s" % dc)
                if not isinstance(paths, list):
                    raise ApiError("Malformed selection.")
                out = []
                for p in paths:
                    if not (isinstance(p, list) and p and all(isinstance(s, str) and s for s in p)):
                        raise ApiError("Malformed selection.")
                    if tuple(p) not in valid[dc]:
                        raise ApiError("Folder not found in this capture: %s/%s" % (dc, "/".join(p)))
                    out.append(p)
                if out:
                    cleaned[dc] = out
            self.selection, self.selection_pruned, self.plan = cleaned, 0, None

    def set_dest_parent(self, dest_parent, dest_dc=None):
        """Replace the per-datacenter destination parent and, if given, the destination
        datacenter map ({source_dc: target_dc}) - together, so they never disagree. Comes from the browser, so shape
        and content are checked here; the folder names themselves are re-checked by the
        planner (length, blank, case conflict) like any other folder."""
        with self.lock:
            src = self.side["source"]
            if not src["inventory"]:
                raise ApiError("Capture the source first.")
            if not isinstance(dest_parent, dict):
                raise ApiError("Malformed destination parent.")
            known = {d["name"] for d in src["inventory"]["datacenters"]}
            cleaned = {}
            for dc, path in dest_parent.items():
                if dc not in known:
                    raise ApiError("Unknown datacenter: %s" % dc)
                if not isinstance(path, list) or not all(isinstance(x, str) for x in path):
                    raise ApiError("Malformed destination parent.")
                path = [x.strip() for x in path]
                if not path:
                    continue
                for seg in path:
                    if not seg:
                        raise ApiError("Destination parent folder names cannot be empty.")
                    if len(seg) > MAX_NAME_LEN:
                        raise ApiError("Destination parent folder names are limited to %d characters." % MAX_NAME_LEN)
                    if re.search(r"[\x00-\x1f\x7f/\\]", seg):
                        raise ApiError("Destination parent folder names cannot contain slashes or control characters.")
                cleaned[dc] = path
            dcs = self.dest_dc
            if dest_dc is not None:
                if not isinstance(dest_dc, dict):
                    raise ApiError("Malformed destination datacenter.")
                dcs = {}
                for dc, target in dest_dc.items():
                    if dc not in known:
                        raise ApiError("Unknown datacenter: %s" % dc)
                    if not isinstance(target, str) or re.search(r"[\x00-\x1f\x7f]", target):
                        raise ApiError("Malformed destination datacenter.")
                    if target and target != dc:
                        dcs[dc] = target
            self.dest_parent, self.dest_dc, self.plan = cleaned, dcs, None

    def snapshot_target(self):
        """Capture the target once for Select's live preview. Called when Select is first
        opened and from its "Re-read target" button only - never per checkbox click, and
        never consulted by make_plan()/start_job(), which always re-capture the target live
        immediately before a real run."""
        with self.lock:
            tgt = self.side["target"]["backend"]
            if not tgt:
                raise ApiError("The target must be connected.")
            self.target_snapshot = tgt.capture()
            return self.target_snapshot

    def set_prefs(self, patch):
        with self.lock:
            self.prefs = validate_prefs(self.prefs, patch)
            try:
                prefs_path().write_text(json.dumps(self.prefs), encoding="utf-8")
            except OSError:
                pass  # appearance only; a save failure here must never break the app
            return self.prefs

    def make_plan(self):
        with self.lock:
            src, tgt = self.side["source"], self.side["target"]
            if not src["inventory"]:
                raise ApiError("Capture the source first.")
            if not tgt["backend"]:
                raise ApiError("The target must be connected.")
            tgt["inventory"] = tgt["backend"].capture()  # always fresh
            # Always re-read self.selection here (never take a plan/selection the caller
            # computed earlier) so a real apply can never run against a stale selection.
            self.plan = build_plan(src["inventory"], tgt["inventory"], selection=self.selection,
                                   dest_parent=self.dest_parent, dest_dc=self.dest_dc)
            return self.plan

    def start_job(self, kind, dry_run=False):
        with self.lock:
            if self.job and self.job["state"] == "running":
                raise ApiError("Another operation is still running.", 409)
            tgt = self.side["target"]["backend"]
            if not tgt:
                raise ApiError("The target is not connected.")
            if kind == "apply":
                plan = self.make_plan()  # re-plan against the live target: never act on a stale plan
                total = plan["summary"]["create"]
            else:
                if not self.last_run:
                    raise ApiError("There is nothing to undo.")
                total = self.last_run["counts"]["created"]
            job = {"kind": kind, "state": "running", "done": 0, "total": total, "log": [], "result": None}
            self.job = job

        def progress(done, total, entry):
            job["done"], job["total"] = done, total
            job["log"].append({"result": entry["result"], "message": entry["message"]})

        def run():
            try:
                if kind == "apply":
                    res = executor.execute(plan, tgt, dry_run=dry_run, progress=progress)
                    if not dry_run:  # a dry run (incl. one after a real apply) must never replace last_run
                        self.last_run = res
                else:
                    res = executor.rollback(self.last_run, tgt, progress=progress)
                    if res["ok"]:  # a failed/partial rollback must keep the Undo button available to retry
                        self.last_run["undone"] = True
                with self.lock:  # refresh the plan first, so "done" always comes with the new truth
                    try:
                        self.make_plan()
                        # make_plan() just re-captured the target live - reuse that same capture as the
                        # workspace's read-only reference tree, so it and the plan/preview never disagree
                        self.target_snapshot = self.side["target"]["inventory"]
                    except Exception:
                        pass
                job["result"] = res
                job["state"] = "done"
            except Exception as e:  # keep the UI informed instead of dying silently
                job["result"], job["state"] = {"error": str(e)}, "error"

        threading.Thread(target=run, daemon=True).start()


def make_server(state, token, port=0, host="127.0.0.1"):
    if host != "127.0.0.1":
        # Belt-and-braces: serve()'s own --host/--demo check only runs once at startup, but
        # the token holder can call POST /api/demo {"enable": false} at any time afterwards.
        # Locking it here, at the one place a non-loopback bind is actually created, closes
        # that regardless of which caller stood the server up (serve(), a test, embedding).
        state.demo_locked = True
    # Host headers the server accepts, beyond "localhost" and "127.0.0.1": when bound
    # non-loopback, a legitimate remote browser sends Host: <our LAN IP or hostname>.
    # DNS-rebinding needs an attacker-controlled *hostname* to point at us, so IP
    # literals are always safe to accept here, and our own hostname/FQDN is too.
    extra_hosts = set()
    if host not in ("127.0.0.1", "0.0.0.0"):
        extra_hosts.add(host)
    if host != "127.0.0.1":
        try:
            extra_hosts.add(socket.gethostname().lower())
            extra_hosts.add(socket.getfqdn().lower())
        except OSError:
            pass

    class Handler(BaseHTTPRequestHandler):
        server_version = "vcfa"
        timeout = 30  # drop a connection that never finishes sending its request/headers

        def log_message(self, *a):
            pass

        def _send(self, code, body, ctype="application/json", extra=None):
            data = body if isinstance(body, bytes) else (
                body.encode() if isinstance(body, str) else json.dumps(body).encode())
            self.send_response(code)
            self.send_header("Content-Type", ctype + ("; charset=utf-8" if "json" in ctype or "text" in ctype else ""))
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Security-Policy",
                             "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def _authed(self, query):
            h = self.headers.get("Host", "").rsplit(":", 1)[0].strip("[]")
            ok = h in ("127.0.0.1", "localhost") or h.lower() in extra_hosts
            if not ok and host != "127.0.0.1":
                try:
                    ipaddress.ip_address(h)  # an IP literal can't be a rebound hostname
                    ok = True
                except ValueError:
                    pass
            if not ok:
                return False
            given = self.headers.get("X-VCFA-Token") or (query.get("t") or [""])[0]
            # compare_digest raises TypeError on a non-ASCII str (even unauthenticated,
            # since this runs before any try/except) - compare as bytes instead, which
            # accepts anything a client can actually send.
            return secrets.compare_digest(given.encode("utf-8", "surrogateescape"), token.encode())

        def do_GET(self):
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if u.path == "/":
                if not self._authed(q):
                    return self._send(403, "Open the exact link printed by the app (it contains a one-time key).", "text/plain")
                # Stamp the saved appearance prefs into the page before first paint (read by
                # theme.js, loaded synchronously in <head>) so a light-theme user never sees a
                # dark flash: CSP forbids an inline <script>, so this is a plain HTML attribute.
                page = (WEB / "index.html").read_text(encoding="utf-8")
                page = page.replace("__PREFS__", html.escape(json.dumps(state.prefs), quote=True))
                return self._send(200, page.encode("utf-8"), "text/html")
            if u.path in STATIC:
                return self._send(200, (WEB / u.path[1:]).read_bytes(), STATIC[u.path])
            if not u.path.startswith("/api/"):
                return self._send(404, "Not found", "text/plain")
            if not self._authed(q):
                return self._send(403, {"error": "Forbidden"})
            try:
                if u.path == "/api/state":
                    return self._send(200, state.view())
                if u.path == "/api/inventory":
                    role = (q.get("role") or ["source"])[0]
                    if role == "target":
                        # target_snapshot is also what the preview's statuses are built from (see
                        # view()) - prefer it so the workspace's tree and its "will be created" /
                        # "already exists" tags always describe the same capture, never two.
                        inv = state.target_snapshot or state.side["target"]["inventory"]
                    else:
                        inv = state.side[role]["inventory"] if role in state.side else None
                    if not inv:
                        raise ApiError("Nothing captured yet.", 404)
                    return self._send(200, inv)
                if u.path == "/api/export":
                    role, fmt = (q.get("role") or ["source"])[0], (q.get("format") or ["json"])[0]
                    inv = state.side[role]["inventory"] if role in state.side else None
                    if not inv:
                        raise ApiError("Nothing captured yet.", 404)
                    # host can come from a user-typed Connect field or an untrusted loaded capture
                    # file, so it is never safe to drop straight into a header value (CRLF would
                    # let it inject arbitrary response headers) or a quoted filename (a literal
                    # quote would end the string early) - allowlist what a filename actually needs.
                    host = re.sub(r"[^A-Za-z0-9._-]", "_", str(inv["vcenter"].get("host") or ""))[:100] or "vcenter"
                    if fmt == "csv":
                        return self._send(200, to_csv(inv), "text/csv", {
                            "Content-Disposition": 'attachment; filename="%s.inventory.csv"' % host})
                    return self._send(200, json.dumps(inv, indent=2), "application/json", {
                        "Content-Disposition": 'attachment; filename="%s.capture.json"' % host})
                raise ApiError("Unknown endpoint.", 404)
            except ApiError as e:
                self._send(e.status, {"error": str(e)})
            except Exception as e:  # e.g. a loaded capture malformed enough to break to_csv
                print("Unexpected error:", type(e).__name__, e, file=sys.stderr)
                self._send(500, {"error": "Unexpected error: %s" % type(e).__name__})

        def do_POST(self):
            u = urlparse(self.path)
            if not self._authed(parse_qs(u.query)):
                return self._send(403, {"error": "Forbidden"})
            try:
                n = max(0, int(self.headers.get("Content-Length") or 0))  # never read(-1): that blocks for EOF
                if n > 64 * 1024 * 1024:
                    raise ApiError("Request too large.", 413)
                body = json.loads(self.rfile.read(n) or b"{}")
                role = body.get("role")
                if role is not None and role not in ("source", "target"):
                    raise ApiError("Bad role.")
                p = u.path
                if p == "/api/demo":
                    state.start_demo() if body.get("enable", True) else state.stop_demo()
                elif p == "/api/connect":
                    state.connect(role, body)
                elif p == "/api/disconnect":
                    state.disconnect(role)
                elif p == "/api/capture":
                    state.capture(role)
                elif p == "/api/load-capture":
                    state.load_capture(body.get("inventory"))
                elif p == "/api/select":
                    state.select(body.get("selection"))
                elif p == "/api/dest-parent":
                    state.set_dest_parent(body.get("dest_parent"), body.get("dest_dc"))
                elif p == "/api/snapshot-target":
                    state.snapshot_target()
                elif p == "/api/prefs":
                    state.set_prefs(body.get("prefs") or {})
                elif p == "/api/plan":
                    state.make_plan()
                elif p == "/api/apply":
                    dry = bool(body.get("dry_run", True))
                    if not dry and body.get("confirm") != CONFIRM_APPLY:
                        raise ApiError("Type %s to confirm." % CONFIRM_APPLY)
                    state.start_job("apply", dry)
                elif p == "/api/undo":
                    if body.get("confirm") != CONFIRM_UNDO:
                        raise ApiError("Type %s to confirm." % CONFIRM_UNDO)
                    state.start_job("undo")
                else:
                    raise ApiError("Unknown endpoint.", 404)
                self._send(200, state.view())
            except ApiError as e:
                self._send(e.status, {"error": str(e)})
            except (BackendError, InventoryError, SelectionError) as e:
                self._send(400, {"error": str(e)})
            except json.JSONDecodeError:
                self._send(400, {"error": "Malformed request."})
            except Exception as e:  # never leak a traceback (or anything sensitive) to the page
                print("Unexpected error:", type(e).__name__, e, file=sys.stderr)
                self._send(500, {"error": "Unexpected error: %s" % type(e).__name__})

    return ThreadingHTTPServer((host, port), Handler)


def _lan_ip():
    """Best-effort LAN-facing IP: asking the OS which local address it would route
    a packet from, rather than gethostbyname(gethostname()), which on Windows often
    picks a VPN/Hyper-V adapter instead of the real LAN one. Sends no packet."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def serve(port=0, demo=False, open_browser=True, host="127.0.0.1"):
    if host != "127.0.0.1" and not demo:
        raise SystemExit(
            "Refusing to bind %s: this is plain HTTP, so the token (and any vCenter\n"
            "password you type in) would cross the network unencrypted. Only --demo\n"
            "is allowed on a non-loopback --host." % host)
    state, token = AppState(), secrets.token_urlsafe(24)
    if demo:
        state.start_demo()
    httpd = make_server(state, token, port, host)
    display_host = _lan_ip() if host == "0.0.0.0" else host
    url = "http://%s:%d/?t=%s" % (display_host, httpd.server_address[1], token)
    print("vcfa-folder-replication %s" % __version__)
    if host != "127.0.0.1":
        print("Reachable from your network at %s - plain HTTP, so only share this link\n"
              "over a network you trust (anyone with it can see this inventory).\n" % url)
    print("Open this link in your browser (Ctrl+C here to quit):\n\n    %s\n" % url)
    if open_browser:
        local_url = "http://127.0.0.1:%d/?t=%s" % (httpd.server_address[1], token)
        threading.Timer(0.5, lambda: webbrowser.open(local_url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nBye.")
    finally:
        state.close()
        httpd.server_close()
