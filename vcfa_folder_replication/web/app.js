'use strict';
/* VCFA Folder Bridge - GUI. No framework, no build step. All text from vCenter
   is inserted with textContent (never innerHTML), so odd folder names can't inject markup. */

const TOKEN = new URLSearchParams(location.search).get('t') || '';
let S = null;                       // server state
let view = 'connect';               // connect | capture | select | plan | apply
const ui = { form: { source: { port: 443 }, target: { port: 443 } }, mode: { source: 'live' }, dc: null, sel: null,
             q: '', filter: 'all', busy: null, confirm: '', undoConfirm: '', lastPruned: 0, open: {} };

const el = (tag, props, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c !== false && c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
};

async function api(path, body) {
  const opt = { headers: { 'X-VCFA-Token': TOKEN } };
  if (body !== undefined) { opt.method = 'POST'; opt.body = JSON.stringify(body); }
  const r = await fetch(path, opt);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ('Request failed (' + r.status + ')'));
  return data;
}
function toast(msg, good) {
  const t = el('div', { class: 'toast' + (good ? ' good' : '') }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), good ? 3500 : 9000);
}
async function act(label, fn) {
  ui.busy = label; render();
  try { const r = await fn(); if (r && r.version) S = r; }
  catch (e) { toast(e.message); }
  finally { ui.busy = null; }
  await refresh();
}
async function refresh() {
  S = await api('/api/state');
  if (S.selection_pruned && S.selection_pruned !== ui.lastPruned) {
    toast(plural(S.selection_pruned, 'selected folder') + ' no longer exist in this capture and were dropped.');
  }
  ui.lastPruned = S.selection_pruned || 0;
  const busy = S.job && S.job.state === 'running';
  if (busy) document.body.dataset.busy = '1'; else delete document.body.dataset.busy;
  render();
  if (busy) setTimeout(refresh, 400);
}

/* ---------- helpers ---------- */
const TAG = { create: ['ok', 'will be created'], exists: ['', 'already exists'], conflict: ['warn', 'conflict'],
              blocked: ['bad', 'blocked'], missing_dc: ['bad', 'datacenter missing'], extra: ['info', 'only on target'] };
const tagEl = (status, text) => { const [cls, title] = TAG[status];
  return el('span', { class: 'tag' + (cls ? ' ' + cls : ''), title }, text || title); };
