# vcfa-folder-replication

*VCFA Folder Bridge* - capture the **VM folder structure** of one vCenter and selectively
recreate it on another. You pick exactly which folder trees get replicated; nothing is copied
by default. Works with **vCenter Server 8.0 and 9.0** (either direction), on **Linux and
Windows**, with a point-and-click GUI, a scriptable CLI, and a **demo mode** that needs no
vCenter at all.

A companion to **VCFA Import**, sharing its design language: Import moves VMs into VCF
Automation namespaces; this tool moves the *folder structure they live in*. The two are
independent - neither depends on the other or talks to it.

```
 vCenter 8.0 (source) ──read-only──▶ capture ──▶ select the folders you want ──▶ plan (diff) ──▶ create them ──▶ vCenter 9.0 (target)
```

## Quick start

**Try the demo first (no vCenter needed):**

```bash
vcfa-folders gui --demo
```

A guided walkthrough explains each step beside the screen. Two simulated vCenters (8.0 source, 9.0 target)
are used, so you can safely press every button, including Undo.

### Install

| Platform | Command |
|---|---|
| Linux / macOS | `./install.sh` (needs Python 3.10+; no root; installs a private virtualenv and a `vcfa-folders` command) |
| Windows | `powershell -ExecutionPolicy Bypass -File .\install.ps1` (needs Python 3.10+ from python.org; creates Desktop and Start Menu shortcuts) |
| Any (pip) | `pip install .` |

Then run `vcfa-folders` (or use the Windows shortcut). It opens the GUI in your browser.

## How it works

1. **Workspace**: connect the source and target vCenters (or load a previously saved capture file as the
   source) side by side, capture the source (read-only: every datacenter's VM folders and VMs; export as
   `.json`, re-loadable, or `.csv` for Excel - this doubles as an inventory report), then drag folders from
   the source pane onto any datacenter (or existing folder) in the target pane to choose what to replicate
   and where it lands. Dragging a
   folder includes everything inside it; its parent folders are pulled in automatically (they have to exist
   for the folder to be created at all) but are never added beyond what's needed. A `+`/`✕` button on each
   row does the same thing without dragging. **Nothing is selected by default** - a datacenter you don't
   touch here plays no part in the run at all, no matter what's on its target.
2. **Review the plan** (read-only): the target is re-read and each selected folder is labelled:

   | Label | Meaning | What happens |
   |---|---|---|
   | `+` create | missing on target | will be created |
   | `=` exists | already there | nothing |
   | `!` conflict | target has the same name differing only by letter case (or an illegal name) | **skipped** - never renamed or merged |
   | `-` blocked | inside a conflict | skipped |
   | `x` datacenter missing | a *selected* datacenter is not on the target | reported; **datacenters are never created** |
   | `.` only on target | in scope but outside your selection | left completely alone |

3. **Replicate**: a dry run shows exactly what would happen, then you type `REPLICATE` to run it. Afterwards the plan re-checks the target (against your current selection, re-read fresh - a real run never acts on a stale plan) so you can see everything now reads "exists".

## Safety design

- **Nothing is in scope unless you selected it.** The GUI starts every capture with nothing
  checked; the CLI refuses `plan`/`apply` unless you pass `--all` or `--only`. A real run always
  re-derives its plan from your current selection right before it writes anything, never from a
  plan built earlier in the session.
- **Only one write operation is ever used: create folder.** Nothing is renamed, moved, merged or deleted; VMs are never touched.
- Backends are **read-only by default**; writes only work inside an explicit code path used by the apply step (enforced in code and covered by tests).
- **Dry run first**, and a typed confirmation for the real run (`--yes` on the CLI).
- The target is **re-read immediately before the run and before each create**; anything that appeared meanwhile is skipped, never duplicated. The run **stops at the first error**.
- Every run writes an **audit log** (`~/.vcfa-folder-replication/logs`, or `%USERPROFILE%\.vcfa-folder-replication\logs` on Windows).
- **Undo** removes only the folders that run created, and only if they are still empty.
- Re-running is safe (idempotent): already-existing folders are simply skipped.
- The GUI server listens on **127.0.0.1 only by default**, requires a random per-run key, and checks the Host header. Passwords stay in memory and are never logged or saved. TLS certificates are verified unless you tick *Accept self-signed certificate*.
- `gui --demo --host 0.0.0.0` lets other machines on your network view the **demo** over plain HTTP (not allowed outside `--demo`, since the token - and, outside demo mode, your vCenter password - would otherwise cross the network unencrypted). The app prints the LAN URL to share; anyone with that link can see the inventory, so only use it on a network you trust.

