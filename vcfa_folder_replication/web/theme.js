'use strict';
/* theme.js - the look and feel, ported from VCFA Import's fx.js theme engine.
 *
 * Loaded synchronously in <head>, before <body>, so the correct palette is on
 * <html> before anything paints - no flash of the wrong theme. Appearance is
 * persisted server-side (POST /api/prefs, read back from a data attribute the
 * server stamps into this page - see server.py) rather than localStorage,
 * because this app's server binds an ephemeral port: the browser origin
 * changes on every launch, so localStorage would never survive a restart.
 *
 * Ported: the OKLCH palette generator (7 colour themes + hue shift + glow),
 * the two flat "design-language" skins (their own colours, radius and fonts -
 * no glass, no aurora, no glow), motion and rendering-quality (Full/Lite)
 * modes, and the Theme Studio picker UI.
 * Not ported (disclosed, not an oversight): Import's Migration Stream canvas
 * and campaign-health "mood" ambience (nothing here maps to a migration wave),
 * its Ctrl+K command palette, its frame-rate auto-downgrade heuristic (kept
 * the simpler one-shot GPU probe only), and skins.js's colour-art icon set
 * (this app uses emoji glyphs, not icon(name,'art') slots). */

const THEME = (() => {
  const TOKEN = new URLSearchParams(location.search).get('t') || '';

  // ------------------------------------------------------------- themes
  const THEMES = [
    { id: 'bridge', label: 'Bridge', tag: 'teal and blue on deep ink (default)', mode: 'dark', h1: 168, h2: 212, h3: 95, hb: 255, c: 1 },
    { id: 'aurora', label: 'Aurora', tag: 'teal and violet on deep ink', mode: 'dark', h1: 190, h2: 285, h3: 155, hb: 255, c: 1 },
    { id: 'nebula', label: 'Nebula', tag: 'magenta and indigo', mode: 'dark', h1: 335, h2: 280, h3: 215, hb: 292, c: 1.05 },
    { id: 'solar', label: 'Solar Flare', tag: 'amber and coral', mode: 'dark', h1: 68, h2: 28, h3: 345, hb: 38, c: 1 },
    { id: 'phosphor', label: 'Phosphor', tag: 'terminal green', mode: 'dark', h1: 148, h2: 170, h3: 125, hb: 165, c: 0.95 },
    { id: 'graphite', label: 'Graphite', tag: 'quiet monochrome', mode: 'dark', h1: 250, h2: 250, h3: 250, hb: 250, c: 0.16 },
    { id: 'glacier', label: 'Glacier', tag: 'ice blue, light', mode: 'light', h1: 238, h2: 200, h3: 285, hb: 235, c: 1 },
    { id: 'daylight', label: 'Daylight', tag: 'warm paper, light', mode: 'light', h1: 268, h2: 22, h3: 172, hb: 75, c: 0.9 },
    // Design-language skins: exact colours (vars) plus their own radius and fonts.
    // Flat by design: no aurora, grid or glass (enforced in style.css's [data-skin] block).
    { id: 'clarity', label: 'VMware Modern', tag: 'vSphere Client, Clarity dark', mode: 'dark', skin: 'clarity',
      h1: 200, h2: 205, h3: 150, hb: 215, c: 0.6,
      swatch: { bg: '#1b2a32', bar: '#22343c', fg: '#e9ecef', dots: ['#49afd9', '#0095d3', '#60b515'] },
      vars: {
        '--bg0': '#1b2a32', '--bg1': '#17242b', '--glass': '#21333b', '--glass-2': '#29414c', '--glass-strong': '#1d2e36',
        '--panel': '#21333b', '--panel-2': '#28404b', '--panel-3': '#324f61', '--line': '#3a4f5b', '--line-2': '#566a76', '--hi': 'transparent',
        '--fg': '#e9ecef', '--muted': '#adbbc4', '--faint': '#8c9ba5',
        '--accent': '#49afd9', '--accent-2': '#0095d3', '--accent-3': '#57c8ea', '--accent-soft': 'rgba(73, 175, 217, .16)',
        '--accent-fg': '#0c1a20', '--info-soft': 'rgba(73, 175, 217, .12)',
        '--ok': '#60b515', '--ok-soft': 'rgba(96, 181, 21, .16)', '--bad': '#f35e44', '--bad-soft': 'rgba(243, 94, 68, .16)',
        '--warn': '#ffdc0b', '--warn-soft': 'rgba(255, 220, 11, .13)',
        '--shadow': 'none', '--shadow-lg': '0 8px 28px rgba(0, 0, 0, .5)', '--radius': '3px', '--radius-sm': '3px',
        '--sans': '"Clarity City", "Metropolis", "Avenir Next", "Avenir", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
        '--display': '"Clarity City", "Metropolis", "Avenir Next", "Avenir", "Segoe UI", "Helvetica Neue", Arial, sans-serif',
        '--mono': '"Roboto Mono", "Cascadia Mono", Consolas, "Courier New", monospace',
      } },
    { id: 'classic', label: 'vCenter Classic', tag: 'Flex Web Client, blue and grey', mode: 'light', skin: 'classic',
      h1: 215, h2: 210, h3: 130, hb: 220, c: 0.6,
      swatch: { bg: '#dce5ee', bar: 'linear-gradient(180deg, #4b8ed0, #2566a8)', fg: '#1f2d3a', dots: ['#7cc242', '#f5c342', '#4a90d9'] },
      vars: {
        '--bg0': '#dce5ee', '--bg1': '#d1dce8', '--glass': '#ffffff', '--glass-2': '#f4f7fa', '--glass-strong': '#ffffff',
        '--panel': '#ffffff', '--panel-2': '#eef3f8', '--panel-3': '#dde7f1', '--line': '#c3d1de', '--line-2': '#9fb3c7', '--hi': 'rgba(255, 255, 255, .9)',
        '--fg': '#1f2d3a', '--muted': '#44576a', '--faint': '#6a7e92',
        '--accent': '#2a6db0', '--accent-2': '#1d5a96', '--accent-3': '#3d8ed8', '--accent-soft': 'rgba(42, 109, 176, .12)',
        '--accent-fg': '#ffffff', '--info-soft': 'rgba(42, 109, 176, .08)',
        '--ok': '#2f8f2f', '--ok-soft': 'rgba(58, 154, 58, .13)', '--bad': '#c52b2b', '--bad-soft': 'rgba(199, 49, 49, .1)',
        '--warn': '#b86e00', '--warn-soft': 'rgba(217, 138, 0, .13)',
        '--shadow': '0 1px 2px rgba(20, 50, 80, .14)', '--shadow-lg': '0 10px 28px rgba(20, 50, 80, .3)', '--radius': '3px', '--radius-sm': '2px',
        '--sans': 'Arial, "Helvetica Neue", Helvetica, Tahoma, Verdana, sans-serif',
        '--display': 'Arial, "Helvetica Neue", Helvetica, Tahoma, sans-serif',
        '--mono': '"Courier New", Consolas, "Lucida Console", monospace',
      } },
  ];
  const DEFAULTS = { theme: 'bridge', shift: 0, glow: 100, motion: 'auto', quality: 'auto', density: 'comfortable' };

  function readStamped() {
    try { return JSON.parse(document.documentElement.dataset.prefs || '{}') || {}; } catch (e) { return {}; }
  }
  const P = Object.assign({}, DEFAULTS, readStamped());
  const theme = () => THEMES.find((t) => t.id === P.theme) || THEMES[0];
  const skin = () => theme().skin || '';
  const wrap = (h) => ((h % 360) + 360) % 360;
  const ok = (l, c, h, a) => 'oklch(' + l + ' ' + (+c).toFixed(3) + ' ' + wrap(h).toFixed(1) + (a === undefined ? '' : ' / ' + a) + ')';

  // ------------------------------------------------------------ palette
  function palette(t) {
    const s = t.skin ? 0 : (+P.shift || 0), c = t.c;  // a design language keeps its own exact colours
    const h1 = t.h1 + s, h2 = t.h2 + s, h3 = t.h3 + s, hb = t.hb + s * 0.6;
    // Raw hues as plain numbers, not colours: lets static CSS (the log, the grid dots)
    // build its own oklch() off the live theme without theme.js touching those rules.
    const v = { '--h1': wrap(h1), '--h2': wrap(h2), '--h3': wrap(h3), '--hb': wrap(hb), '--c': c, '--glow': (P.glow / 100).toFixed(2) };
    if (t.mode === 'dark') {
      const ac = Math.max(0.03, 0.15 * c);
      Object.assign(v, {
        '--bg0': ok(0.14, 0.025 * c, hb), '--bg1': ok(0.175, 0.03 * c, hb),
        '--glass': ok(0.21, 0.03 * c, hb, 0.62), '--glass-2': ok(0.25, 0.035 * c, hb, 0.66), '--glass-strong': ok(0.19, 0.03 * c, hb, 0.9),
        '--panel': ok(0.21, 0.03 * c, hb, 0.7), '--panel-2': ok(0.26, 0.03 * c, hb, 0.55), '--panel-3': ok(0.31, 0.03 * c, hb, 0.6),
        '--line': ok(0.9, 0.04 * c, hb, 0.09), '--line-2': ok(0.9, 0.04 * c, hb, 0.17), '--hi': 'oklch(1 0 0 / 0.07)',
        '--fg': ok(0.97, 0.01, hb), '--muted': ok(0.77, 0.025 * c, hb), '--faint': ok(0.6, 0.025 * c, hb),
        '--accent': ok(t.id === 'graphite' ? 0.88 : 0.78, ac, h1), '--accent-2': ok(0.72, Math.max(0.03, 0.17 * c), h2),
        '--accent-3': ok(0.8, Math.max(0.03, 0.14 * c), h3), '--accent-soft': ok(0.78, ac, h1, 0.14),
        '--accent-fg': ok(0.16, 0.04 * c, h1), '--info-soft': ok(0.78, ac, h1, 0.12),
        '--grid-dot': ok(0.9, 0.05 * c, hb, 0.07),
        '--ok': ok(0.8, 0.17, 152), '--ok-soft': ok(0.8, 0.17, 152, 0.14), '--bad': ok(0.7, 0.2, 25), '--bad-soft': ok(0.7, 0.2, 25, 0.15),
        '--warn': ok(0.84, 0.15, 80), '--warn-soft': ok(0.84, 0.15, 80, 0.14),
        '--shadow': '0 1px 0 var(--hi) inset, 0 18px 40px -22px oklch(0 0 0 / 0.75)',
        '--shadow-lg': '0 1px 0 var(--hi) inset, 0 30px 80px -20px oklch(0 0 0 / 0.8)',
        '--radius': '18px', '--radius-sm': '12px',
      });
    } else {
      const ac = Math.max(0.04, 0.19 * c);
      Object.assign(v, {
        '--bg0': ok(0.972, 0.012 * c, hb), '--bg1': ok(0.95, 0.016 * c, hb),
        '--glass': 'oklch(1 0 0 / 0.62)', '--glass-2': 'oklch(1 0 0 / 0.72)', '--glass-strong': ok(0.99, 0.006, hb, 0.93),
        '--panel': 'oklch(1 0 0 / 0.78)', '--panel-2': ok(0.94, 0.014 * c, hb, 0.7), '--panel-3': ok(0.9, 0.018 * c, hb, 0.78),
        '--line': ok(0.3, 0.04 * c, hb, 0.1), '--line-2': ok(0.3, 0.04 * c, hb, 0.19), '--hi': 'oklch(1 0 0 / 0.85)',
        '--fg': ok(0.23, 0.03, hb), '--muted': ok(0.45, 0.03 * c, hb), '--faint': ok(0.6, 0.02 * c, hb),
        '--accent': ok(0.56, ac, h1), '--accent-2': ok(0.55, Math.max(0.04, 0.21 * c), h2), '--accent-3': ok(0.6, Math.max(0.04, 0.17 * c), h3),
        '--accent-soft': ok(0.56, ac, h1, 0.12), '--accent-fg': ok(0.99, 0.01, h1), '--info-soft': ok(0.56, ac, h1, 0.1),
        '--grid-dot': ok(0.3, 0.05 * c, hb, 0.09),
        '--ok': ok(0.57, 0.16, 152), '--ok-soft': ok(0.57, 0.16, 152, 0.12), '--bad': ok(0.57, 0.2, 25), '--bad-soft': ok(0.57, 0.2, 25, 0.1),
        '--warn': ok(0.64, 0.15, 70), '--warn-soft': ok(0.64, 0.15, 70, 0.12),
        '--shadow': '0 1px 0 var(--hi) inset, 0 18px 40px -26px ' + ok(0.3, 0.05, hb, 0.4),
        '--shadow-lg': '0 1px 0 var(--hi) inset, 0 30px 70px -24px ' + ok(0.3, 0.05, hb, 0.45),
        '--radius': '18px', '--radius-sm': '12px',
      });
    }
    if (t.vars) Object.assign(v, t.vars);
    return v;
  }

  // ------------------------------------------------------- rendering quality
  const RQ = Object.assign({ soft: false, why: '', checked: false }, readRQ() || {});
  function readRQ() { try { const c = JSON.parse(sessionStorage.getItem('vcfa-rq') || 'null'); return (c && typeof c.soft === 'boolean') ? c : null; } catch (e) { return null; } }
  function saveRQ() { try { sessionStorage.setItem('vcfa-rq', JSON.stringify(RQ)); } catch (e) { /* private mode */ } }
  function detectRendering() {
    if (RQ.checked) return;
    let soft = false, why = '';
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl', { failIfMajorPerformanceCaveat: true }) || c.getContext('experimental-webgl', { failIfMajorPerformanceCaveat: true });
      if (!gl) { soft = true; why = 'no hardware acceleration'; }
      else {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        why = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : '';
        if (/swiftshader|llvmpipe|softpipe|software|basic render|\bwarp\b/i.test(why)) soft = true;
        const lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext();
      }
    } catch (e) { soft = false; why = ''; }
    Object.assign(RQ, { soft, why: soft ? (why || 'software rendering') : why, checked: true });
    saveRQ();
  }
  const quality = () => (P.quality === 'full' || P.quality === 'lite' ? P.quality : (RQ.soft ? 'lite' : 'full'));
  const resolvedMotion = () => P.motion === 'auto' ? (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'off' : 'full') : P.motion;

  // -------------------------------------------------------------- apply
  function applyRootVars() {
    const t = theme(), vars = palette(t), root = document.documentElement;
    for (const k in vars) root.style.setProperty(k, vars[k]);
    root.style.colorScheme = t.mode;
    root.dataset.theme = t.mode;
    if (t.skin) root.dataset.skin = t.skin; else delete root.dataset.skin;
  }
  function applyBodyAttrs() {
    if (!document.body) return;
    document.body.dataset.motion = resolvedMotion();
    document.body.dataset.density = P.density === 'compact' ? 'compact' : 'comfortable';
    document.body.dataset.fx = quality();
  }
  applyRootVars();  // runs synchronously, in <head>, before <body> paints - no theme flash

  // ----------------------------------------------------------- persistence
  let saveTimer = null;
  function postPrefs() {
    fetch('/api/prefs', { method: 'POST', headers: { 'X-VCFA-Token': TOKEN }, body: JSON.stringify({ prefs: P }) }).catch(() => {});
  }
  function schedulePrefsSave() { clearTimeout(saveTimer); saveTimer = setTimeout(postPrefs, 300); }
  function set(changes) {
    Object.assign(P, changes);
    applyRootVars(); applyBodyAttrs(); renderStudio();
    postPrefs();
  }

  // --------------------------------------------------------------- studio
  function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function swatchHTML(t) {
    if (t.swatch) {
      const x = t.swatch;
      return '<button class="swatch skin-swatch ' + (P.theme === t.id ? 'on' : '') + '" data-th-action="pick" data-id="' + t.id + '" style="background:' + x.bg + ';color:' + x.fg + '">' +
        '<span class="skin-bar" style="background:' + x.bar + '"></span><span class="dots">' + x.dots.map((d) => '<i style="background:' + d + '"></i>').join('') + '</span>' +
        '<b>' + esc(t.label) + '</b><small>' + esc(t.tag) + '</small></button>';
    }
    const bg = t.mode === 'dark' ? ok(0.16, 0.03 * t.c, t.hb) : ok(0.97, 0.012 * t.c, t.hb);
    const fg = t.mode === 'dark' ? ok(0.96, 0.01, t.hb) : ok(0.25, 0.03, t.hb);
    const L = t.mode === 'dark' ? 0.66 : 0.8, C = (t.mode === 'dark' ? 0.2 : 0.13) * t.c;
    const bgi = 'radial-gradient(circle at 20% 20%, ' + ok(L, C, t.h1, 0.9) + ', transparent 55%), radial-gradient(circle at 85% 30%, ' +
      ok(L, C, t.h2, 0.85) + ', transparent 50%), radial-gradient(circle at 60% 110%, ' + ok(L, C, t.h3, 0.8) + ', transparent 55%), ' + bg;
    return '<button class="swatch ' + (P.theme === t.id ? 'on' : '') + '" data-th-action="pick" data-id="' + t.id + '" style="background:' + bgi + ';color:' + fg + '">' +
      '<span class="dots"><i style="background:' + ok(t.mode === 'dark' ? 0.78 : 0.56, 0.16 * Math.max(t.c, 0.2), t.h1) + '"></i>' +
      '<i style="background:' + ok(0.72, 0.19 * Math.max(t.c, 0.2), t.h2) + '"></i><i style="background:' + ok(0.8, 0.16 * Math.max(t.c, 0.2), t.h3) + '"></i></span>' +
      '<b>' + esc(t.label) + '</b><small>' + esc(t.tag) + '</small></button>';
  }
  function segHTML(field, options, cur) {
    return '<div class="seg">' + options.map(([k, l]) => '<button class="' + (cur === k ? 'on' : '') + '" data-th-action="set-' + field + '" data-k="' + k + '">' + l + '</button>').join('') + '</div>';
  }
  function studioHTML() {
    const t = theme(), isSkin = !!t.skin;
    return '<div class="studio-h"><div class="grow"><h2>Theme Studio</h2><div class="small muted">Live — changes apply as you move</div></div>' +
      '<button class="btn ghost icon" data-th-action="close" aria-label="Close">✕</button></div>' +
      '<div class="studio-b">' +
      '<div><div class="section-title" style="margin-top:0">Theme</div><div class="swatches">' + THEMES.map(swatchHTML).join('') + '</div></div>' +
      (isSkin ? '<div class="note info small">' + esc(t.label) + ' follows a real design language: its own colours, radius and fonts, flat with no glow — hue shift and glow do not apply.</div>' : '') +
      '<label class="field' + (isSkin ? ' off' : '') + '"><span>Hue shift <b class="num">' + (P.shift > 0 ? '+' : '') + P.shift + '°</b></span>' +
      '<input type="range" min="-180" max="180" step="5" value="' + P.shift + '" data-th-in="shift" ' + (isSkin ? 'disabled' : '') + '></label>' +
      '<label class="field' + (isSkin ? ' off' : '') + '"><span>Glow <b class="num">' + P.glow + '%</b></span>' +
      '<input type="range" min="0" max="160" step="5" value="' + P.glow + '" data-th-in="glow" ' + (isSkin ? 'disabled' : '') + '></label>' +
      '<div class="field"><span>Motion</span>' + segHTML('motion', [['auto', 'Auto'], ['full', 'Full'], ['calm', 'Calm'], ['off', 'Off']], P.motion) +
      '<small>Off also stops ambient motion. Auto follows your OS “reduce motion” setting.</small></div>' +
      '<div class="field"><span>Rendering</span>' + segHTML('quality', [['auto', 'Auto'], ['full', 'Full'], ['lite', 'Lite']], P.quality) +
      '<small>' + (P.quality === 'auto' ? ('Auto is using <b>' + (quality() === 'lite' ? 'Lite' : 'Full') + '</b>' + (RQ.soft ? ' — ' + esc(RQ.why) : '') + '. ') : '') +
      'Lite drops frosted glass and ambient glow — much faster on a VM or remote desktop without GPU acceleration.</small></div>' +
      '<div class="field"><span>Density</span>' + segHTML('density', [['comfortable', 'Comfortable'], ['compact', 'Compact']], P.density) +
      '<small>Compact tightens up cards, trees and tables.</small></div>' +
      '<div class="row"><button class="btn sm" data-th-action="reset">Reset to defaults</button></div>' +
      '</div>';
  }
  function openStudio() {
    const root = document.getElementById('fx-root');
    if (!root) return;
    root.innerHTML = '<div class="overlay" data-th-action="close"></div><aside class="studio" role="dialog" aria-label="Theme Studio" id="th-studio"></aside>';
    renderStudio();
  }
  function renderStudio() {
    const el = document.getElementById('th-studio');
    if (el) el.innerHTML = studioHTML();
  }
  function closeStudio() { const root = document.getElementById('fx-root'); if (root) root.innerHTML = ''; }

  // ---------------------------------------------------------------- init
  function init() {
    detectRendering();
    applyBodyAttrs();
    document.addEventListener('click', (e) => {
      const t = e.target.closest('[data-th-action]');
      if (!t) return;
      const a = t.dataset.thAction;
      if (a === 'open') openStudio();
      else if (a === 'close') closeStudio();
      else if (a === 'pick') set({ theme: t.dataset.id });
      else if (a === 'reset') set(Object.assign({}, DEFAULTS));
      else if (a.startsWith('set-')) set({ [a.slice(4)]: t.dataset.k });
    });
    document.addEventListener('input', (e) => {
      const t = e.target.closest('[data-th-in]');
      if (!t) return;
      const k = t.dataset.thIn;
      P[k] = +t.value;
      applyRootVars();
      schedulePrefsSave();
      const b = t.closest('.field').querySelector('b');
      if (b) b.textContent = k === 'shift' ? (P.shift > 0 ? '+' : '') + P.shift + '°' : P.glow + '%';
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.getElementById('th-studio')) closeStudio(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  return { prefs: P, theme, skin, quality, resolvedMotion };
})();