const pstr = p => p.join('/');
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
function buildTree(paths) {
  const root = { children: new Map(), path: [] };
  for (const p of paths) { let n = root;
    p.forEach((seg, i) => { if (!n.children.has(seg)) n.children.set(seg, { name: seg, path: p.slice(0, i + 1), children: new Map() }); n = n.children.get(seg); }); }
  return root;
}
const sortedKids = n => [...n.children.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

/* ---------- selection (client side of /api/select) ---------- */
function dcFolders(dc) { const d = invCache && invCache.datacenters.find(x => x.name === dc); return d ? d.folders : []; }
function dcSelSet(dc) { return new Set((S.selection[dc] || []).map(pstr)); }
function checkState(dc, path) {
  const sel = dcSelSet(dc), p = pstr(path);
  if (sel.has(p)) return 'on';
  for (const s of sel) if (s.startsWith(p + '/')) return 'mid';
  return 'off';
}
function toggleNode(dc, path) {
  const p = pstr(path), folders = dcFolders(dc), sel = dcSelSet(dc);
  const turningOn = !sel.has(p);
  const result = [];
  for (const f of folders) {
    const fp = pstr(f);
    const within = fp === p || fp.startsWith(p + '/');
    if (within ? turningOn : sel.has(fp)) result.push(f);
  }
  const next = { ...S.selection };
  if (result.length) next[dc] = result; else delete next[dc];
  pushSelection(next);
}
function setAll(dc, on) {
  const next = { ...S.selection };
  if (on) next[dc] = dcFolders(dc).map(f => f.slice()); else delete next[dc];
  pushSelection(next);
}
function pushSelection(next) { act('sel', () => api('/api/select', { selection: next })); }
function selCounts(dc) {
  const d = invCache && invCache.datacenters.find(x => x.name === dc);
  if (!d) return { folders: 0, vms: 0 };
  const sel = dcSelSet(dc);
  return { folders: sel.size, vms: d.vms.filter(v => sel.has(pstr(v.path))).length };
}

/* ---------- shared: which-goes-where (route banner + two-column diff) ---------- */
function elHTML(tag, props, htmlStr) {
  // ONLY for small, fixed, non-user-data markup (the SVG glyphs below) - every piece of
  // text that comes from vCenter (folder/VM names) must keep going through el()/textContent.
  const e = el(tag, props);
  e.innerHTML = htmlStr;
  return e;
}
function crumbsEl(path) {
  const wrap = el('span', { class: 'crumbs' });
  path.forEach((seg, i) => {
    if (i > 0) wrap.append(el('span', { class: 'sep' }, '›'));
    wrap.append(el('span', { class: i === path.length - 1 ? 'leaf' : '' }, seg));
  });
  return wrap;
}
const MV_ICON = { create: '+', exists: '✓', conflict: '!', blocked: '!' };
function moveRow(a) {
  return el('div', { class: 'moverow' + (a.origin === 'ancestor' ? ' ancestor' : '') },
    el('span', { class: 'mv-icon' }, MV_ICON[a.status] || ''),
    crumbsEl(a.path),
    a.origin === 'ancestor' ? el('span', { class: 'tag', title: 'Pulled in automatically - it must exist before ' + pstr(a.path) + ' can be created' }, 'needed parent') : null,
    el('span', { class: 'grow' }),
    tagEl(a.status),
    a.reason ? el('span', { class: 'why' }, a.reason) : null);
}
function dcCounts(actions) {
  const c = { create: 0, exists: 0, conflict: 0, blocked: 0 };
  for (const a of actions) if (c[a.status] != null) c[a.status]++;
  return c;
}
function dcSummary(c) {
  const parts = [];
  if (c.create) parts.push(plural(c.create, 'folder') + ' to create');
  if (c.exists) parts.push(plural(c.exists, 'folder') + ' already there');
  if (c.conflict) parts.push(plural(c.conflict, 'conflict'));
  if (c.blocked) parts.push(c.blocked + ' blocked');
  return parts.length ? parts.join(' · ') : 'Nothing to do here';
}
function moveList(plan, opts) {
  /* plan: {actions, datacenters, extras} - every datacenter in the selection, in order, so
     "which folder, which direction, which DC" never needs a tab click to answer.
     opts: filter(status)->bool, showExtras, emptyText */
  opts = opts || {};
  const box = el('div', { class: 'movelist' });
  if (!plan.datacenters.length) { box.append(el('p', { class: 'muted', style: 'padding:8px' }, opts.emptyText || 'Nothing in scope.')); return box; }
  plan.datacenters.forEach(dc => {
    const all = plan.actions.filter(a => a.dc === dc.name);
    const shown = opts.filter ? all.filter(a => opts.filter(a.status)) : all;
    const group = el('div', { class: 'mv-group' },
      el('div', { class: 'mv-dc-head' }, el('span', {}, '🏢 ' + dc.name),
        dc.status === 'missing_dc' ? tagEl('missing_dc') : el('span', { class: 'muted' }, dcSummary(dcCounts(all)))));
    if (dc.status === 'missing_dc') group.append(el('p', { class: 'note warn' }, dc.reason));
    else if (!shown.length) group.append(el('p', { class: 'muted', style: 'padding:4px 8px;font-size:12px' }, 'Nothing matches the current filter.'));
    else shown.forEach(a => group.append(moveRow(a)));
    box.append(group);
  });
  if (opts.showExtras && plan.extras.length) {
    const d = el('details', { class: 'mv-extras' }, el('summary', {}, plural(plan.extras.length, 'folder') + ' on the target only — left alone'));
    plan.extras.forEach(e => d.append(el('div', { class: 'moverow' }, el('span', { class: 'mv-icon' }, '•'),
      el('span', { class: 'muted', style: 'flex:none' }, '🏢 ' + e.dc), crumbsEl(e.path))));
    box.append(d);
  }
  return box;
}
function dcMapFrom(pl) { return pl ? pl.datacenters.map((d) => [d.name, d.status === 'ok']) : null; }
function routeBanner(opts) {
  opts = opts || {};
  const src = S.source, tgt = S.target;
  const kindTag = (s) => s.kind === 'demo' ? ' · demo' : s.kind === 'file' ? ' · file' : '';
  const phase = -(Date.now() % 1100);
  const arrow = elHTML('div', { class: 'route-arrow', onclick: opts.onArrow || null },
    '<svg viewBox="0 0 110 22"><line class="fl" x1="2" y1="11" x2="96" y2="11" style="animation-delay:' + phase + 'ms"/><path class="hd" d="M94 5 L108 11 L94 17 Z"/></svg>');
  if (opts.label) arrow.append(el('small', {}, opts.label));
  const side = (cls, icon, title, host) => el('div', { class: 'route-side ' + cls }, el('span', { class: 'ric' }, icon),
    el('div', { class: 'rt' }, el('b', {}, title), el('span', { title: host }, host)));
  const wrap = el('div', {}, el('div', { class: 'route' },
    side('src', '📤', 'Source' + kindTag(src), (src.info && src.info.host) || '—'),
    arrow,
    side('tgt', '📥', 'Target' + kindTag(tgt), (tgt.info && tgt.info.host) || '—')));
  if (opts.dcMap && opts.dcMap.length) wrap.append(el('div', { class: 'route-dcs' },
    opts.dcMap.map(([name, onTarget]) => el('span', {}, el('b', {}, name), onTarget ? ' → on target' : el('span', { class: 'miss' }, ' → not on target')))));
  return wrap;
}

/* ---------- steps (sidebar nav + topbar) ---------- */
const STEPS = [
  ['connect', 'Connect', 'Connect vCenters', 'Pick the source and target vCenters.'],
  ['capture', 'Capture', 'Capture the source', 'Read every VM folder and VM from the source — read-only.'],
  ['select', 'Select', 'Choose what to replicate', 'Pick exactly which folder trees to copy. Nothing is selected by default.'],
  ['plan', 'Review plan', 'Review the plan', 'See exactly what will be created before anything changes.'],
  ['apply', 'Replicate', 'Replicate the folders', 'The only step that writes anything.'],
];
function reach(v) {
  const ready = S.source.connected && S.target.connected;
  return { connect: true, capture: ready, select: ready && !!S.source.captured,
           plan: ready && !!S.source.captured && S.selection_total > 0,
           apply: !!S.plan && !S.plan.nothing_selected }[v];
}
function renderNav() {
  const nav = document.getElementById('nav'); nav.replaceChildren();
  const idx = STEPS.findIndex(s => s[0] === view);
  STEPS.forEach(([v, name], i) => {
    const done = idx > i && reach(v);
    nav.append(el('button', { class: 'nav-item' + (view === v ? ' active' : ''), disabled: !reach(v),
      'aria-current': view === v ? 'step' : false, onclick: () => {
        if (v === 'select' && !S.has_target_snapshot && !ui.busy) {
          act('snap', () => api('/api/snapshot-target', {})).then(() => { view = 'select'; render(); });
        } else { view = v; render(); }
      } },
      el('span', { class: 'nav-step' + (done ? ' done' : '') }, done ? '✓' : String(i + 1)),
      el('span', { class: 'name' }, name)));
  });
}
function renderTopbar() {
  const tb = document.getElementById('topbar'); tb.replaceChildren();
  const [, , title, sub] = STEPS.find(s => s[0] === view);
  tb.append(el('div', { class: 'grow' }, el('h1', {}, title), el('p', { class: 'sub' }, sub)),
    S.demo ? el('span', { class: 'pill demo' }, 'DEMO MODE') : null,
    el('span', { class: 'muted', style: 'font-size:11.5px' }, 'v' + S.version));
}
function renderSideFoot() {
  const sf = document.getElementById('side-foot'); sf.replaceChildren(
    el('div', {}, 'Only ever creates empty folders (and, on Undo, removes just what it created, while still empty). Never touches a VM.'));
}

/* ---------- connect ---------- */
function endpointCard(role) {
  const s = S[role], f = ui.form[role], isSrc = role === 'source';
  const title = isSrc ? 'Source vCenter' : 'Target vCenter';
  const card = el('div', { class: 'card' },
    el('div', { class: 'card-h' }, el('h3', {}, (isSrc ? '① ' : '② ') + title)),
    el('div', { class: 'card-b' }, el('p', { class: 'hint', style: 'margin-top:0' },
      isSrc ? 'Where the folder structure is read FROM (read-only).' : 'Where the folders will be created.')));
  const body = card.lastChild;
  if (s.connected) {
    const i = s.info || {};
    body.append(el('div', { class: 'row', style: 'gap:18px' },
      el('div', {}, el('div', { class: 'hint' }, 'Host'), el('b', {}, i.host || '')),
      el('div', {}, el('div', { class: 'hint' }, 'Version'), tagEl('exists', 'vCenter ' + (i.version || '?')), i.build ? ' build ' + i.build : ''),
      el('div', {}, el('div', { class: 'hint' }, 'Source'), s.kind === 'live' ? 'Live connection' : s.kind === 'demo' ? 'Simulated (demo)' : 'Capture file')));
    (i.warnings || []).forEach(w => body.append(el('div', { class: 'note warn' }, w)));
    if (!S.demo) body.append(el('div', { class: 'row mt' }, el('button', { class: 'btn', onclick: () => act('d', () => api('/api/disconnect', { role })) }, 'Disconnect')));
    return card;
  }
  if (isSrc) body.append(el('div', { class: 'tabs' },
    ['live', 'file'].map(m => el('button', { class: 'chip' + (ui.mode.source === m ? ' on' : ''), onclick: () => { ui.mode.source = m; render(); } },
      m === 'live' ? 'Connect to vCenter' : 'Load a capture file'))));
  if (isSrc && ui.mode.source === 'file') {
    body.append(el('p', { class: 'hint' }, 'Use a .json file saved earlier with the Export button (handy when the two vCenters cannot be reached from the same place).'),
      el('input', { type: 'file', class: 'input', accept: '.json,application/json', 'aria-label': 'Capture file', onchange: async e => {
        const file = e.target.files[0]; if (!file) return;
        let inv; try { inv = JSON.parse(await file.text()); } catch { return toast('That file is not valid JSON.'); }
        act('load', () => api('/api/load-capture', { inventory: inv })); } }));
    return card;
  }
  const inp = (k, lbl, type, ph) => [el('label', { for: role + k }, lbl),
    el('input', { id: role + k, class: 'input', type: type || 'text', value: f[k] ?? '', placeholder: ph || '', autocomplete: k === 'password' ? 'off' : 'on',
      oninput: e => { f[k] = e.target.value; } })];
  body.append(...inp('host', 'vCenter address', 'text', 'vcenter.example.com'), ...inp('user', 'Username', 'text', 'administrator@vsphere.local'),
    ...inp('password', 'Password', 'password'),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: !!f.insecure, onchange: e => { f.insecure = e.target.checked; } }),
      el('span', {}, 'Accept self-signed certificate ', el('span', { class: 'faint' }, '(only if you trust this vCenter; the connection is still encrypted)'))),
    el('div', { class: 'row mt' }, el('button', { class: 'btn primary', disabled: !!ui.busy, onclick: () => {
      const body = { role, host: f.host, user: f.user, password: f.password, port: f.port, insecure: !!f.insecure };
      act('c-' + role, async () => { const r = await api('/api/connect', body); f.password = ''; return r; }); } },
      ui.busy === 'c-' + role ? [el('span', { class: 'spinner' }), ' Connecting…'] : 'Connect')),
    el('p', { class: 'hint' }, 'Tip: use an account with only read access for the source, and a dedicated account with just the "Folder › Create folder" privilege for the target.'));
  return card;
}
function renderConnect(m) {
  if (!S.demo) m.append(el('div', { class: 'card hero' },
    el('div', { class: 'card-h' }, el('h2', {}, 'Welcome to Folder Bridge')),
    el('div', { class: 'card-b' },
      el('p', {}, 'This tool reads the VM folder tree from one vCenter and recreates exactly the folders ',
        el('b', {}, 'you choose'), ' on another — vCenter 8.0 or 9.0, in either direction. It shows you exactly what it will do before it does anything.'),
      el('div', { class: 'row mt' }, el('button', { class: 'btn primary', onclick: () => act('demo', () => api('/api/demo', { enable: true })) }, '▶ Try demo mode'),
        el('span', { class: 'muted' }, 'No vCenter needed — two simulated environments with a guided walkthrough.')),
      el('div', { class: 'note info mt' }, el('b', {}, 'Safety promise:'), ' this tool only ever creates empty folders you selected (and, on Undo, removes folders ',
        'it created that are still empty). It never renames, moves or deletes anything else, and never touches VMs. Credentials stay in memory on this computer.'))));
  m.append(el('div', { class: 'grid2', style: 'display:grid;grid-template-columns:1fr 1fr;gap:16px' }, endpointCard('source'), endpointCard('target')));
  const ready = S.source.connected && S.target.connected;
  m.append(el('div', { class: 'row end' }, ready ? tagEl('create', '✓ Both sides ready') : el('span', { class: 'muted' }, 'Connect both sides to continue'),
    el('button', { class: 'btn primary', disabled: !ready, onclick: () => { view = 'capture'; render(); } }, 'Next: Capture →')));
}