### Recommended accounts

- **Source:** a read-only account (the built-in *Read-only* role is enough).
- **Target:** a dedicated account with only **Folder › Create folder** (and **Folder › Delete folder** if you want Undo) on the target datacenter's VM folder.

## Command line

```bash
vcfa-folders capture --host vc8.example.com --user svc-ro@vsphere.local -o vc8.capture.json   # or .csv
vcfa-folders plan  --source-file vc8.capture.json --target-host vc9.example.com --target-user svc-folders@vsphere.local --all
vcfa-folders plan  --source-file vc8.capture.json --target-host vc9.example.com --target-user svc-folders@vsphere.local --only "DC1:Production/Web"
vcfa-folders apply --source-file vc8.capture.json --target-host vc9.example.com --target-user svc-folders@vsphere.local --only "DC1:Production/Web"          # dry run
vcfa-folders apply --source-file vc8.capture.json --target-host vc9.example.com --target-user svc-folders@vsphere.local --only "DC1:Production/Web" --yes   # real run
vcfa-folders rollback --log ~/.vcfa-folder-replication/logs/apply-<time>.json --target-host vc9.example.com --target-user ... --yes
```

`plan` and `apply` require you to say what's in scope: pass `--all` to replicate the entire
source tree, or one or more repeatable `--only DATACENTER:path` to replicate specific folder
trees (each expands to that folder plus everything inside it; parent folders are added
automatically). A datacenter you don't mention in `--only` takes no part in the run.

**Choosing the destination datacenter.** By default a datacenter lands in the target datacenter of the
same name. `--dest-dc "DC1:DC-New"` (repeatable) sends it elsewhere. Several source datacenters may share
one destination; their folders are merged. In the GUI, use *Where folders land* in the target pane; the
destination applies to everything selected from that source datacenter.

**Nesting under a parent folder on the target.** By default folders are copied 1:1. Add
`--dest-parent "Migrated/SiteA"` (or `DATACENTER:path` to target one datacenter) to create
everything inside that folder instead: `Production/Web` lands at `Migrated/SiteA/Production/Web`.
The source tree keeps its own shape - it is prefixed, not re-rooted. The parent folders are
created if missing (and show in the plan as *destination parent*); if one differs from an existing
folder only by letter case it is a conflict and everything beneath it is skipped, as with any
folder. Undo removes a parent this run created once it is empty. In the GUI, pick or type the parent
folder under *Where folders land*, or drop onto a folder in the target tree.

Live source instead of a file: use `--source-host/--source-user`. Passwords are prompted for, or read from an environment variable named by `--source-password-env` / `--target-password-env`. Add `--source-insecure` / `--target-insecure` / `--insecure` for self-signed certificates. `--demo` works on `plan`, `apply` and `capture`.

## Scope and limits

- Replicates **folders** (the VM and Templates folder tree of each datacenter). The VM list is captured as inventory, but VMs are **not** moved or created.
- Destination datacenters must already exist on the target (this tool won't create them); their names need not match the source.
- VMs inside vApps are not listed in the inventory (a note is shown). Folder permissions, tags and custom attributes are not copied.
- Folder names are matched case-sensitively but a case-only difference is treated as a conflict, because vCenter will not allow both.

## Development

```bash
pip install -e ".[dev]"
python -m pytest
```

Layout: `model.py` (inventory format) · `backends.py` (interface + demo simulator) · `vcenter.py` (pyvmomi) · `planner.py` (pure diff) · `executor.py` (apply/rollback) · `server.py` + `web/` (GUI) · `cli.py`.

> **Status:** the core logic, GUI and CLI are covered by automated tests against the built-in simulator, and the
> vCenter backend is tested against a fake pyvmomi object model. It has **not yet been run against a real vCenter 8.0/9.0**
> - run the demo, then a `plan`/dry run against your lab first (both are read-only).