/* ---------- capture ---------- */
function kpisRow(sum) {
  return el('div', { class: 'kpis' }, [['datacenters', 'datacenter'], ['folders', 'folder'], ['vms', 'VM']].map(([k, w]) =>
    el('div', { class: 'kpi' }, el('div', { class: 'v' }, sum[k]), el('div', { class: 'l' }, k === 'vms' ? 'virtual machines' : w + 's'))));
}
let invCache = null;
async function loadInv(role) { invCache = await api('/api/inventory?role=' + role); }

function treeView(dcInv, opts) {
  /* opts: onSelect(path), q, checkbox:{state(path),onToggle(path)}, keyPrefix.
     For "which folder goes where" views see moveList() above - this one is plain browsing. */
  const q = (opts.q || '').toLowerCase();
  const vmsBy = new Map(); for (const v of dcInv.vms) { const k = pstr(v.path); (vmsBy.get(k) || vmsBy.set(k, []).get(k)).push(v); }
  const paths = dcInv.folders;
  let keep = null;
  if (q) { keep = new Set();
    for (const p of paths) { const hit = pstr(p).toLowerCase().includes(q) || (vmsBy.get(pstr(p)) || []).some(v => v.name.toLowerCase().includes(q));
      if (hit) for (let i = 1; i <= p.length; i++) keep.add(pstr(p.slice(0, i))); } }
  const root = buildTree(paths), box = el('div', { class: 'tree', role: 'tree' });
  const draw = (n, into, depth) => {
    for (const k of sortedKids(n)) {
      if (keep && !keep.has(pstr(k.path))) continue;
      const vc = (vmsBy.get(pstr(k.path)) || []).length;
      const hasKids = [...k.children.keys()].length > 0;
      const selected = ui.sel && pstr(ui.sel) === pstr(k.path);
      const row = [el('span', { class: 'caret' }, hasKids ? '▸' : '')];
      if (opts.checkbox) {
        const cb = el('input', { type: 'checkbox', 'aria-label': 'Select ' + k.name,
          onclick: e => { e.stopPropagation(); opts.checkbox.onToggle(k.path); } });
        const cs = opts.checkbox.state(k.path);
        cb.checked = cs !== 'off'; cb.indeterminate = cs === 'mid';
        row.push(cb);
      }
      row.push(el('span', { class: 'nm', onclick: () => opts.onSelect && opts.onSelect(k.path) }, '📁 ' + k.name));
      if (vc) row.push(el('span', { class: 'cnt' }, plural(vc, 'VM')));
      const cls = 'tnode' + (selected ? ' sel' : '');
      const line = el('div', { class: cls }, row);
      if (hasKids) {
        const nk = (opts.keyPrefix || '') + '\u0000' + pstr(k.path);
        const openState = q ? true : (nk in ui.open ? ui.open[nk] : depth < 2);
        const d = el('details', { open: openState, ontoggle: e => { ui.open[nk] = e.target.open; } }, el('summary', {}, line));
        draw(k, d, depth + 1); into.append(d);
      } else into.append(line);
    }
  };
  draw(root, box, 0);
  const rootVms = vmsBy.get('') || [];
  if (rootVms.length && !q) box.prepend(el('div', { class: 'tnode', style: 'margin-left:0', onclick: () => opts.onSelect && opts.onSelect([]) },
    el('span', { class: 'nm' }, '🗂 (datacenter root)'), el('span', { class: 'cnt' }, plural(rootVms.length, 'VM'))));
  if (!box.children.length) box.append(el('p', { class: 'muted', style: 'padding:8px' }, q ? 'Nothing matches your search.' : 'No folders.'));
  return box;
}
function vmPanel(dcInv) {
  const here = ui.sel ? dcInv.vms.filter(v => pstr(v.path) === pstr(ui.sel)) : [];
  const head = el('h3', {}, ui.sel ? (ui.sel.length ? pstr(ui.sel) : '(datacenter root)') : 'Select a folder');
  if (!ui.sel) return el('div', {}, head, el('p', { class: 'muted' }, 'Click a folder on the left to see the virtual machines inside it.'));
  if (!here.length) return el('div', {}, head, el('p', { class: 'muted' }, 'No VMs directly in this folder.'));
  return el('div', {}, head, el('div', { class: 'table-wrap' }, el('table', { class: 't' }, el('thead', {}, el('tr', {}, ['Name', 'Power', 'Guest OS'].map(h => el('th', {}, h)))),
    el('tbody', {}, here.map(v => el('tr', {}, el('td', {}, v.name + (v.template ? ' (template)' : '')), el('td', {}, (v.power || '').replace('powered', '')), el('td', {}, v.guest || '')))))));
}
function dcTabs(inv, rerender) {
  if (!ui.dc || !inv.datacenters.some(d => d.name === ui.dc)) ui.dc = inv.datacenters[0] && inv.datacenters[0].name;
  return el('div', { class: 'tabs' }, inv.datacenters.map(d => el('button', { class: 'chip' + (d.name === ui.dc ? ' on' : ''),
    onclick: () => { ui.dc = d.name; ui.sel = null; rerender(); } }, '🏢 ' + d.name)));
}
function searchBox(value, onInput) {
  return el('input', { type: 'search', class: 'input', placeholder: 'Search folders or VMs…', 'aria-label': 'Search', value,
    oninput: e => { const c = e.target.selectionStart; onInput(e.target.value); const n = document.querySelector('input[type=search]'); if (n) { n.focus(); n.setSelectionRange(c, c); } } });
}
function renderCapture(m) {
  const s = S.source;
  m.append(routeBanner({}));
  m.append(el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h2', {}, 'Capture the source inventory')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Reads every datacenter’s VM folders and VMs from ', el('b', {}, s.info.host), '. This is ', el('b', {}, 'read-only'), ' — nothing is changed.'),
      el('div', { class: 'row mt' },
        s.kind !== 'file' && el('button', { class: 'btn primary', disabled: !!ui.busy, onclick: () => act('cap', async () => { const r = await api('/api/capture', { role: 'source' }); await loadInv('source'); return r; }) },
          ui.busy === 'cap' ? [el('span', { class: 'spinner' }), ' Capturing…'] : (s.captured ? 'Capture again' : 'Capture inventory')),
        s.captured && [el('a', { class: 'btn', href: '/api/export?role=source&format=json&t=' + TOKEN, download: true }, '⬇ Save capture (.json)'),
          el('a', { class: 'btn', href: '/api/export?role=source&format=csv&t=' + TOKEN, download: true }, '⬇ Spreadsheet (.csv)')]))));
  if (s.captured) {
    if (!invCache) { loadInv('source').then(render); return; }
    const card = el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h3', {}, 'What was found')), el('div', { class: 'card-b' }, kpisRow(s.captured)));
    const body = card.lastChild;
    ((s.info && s.info.warnings) || []).forEach(w => body.append(el('div', { class: 'note warn' }, w)));
    body.append(dcTabs(invCache, render), searchBox(ui.q, v => { ui.q = v; render(); }));
    const dc = invCache.datacenters.find(d => d.name === ui.dc);
    if (dc) body.append(el('div', { class: 'tree-wrap mt' },
      treeView(dc, { q: ui.q, onSelect: p => { ui.sel = p; render(); }, keyPrefix: 'cap:' + dc.name }), vmPanel(dc)));
    m.append(card);
  }
  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'connect'; render(); } }, '← Back'),
    el('button', { class: 'btn primary', disabled: !s.captured, onclick: () => act('snap', async () => {
      const r = await api('/api/snapshot-target', {}); view = 'select'; return r; }) }, 'Next: Select folders →')));
}

/* ---------- select ---------- */
function renderSelect(m) {
  const total = S.selection_total;
  m.append(routeBanner({ dcMap: dcMapFrom(S.preview), label: total ? plural(total, 'folder') + ' selected' : '' }));
  const card = el('div', { class: 'card' },
    el('div', { class: 'card-h' }, el('h2', {}, 'Choose what to replicate'), el('span', { class: 'muted' }, 'Nothing copies unless you pick it.')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Check the folders you want recreated on ', el('b', {}, S.target.info.host), '. Checking a folder includes everything inside it; ',
        'its parent folders are pulled in automatically so it can actually be created — those show as italic, "required parent" below.')));
  const body = card.lastChild;
  if (!invCache) { loadInv('source').then(render); body.append(el('p', { class: 'muted' }, 'Loading…')); m.append(card); return; }
  body.append(dcTabs(invCache, render));
  const dc = invCache.datacenters.find(d => d.name === ui.dc);
  if (dc) {
    const c = selCounts(dc.name);
    body.append(el('div', { class: 'row', style: 'margin:4px 0 10px' },
      c.folders ? tagEl('create', plural(c.folders, 'folder') + ' selected · ' + plural(c.vms, 'VM')) : el('span', { class: 'muted' }, 'Nothing selected in this datacenter'),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn sm', onclick: () => setAll(dc.name, true) }, 'Select all'),
      el('button', { class: 'btn sm ghost', onclick: () => setAll(dc.name, false) }, 'Clear')),
      searchBox(ui.q, v => { ui.q = v; render(); }),
      el('div', { class: 'tree-wrap mt' },
        treeView(dc, { q: ui.q, onSelect: p => { ui.sel = p; render(); }, keyPrefix: 'sel:' + dc.name,
          checkbox: { state: p => checkState(dc.name, p), onToggle: p => toggleNode(dc.name, p) } }),
        vmPanel(dc)));
  }
  m.append(card);

  const pv = S.preview;
  const prevCard = el('div', { class: 'card' },
    el('div', { class: 'card-h' }, el('h3', {}, 'Live preview — what would land on the target'),
      el('span', { class: 'tools' }, el('button', { class: 'btn sm', disabled: !!ui.busy,
        onclick: () => act('snap', () => api('/api/snapshot-target', {})) },
        S.has_target_snapshot ? '↻ Re-read target' : 'Read target now'))));
  const pbody = el('div', { class: 'card-b' });
  prevCard.append(pbody);
  if (!S.has_target_snapshot) {
    pbody.append(el('p', { class: 'muted' }, ui.busy === 'snap' ? 'Reading the target…' : 'Reads the target once (never per click) so you can see, live, exactly which of your selected folders already exist there.'));
  } else if (!pv || !total) {
    pbody.append(el('p', { class: 'muted' }, 'Check a folder above to see, datacenter by datacenter, exactly which folders would be created on the target.'));
  } else {
    pbody.append(moveList(pv, {}));
  }
  m.append(prevCard);

  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'capture'; render(); } }, '← Back'),
    total ? el('button', { class: 'btn primary', disabled: !!ui.busy, onclick: () => act('plan', async () => { const r = await api('/api/plan', {}); view = 'plan'; return r; }) },
      'Next: Build plan (' + plural(total, 'folder') + ') →')
      : el('span', { class: 'muted' }, 'Select at least one folder to continue')));
}

/* ---------- plan ---------- */
const KPI_COLOR = { create: 'var(--ok)', exists: 'var(--muted)', conflict: 'var(--warn)', blocked: 'var(--bad)', missing_dc: 'var(--bad)', extra: 'var(--accent)' };
function renderPlan(m) {
  const p = S.plan;
  if (!p) { m.append(el('div', { class: 'card' }, el('div', { class: 'card-b' }, el('p', {}, 'No plan yet.'),
    el('button', { class: 'btn primary mt', onclick: () => act('plan', () => api('/api/plan', {})) }, 'Build plan')))); return; }
  m.append(routeBanner({ dcMap: dcMapFrom(p), label: p.nothing_selected ? '' : plural(p.summary.create, 'to create'),
    onArrow: p.nothing_selected ? null : () => { ui.filter = 'create'; render(); } }));
  if (p.nothing_selected) {
    m.append(el('div', { class: 'card' }, el('div', { class: 'card-b' },
      el('div', { class: 'callout warn' }, el('div', { class: 'ic' }, '!'),
        el('div', {}, el('h3', {}, 'Nothing selected'), el('p', {}, 'Go back to Select and choose at least one folder.'))))));
    m.append(el('div', { class: 'row end' }, el('button', { class: 'btn primary', onclick: () => { view = 'select'; render(); } }, '← Back to Select')));
    return;
  }
  const c = p.summary;
  const FILTER_FOR = { create: 'create', exists: 'exists', conflict: 'issues', blocked: 'issues' };
  const card = el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h2', {}, 'Review the plan')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Comparing ', el('b', {}, p.source_host), ' → ', el('b', {}, p.target_host), ' for the ',
        el('b', {}, plural(S.selection_total, 'folder')), ' you selected across ', el('b', {}, plural(p.datacenters.length, 'datacenter')),
        '. The target was just re-read, so this is up to date. ', el('b', {}, 'Nothing has been changed yet.')),
      el('div', { class: 'kpis' }, [['create', 'to create'], ['exists', 'already exist'], ['conflict', 'conflicts'], ['blocked', 'blocked'],
        ['missing_dc', 'datacenters missing'], ['extra', 'only on target']].map(([k, l]) =>
        el('div', { class: 'kpi' + (FILTER_FOR[k] ? ' link' : ''), style: '--c:' + KPI_COLOR[k],
          onclick: FILTER_FOR[k] ? () => { ui.filter = FILTER_FOR[k]; render(); } : null },
          el('div', { class: 'v' }, c[k]), el('div', { class: 'l' }, l))))));
  const body = card.lastChild;
  p.datacenters.filter(d => d.status === 'missing_dc').forEach(d => body.append(el('div', { class: 'note warn' }, tagEl('missing_dc', d.name), ' ' + d.reason)));
  if (c.conflict || c.blocked) body.append(el('div', { class: 'note warn' }, 'Conflicts and blocked folders are ', el('b', {}, 'skipped'), ' (the tool never renames or merges). Fix the name on the target in vCenter, then rebuild the plan.'));
  const filt = [['all', 'Everything'], ['create', 'To create'], ['exists', 'Existing'], ['issues', 'Problems']];
  body.append(el('div', { class: 'tabs' }, filt.map(([k, l]) => el('button', { class: 'chip' + (ui.filter === k ? ' on' : ''), onclick: () => { ui.filter = k; render(); } }, l))));
  const filter = ui.filter === 'all' ? null : ui.filter === 'issues' ? st => ['conflict', 'blocked'].includes(st) : st => st === ui.filter;
  body.append(moveList(p, { filter, showExtras: true }));
  m.append(card);
  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'select'; render(); } }, '← Back to Select'),
    el('button', { class: 'btn', onclick: () => act('plan', () => api('/api/plan', {})) }, '↻ Rebuild plan'),
    el('button', { class: 'btn primary', onclick: () => { view = 'apply'; render(); } }, 'Next: Replicate →')));
}

/* ---------- apply ---------- */
function logBox(job) {
  const box = el('div', { class: 'log', role: 'log' }, (job.log || []).map(l => el('div', { class: 'ln ' + l.result }, l.message)));
  setTimeout(() => { box.scrollTop = box.scrollHeight; }); return box;
}
function renderApply(m) {
  const p = S.plan, n = p ? p.summary.create : 0, job = S.job, running = job && job.state === 'running';
  m.append(routeBanner({ dcMap: dcMapFrom(p), label: p ? plural(n, 'to create') : '' }));
  const card = el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h2', {}, 'Replicate the folders')));
  const body = el('div', { class: 'card-b' }); card.append(body);
  if (!p) { body.append(el('p', {}, 'Build a plan first.')); m.append(card); return; }
  body.append(el('p', {}, n ? [el('b', {}, plural(n, 'folder')), ' will be created on ', el('b', {}, p.target_host), '.'] : 'Nothing to create — the target already matches your selection (for everything that can be replicated).'),
    el('ul', { style: 'margin:.6rem 0 0;padding-left:1.1rem' }, el('li', {}, 'Only the folders you selected (and their required parents) are created. Nothing is renamed, moved or deleted. No VM is touched.'),
      el('li', {}, 'Right before the run the target is re-read, and your current selection is re-applied; anything that appeared in the meantime is skipped, never duplicated.'),
      el('li', {}, 'Every change is recorded in an audit log, and Undo can remove exactly what the most recent run created (only while still empty). An earlier run can still be undone from the CLI with ',
        el('code', {}, 'vcfa-folders rollback --log <file>'), '.')));
  if (n && !running) {
    body.append(el('div', { class: 'row mt' }, el('button', { class: 'btn', disabled: !!ui.busy, onclick: () => act('dry', () => api('/api/apply', { dry_run: true })) }, '1. Dry run (changes nothing)')));
    body.append(el('label', { for: 'cf' }, '2. When you are happy, type REPLICATE to enable the real run'),
      el('div', { class: 'row' }, el('input', { id: 'cf', class: 'input', type: 'text', value: ui.confirm, placeholder: 'REPLICATE', style: 'max-width:14rem', autocomplete: 'off',
        oninput: e => { ui.confirm = e.target.value; document.getElementById('go').disabled = ui.confirm.trim() !== 'REPLICATE'; } }),
        el('button', { id: 'go', class: 'btn primary', disabled: ui.confirm.trim() !== 'REPLICATE', onclick: () => act('apply', async () => { const r = await api('/api/apply', { dry_run: false, confirm: ui.confirm.trim() }); ui.confirm = ''; return r; }) },
          'Create ' + plural(n, 'folder'))));
  }
  if (job && job.kind) {
    const pct = job.total ? Math.round(100 * job.done / job.total) : (job.state === 'done' ? 100 : 0);
    const title = job.kind === 'undo' ? 'Undo' : (job.result && job.result.dry_run) ? 'Dry run' : 'Replication';
    body.append(el('h3', { class: 'mt' }, title, running ? ' — working…' : ''),
      el('div', { class: 'progress' }, el('i', { style: 'width:' + pct + '%' })), logBox(job));
    const r = job.result;
    if (job.state === 'error') body.append(el('div', { class: 'note warn' }, 'Stopped: ' + r.error));
    else if (r && job.state === 'done') {
      const k = r.counts, ok = r.ok !== false;
      body.append(el('div', { class: 'note' + (ok ? ' ok' : ' warn') }, ok ? '✓ ' : '⚠ ',
        r.kind === 'rollback' ? `${k.removed} removed, ${k.kept} kept (not empty), ${k.gone} already gone, ${k.failed} failed.`
          : r.dry_run ? `Dry run: ${k.would_create} folders would be created. Nothing was changed.`
          : `${k.created} created, ${k.skipped} skipped, ${k.failed} failed. ${r.aborted || ''}`,
        r.log_file ? el('div', { class: 'hint' }, 'Audit log: ' + r.log_file) : null));
      if (r.kind === 'apply' && !r.dry_run && ok) body.append(el('p', { class: 'hint' }, 'Tip: the plan above has been refreshed from the target — go back to "Review plan" to confirm your selected folders now show as existing.'));
    }
  }
  m.append(card);
  if (S.can_undo && !running) m.append(el('div', { class: 'card' }, el('div', { class: 'card-h' }, el('h3', {}, 'Undo this run')),
    el('div', { class: 'card-b' },
      el('p', {}, 'Removes only the folders the most recent run created, and only if they are still empty. Anything that has since received VMs or sub-folders is kept.'),
      el('div', { class: 'row mt' }, el('input', { class: 'input', type: 'text', placeholder: 'type UNDO', style: 'max-width:12rem', value: ui.undoConfirm, autocomplete: 'off',
        oninput: e => { ui.undoConfirm = e.target.value; document.getElementById('undo').disabled = ui.undoConfirm.trim() !== 'UNDO'; } }),
        el('button', { id: 'undo', class: 'btn danger', disabled: ui.undoConfirm.trim() !== 'UNDO', onclick: () => act('undo', async () => { const r = await api('/api/undo', { confirm: 'UNDO' }); ui.undoConfirm = ''; return r; }) }, 'Undo')))));
  m.append(el('div', { class: 'row end' }, el('button', { class: 'btn', onclick: () => { view = 'plan'; render(); } }, '← Back to plan')));
}

/* ---------- demo coach ---------- */
const COACH = {
  connect: ['Welcome to demo mode 👋', [
    'Both vCenters here are <b>simulated in memory</b>. The left one pretends to be <b>vCenter 8.0</b> (source) and the right one <b>vCenter 9.0</b> (target). No network traffic, nothing real is touched.',
    'In real use you would type an address, username and password into these two cards. Credentials are kept in memory only.',
    'The simulated source has 3 datacenters, 25+ folders and 20 VMs. The target is half-built on purpose, so you will see every kind of result.'],
    'Click <b>Next: Capture</b> to continue.'],
  capture: ['Step 1: capture (read-only)', [
    'Press <b>Capture inventory</b>. The tool lists every datacenter, every VM folder and every VM — it only <i>reads</i>.',
    'Click folders to see the VMs inside. Try the search box (e.g. <code>sql</code>).',
    '<b>Save capture</b> writes a .json file you can keep as documentation, or load later on another machine. The .csv opens in Excel.'],
    'When it looks right, click <b>Next: Select folders</b>.'],
  select: ['Step 2: choose what to replicate', [
    'Nothing is selected by default — copying the whole tree unconditionally is gone. Check exactly the folders you want.',
    'Checking a folder also includes everything inside it. Its parents are pulled in automatically (shown in italics on the plan) because they must exist first — you did not choose them, the tool needs them.',
    'Try selecting just <code>Production/Database/Oracle</code> in DC-East and watch the plan shrink to only that branch plus its two parents.'],
    'Pick at least one folder, then click <b>Next: Build plan</b>.'],
  plan: ['Step 3: the plan (still read-only)', [
    'The tool re-reads the target and compares <i>only the folders you selected</i>. Each one gets a label:',
    '<b>will be created</b> – missing on target.<br><b>already exists</b> – nothing to do.<br><b>conflict</b> – e.g. target has <code>development</code> but source has <code>Development</code>. Skipped, never renamed.<br><b>blocked</b> – inside a conflict, so skipped too.',
    '<b>datacenter missing</b> – a selected datacenter is not on the target at all. The tool never creates datacenters.',
    '<b>only on target</b> – anything in scope but outside your selection, left completely alone.'],
    'Use the filter tabs, then continue to <b>Replicate</b>.'],
  apply: ['Step 4: replicate (the only step that writes)', [
    'Do the <b>Dry run</b> first — it lists exactly what would happen and changes nothing.',
    'Then type <code>REPLICATE</code> and press <b>Create folders</b>. Watch the progress bar and log.',
    'Afterwards go back to <b>Review plan</b>: your selected folders should now say "already exists" (conflicts remain — they need a human decision).',
    'Finally try <b>Undo</b> — it removes just the folders this run created. Use <b>Reset demo</b> any time to start over.'],
    'On a real vCenter the exact same screens appear.'],
};
function renderCoach() {
  const c = document.getElementById('coach');
  c.hidden = !S.demo;
  if (!S.demo) return;
  const [title, paras, next] = COACH[view] || COACH.connect;
  const card = el('div', { class: 'card coach-card' }, el('div', { class: 'card-h' }, el('h3', {}, '🎓 ' + title)), el('div', { class: 'card-b' }));
  const body = card.lastChild;
  const html = (tag, h) => { const e = el(tag); e.innerHTML = h; return e; };  // static strings written above only
  paras.forEach(h => body.append(html('p', h)));
  body.append(html('div', '<b>Next:</b> ' + next));
  body.lastChild.className = 'peek';
  body.append(el('div', { class: 'row mt' }, el('button', { class: 'btn sm', onclick: () => { invCache = null; ui.sel = null; act('demo', () => api('/api/demo', { enable: true })).then(() => { view = 'connect'; render(); }); } }, '↺ Reset demo'),
    el('button', { class: 'btn sm ghost', onclick: () => { invCache = null; act('demo', () => api('/api/demo', { enable: false })).then(() => { view = 'connect'; render(); }); } }, 'Exit demo')));
  c.replaceChildren(card);
}

/* ---------- main ---------- */
function render() {
  if (!S) return;
  if (!reach(view)) view = 'connect';
  if (!S.source.captured) invCache = null;
  renderNav(); renderTopbar(); renderCoach(); renderSideFoot();
  const m = document.getElementById('view');
  const prevTree = m.querySelector('.tree'), prevScroll = prevTree ? prevTree.scrollTop : 0;
  m.replaceChildren();
  ({ connect: renderConnect, capture: renderCapture, select: renderSelect, plan: renderPlan, apply: renderApply })[view](m);
  const newTree = m.querySelector('.tree');
  if (newTree) newTree.scrollTop = prevScroll;
}
refresh().catch(e => { document.getElementById('view').textContent = 'Cannot reach the app: ' + e.message + '. Open the exact link printed in the terminal.'; });
