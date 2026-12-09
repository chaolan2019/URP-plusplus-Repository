/* =============================================================================
 * URP++ 插件：液态玻璃光学引擎（liquid-glass-refract） v2.1.6 (逐角独立圆角折射 + 离屏画布复用 + 浮层光学分层校准)
 *
 * 架构原则：
 *  1. 轻量档（lite，移动端默认、低配核显可选）：
 *     - 零 body 全树 MutationObserver，零 pointerdown 根样式回写，零滑动期主线程打断；
 *     - 桌面 Chromium 对焦点浮层（设置/弹窗/抽屉）启用 64px 紧凑单通道斜面折射（外部背板隔离）；
 *     - 移动端大面积滚动浮层（设置/弹窗/抽屉）跳过会打破 TBDR 分块缓存的全屏 SVG 位移贴图，
 *       改走单通道硬件磨砂 + 双源定向高光边，仅对小面积非滚动轻提示/确认框启用紧凑折射。
 *  2. 完整档（full，桌面端默认、旗舰手机可选）：
 *     - 全卡片与浮层启用逐角独立圆角像素对齐 SVG 斜面折射与色散（超高滚动卡自动降载防白块）；
 *     - 含滚动区的设置/弹窗全部采用外部兄弟背板隔离；离屏烘焙画布复用减少重分配。
 *  3. 关闭档（off）：纯硬件轻磨砂，零 SVG 与零高光边。
 * ========================================================================== */
(function () {
  'use strict';

  var ID = 'liquid-glass-refract';
  var VERSION = '2.1.6';
  var SEC_ID = 'urppp-lg-sec';
  var STYLE_ID = 'urppp-lg-plugin-style';
  var SVG_ID = 'urppp-lg-svg-defs';
  var host = (typeof window.__urpppPlugin === 'object' && window.__urpppPlugin) || null;

  var PRESETS = {
    apple: { label: 'Apple 标准', clear: false, bend: 1.85, dispersion: 0.72, uiBlur: 10, modalBlur: 8.0, rim: 0.44 },
    clear: { label: '晶透强折射', clear: true,  bend: 2.35, dispersion: 1.10, uiBlur: 4,  modalBlur: 1.5, rim: 0.62 },
    soft:  { label: '柔雾护眼',   clear: false, bend: 1.35, dispersion: 0.40, uiBlur: 18, modalBlur: 12.0, rim: 0.34 },
    prism: { label: '强色散',     clear: false, bend: 2.50, dispersion: 1.80, uiBlur: 6,  modalBlur: 2.0, rim: 0.56 }
  };

  var TARGET_GROUPS = [
    { role: 'modal',  sel: '#urppp-clean-root .uc-modal, #urppp-cal-modal .cal-dialog, .modal.in .modal-content, .modal.show .modal-content, #urppp-confirm, #urppp-dl-progress, #urppp-toast:not(.urppp-toast-stack), #urppp-toast.urppp-toast-stack .urppp-toast-item' },
    { role: 'panel',  sel: '#urppp-settings-panel, html > #urpppp-subpanel' },
    { role: 'drawer', sel: '#sidebar.urppp-clean-sidebar.display' },
    { role: 'chrome', sel: '#urppp-clean-root.open .uc-top, #urppp-clean-root.open .uc-tabbar, #navbar, #sidebar:not(.urppp-clean-sidebar)' },
    { role: 'card',   sel: '#urppp-clean-root.open .uc-card, .widget-box, .panel, .well, .infobox, .profile-user-info, .urppp-card, .urppp-stat-card, .urppp-db-card, .urppp-db-panel' }
  ];
  var LITE_TARGET_GROUPS = TARGET_GROUPS.slice(0, 3); // 轻量档仅作用于焦点浮层（弹窗/设置/抽屉）

  var kv = (host && typeof host.pluginStorage === 'function')
    ? host.pluginStorage(ID)
    : {
        get: function (k) { return typeof GM_getValue === 'function' ? GM_getValue('urppp_lg2_' + k) : undefined; },
        set: function (k, v) { if (typeof GM_setValue === 'function') GM_setValue('urppp_lg2_' + k, v); }
      };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function readNum(k, def, min, max) { var v = Number(kv.get(k)); return isFinite(v) ? clamp(v, min, max) : def; }
  function readBool(k, def) { var v = kv.get(k); return typeof v === 'boolean' ? v : def; }
  function isMobileDevice() {
    try {
      if (document.documentElement.classList.contains('urppp-mobile')) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) <= 900) return true;
      return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent || '');
    } catch (_) { return false; }
  }
  function defaultMode() { return isMobileDevice() ? 'lite' : 'full'; }
  function readMode() {
    var saved = kv.get('mode');
    if (saved === 'off' || saved === 'lite' || saved === 'full') return saved;
    // 向后兼容旧版 on / mobileLite 配置
    var legacyOn = readBool('on', true);
    if (!legacyOn) return 'off';
    if (isMobileDevice()) return readBool('mobileLite', true) ? 'lite' : 'full';
    return 'full';
  }

  var state = {
    mode: readMode(),
    clear: readBool('clear', false),
    bend: readNum('bend', 1.85, 0, 3.0),
    dispersion: readNum('dispersion', 0.72, 0, 2.0),
    uiBlur: readNum('uiBlur', 10, 0, 24),
    modalBlur: readNum('modalBlur', 8.0, 0, 16),
    rim: readNum('rim', 0.44, 0, 1.0)
  };

  var saveTimer = 0;
  function persistSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      Object.keys(state).forEach(function (k) { kv.set(k, state[k]); });
      kv.set('on', state.mode !== 'off');
    }, 180);
  }

  function isSkinActive() { return document.documentElement.getAttribute('data-urppp-skin') === 'liquid-glass'; }
  function hasCustomBg() { return document.documentElement.classList.contains('urppp-custom-bg'); }
  function reducedTransparency() {
    try { return matchMedia('(prefers-reduced-transparency: reduce)').matches; } catch (_) { return false; }
  }
  function effectiveMode() {
    if (state.mode === 'off' || reducedTransparency()) return 'off';
    return state.mode === 'lite' ? 'lite' : 'full';
  }
  var svgBackdropOk = (function () {
    try {
      return /Chrom(?:e|ium)\//.test(navigator.userAgent) &&
        !!(window.CSS && CSS.supports && (CSS.supports('backdrop-filter', 'url(#a)') || CSS.supports('-webkit-backdrop-filter', 'url(#a)')));
    } catch (_) { return false; }
  })();

  /* -------------------------------------------------- CSS 变量差分同步（零冗余写入） */
  var rootObs = null;
  var lastRootVars = Object.create(null);

  function setRootVarIfChanged(root, prop, val) {
    if (lastRootVars[prop] === val) return;
    if (root.style.getPropertyValue(prop).trim() !== val) {
      root.style.setProperty(prop, val);
    }
    lastRootVars[prop] = val;
  }

  function clearRootVarIfPresent(root, prop) {
    if (lastRootVars[prop] === undefined && !root.style.getPropertyValue(prop)) return;
    root.style.removeProperty(prop);
    delete lastRootVars[prop];
  }

  function applyRootVars() {
    var root = document.documentElement;
    if (!root) return;
    var mutatedClass = false;
    if (!isSkinActive()) {
      ['urppp-lg-clear', 'urppp-lg-lite', 'urppp-lg-full', 'urppp-lg-mobile-lite', 'urppp-lg-touching'].forEach(function (cls) {
        if (root.classList.contains(cls)) { root.classList.remove(cls); mutatedClass = true; }
      });
      clearRootVarIfPresent(root, '--lg-blur');
      clearRootVarIfPresent(root, '--lg-blur-modal');
      clearRootVarIfPresent(root, '--lg-rim-shine');
      clearRootVarIfPresent(root, '--lg-glass-bend');
      clearRootVarIfPresent(root, '--lg-glass-dispersion');
      if (mutatedClass && rootObs) rootObs.takeRecords();
      return;
    }
    var mode = effectiveMode();
    var isLite = mode === 'lite';
    var isFull = mode === 'full';
    var wantClear = !!state.clear;
    if (root.classList.contains('urppp-lg-clear') !== wantClear) {
      root.classList.toggle('urppp-lg-clear', wantClear);
      mutatedClass = true;
    }
    if (root.classList.contains('urppp-lg-lite') !== isLite) {
      root.classList.toggle('urppp-lg-lite', isLite);
      mutatedClass = true;
    }
    if (root.classList.contains('urppp-lg-full') !== isFull) {
      root.classList.toggle('urppp-lg-full', isFull);
      mutatedClass = true;
    }
    if (root.classList.contains('urppp-lg-mobile-lite')) {
      root.classList.remove('urppp-lg-mobile-lite');
      mutatedClass = true;
    }
    if (root.classList.contains('urppp-lg-touching')) {
      root.classList.remove('urppp-lg-touching');
      mutatedClass = true;
    }
    setRootVarIfChanged(root, '--lg-blur', (isLite ? Math.min(state.uiBlur, 4) : state.uiBlur) + 'px');
    setRootVarIfChanged(root, '--lg-blur-modal', (isLite ? Math.min(state.modalBlur, 10) : state.modalBlur) + 'px');
    setRootVarIfChanged(root, '--lg-rim-shine', mode === 'off' ? '0' : String(state.rim));
    setRootVarIfChanged(root, '--lg-glass-bend', String(state.bend));
    setRootVarIfChanged(root, '--lg-glass-dispersion', isLite ? '0' : String(state.dispersion));
    if (mutatedClass && rootObs) rootObs.takeRecords();
  }

  /* -------------------------------------------------- 桌面 Chromium SVG 折射引擎 */
  var svgFilterCache = new Map();
  var svgDecoded = new Set();
  var svgApplied = new Map();
  var backdropNodes = new Map();
  var backdropTrackers = new Map();
  var svgSeq = 0;
  var engineMode = 'frost';
  var desktopObs = null;
  var observedCleanRoot = null;
  var panelObs = null;
  var observedPanel = null;
  var rafId = 0;
  var scanTimer = 0;

  function needsIsolatedBackdrop(el) {
    if (!el) return false;
    return el.id === 'urppp-settings-panel' ||
      (el.classList && (el.classList.contains('uc-modal') || el.classList.contains('cal-dialog')));
  }

  function resolveExternalBackdropZ(hostEl) {
    if (!hostEl) return '1';
    if (hostEl.id === 'urppp-settings-panel') return '13059';
    if (hostEl.classList && hostEl.classList.contains('uc-modal')) return '12059';
    return '1';
  }

  function syncBackdropGeometry(hostEl, node) {
    if (!hostEl || !node || !hostEl.isConnected) return null;
    var r = hostEl.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return null;
    var cs = getComputedStyle(hostEl);
    var left = r.left.toFixed(1) + 'px';
    var top = r.top.toFixed(1) + 'px';
    var width = r.width.toFixed(1) + 'px';
    var height = r.height.toFixed(1) + 'px';
    var radius = cs.borderRadius || '20px';
    var opacity = cs.opacity || '1';
    if (node.style.left !== left) node.style.left = left;
    if (node.style.top !== top) node.style.top = top;
    if (node.style.width !== width) node.style.width = width;
    if (node.style.height !== height) node.style.height = height;
    if (node.style.borderRadius !== radius) node.style.borderRadius = radius;
    if (node.style.opacity !== opacity) node.style.opacity = opacity;
    return left + '|' + top + '|' + width + '|' + height + '|' + opacity;
  }

  function trackBackdropAnimation(hostEl, node, durationMs) {
    var oldId = backdropTrackers.get(hostEl);
    if (oldId) cancelAnimationFrame(oldId);
    var endAt = performance.now() + (durationMs || 460);
    var prevSig = syncBackdropGeometry(hostEl, node);
    var stableCount = 0;
    function tick() {
      if (!hostEl.isConnected || !node.isConnected || backdropNodes.get(hostEl) !== node) {
        backdropTrackers.delete(hostEl);
        return;
      }
      var sig = syncBackdropGeometry(hostEl, node);
      if (sig && sig === prevSig) stableCount++;
      else { stableCount = 0; prevSig = sig; }
      if (performance.now() < endAt && stableCount < 3) {
        backdropTrackers.set(hostEl, requestAnimationFrame(tick));
      } else {
        backdropTrackers.delete(hostEl);
      }
    }
    backdropTrackers.set(hostEl, requestAnimationFrame(tick));
  }

  function getOrCreateBackdropNode(hostEl, role) {
    var existing = backdropNodes.get(hostEl);
    var parent = hostEl && hostEl.parentNode;
    if (existing && existing.parentNode === parent) return existing;
    if (existing) { try { existing.remove(); } catch (_) {} }
    var node = document.createElement('div');
    node.className = 'urppp-lg-ext-backdrop';
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('data-lg-role', role === 'panel' ? 'panel' : 'modal');
    node.style.zIndex = resolveExternalBackdropZ(hostEl);
    if (parent) parent.insertBefore(node, hostEl);
    backdropNodes.set(hostEl, node);
    trackBackdropAnimation(hostEl, node, 480);
    return node;
  }

  function removeBackdropNode(hostEl) {
    var tid = backdropTrackers.get(hostEl);
    if (tid) { cancelAnimationFrame(tid); backdropTrackers.delete(hostEl); }
    var node = backdropNodes.get(hostEl);
    if (node) {
      try { node.remove(); } catch (_) {}
      backdropNodes.delete(hostEl);
    }
    if (hostEl && hostEl.removeAttribute) hostEl.removeAttribute('data-lg-backdrop');
  }

  function ensureSvgDefs() {
    var root = document.getElementById(SVG_ID);
    if (root) return root.querySelector('defs');
    var ns = 'http://www.w3.org/2000/svg';
    root = document.createElementNS(ns, 'svg');
    root.id = SVG_ID;
    root.setAttribute('aria-hidden', 'true');
    root.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none';
    var defs = document.createElementNS(ns, 'defs');
    root.appendChild(defs);
    (document.body || document.documentElement).appendChild(root);
    return defs;
  }

  var scratchCanvas = null;
  var scratchCtx = null;

  function acquireScratchCanvas(cols, rows) {
    if (!scratchCanvas) {
      scratchCanvas = document.createElement('canvas');
      scratchCtx = scratchCanvas.getContext('2d');
    }
    if (scratchCanvas.width !== cols || scratchCanvas.height !== rows) {
      scratchCanvas.width = cols;
      scratchCanvas.height = rows;
    }
    return { canvas: scratchCanvas, ctx: scratchCtx };
  }

  function buildDisplacementMap(w, h, radii, depth, bend, isOverlay, compact) {
    // 边缘折射只在 14~24px 斜面有效；轻量档 64px / 完整档 96px 上限可保持边缘顺滑且大幅提速 PNG 编解码
    var ratio = compact ? 0.12 : (isOverlay ? 0.18 : 0.16);
    var maxSide = compact ? 64 : (isOverlay ? 96 : 84);
    var cols = clamp(Math.round(w * ratio), 32, maxSide);
    var rows = clamp(Math.round(h * ratio), 32, maxSide);
    var hw = w / 2, hh = h / 2;
    var maxR = Math.min(hw, hh);
    var rTL = clamp(radii[0], 0, maxR);
    var rTR = clamp(radii[1], 0, maxR);
    var rBR = clamp(radii[2], 0, maxR);
    var rBL = clamp(radii[3], 0, maxR);
    var scratch = acquireScratchCanvas(cols, rows);
    var c = scratch.canvas;
    var ctx = scratch.ctx;
    var img = ctx.createImageData(cols, rows);
    var d = img.data;
    var capPull = compact ? 18 : (isOverlay ? 40 : 28);
    var maxPull = clamp(Math.abs(bend) * depth * 0.82, 4, capPull);

    for (var row = 0; row < rows; row++) {
      var py = ((row + 0.5) / rows) * h - hh;
      for (var col = 0; col < cols; col++) {
        var px = ((col + 0.5) / cols) * w - hw;
        // 逐象限取独立圆角半径，精准还原贴底抽屉等非对称圆角
        var r = py < 0 ? (px < 0 ? rTL : rTR) : (px < 0 ? rBL : rBR);
        var turn = Math.min(Math.max(r, depth), maxR);
        var qx = Math.abs(px) - hw + r;
        var qy = Math.abs(py) - hh + r;
        var dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
        var idx = (row * cols + col) * 4;
        var vx = 128, vy = 128;
        if (dist < 0 && -dist < depth) {
          var qtx = Math.abs(px) - hw + turn;
          var qty = Math.abs(py) - hh + turn;
          var nx = 0, ny = 0;
          if (qtx > 0 && qty > 0) {
            var ln = Math.hypot(qtx, qty) || 1;
            nx = (qtx / ln) * (px < 0 ? -1 : 1);
            ny = (qty / ln) * (py < 0 ? -1 : 1);
          } else if (qtx > qty) {
            nx = px < 0 ? -1 : 1;
          } else {
            ny = py < 0 ? -1 : 1;
          }
          var x = clamp(-dist / depth, 0, 1);
          var slope = 1 - Math.sqrt(Math.max(0, (2 - x) * x));
          var pull = clamp((bend * depth * slope) / maxPull, -1, 1);
          vx = clamp(Math.round(128 - nx * pull * 127), 0, 255);
          vy = clamp(Math.round(128 - ny * pull * 127), 0, 255);
        }
        d[idx] = vx; d[idx + 1] = vy; d[idx + 2] = 128; d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return { href: c.toDataURL(), scale: maxPull * 2 };
  }

  function getSvgFilterId(w, h, radii, bend, dispersion, isOverlay, dispMode, compact) {
    var qw = Math.max(24, Math.ceil(w / 8) * 8);
    var qh = Math.max(24, Math.ceil(h / 8) * 8);
    var qr = radii.map(function (v) { return Math.round(v / 2) * 2; });
    var rSig = (qr[0] === qr[1] && qr[1] === qr[2] && qr[2] === qr[3]) ? String(qr[0]) : qr.join('-');
    var key = (compact ? 'M' : (isOverlay ? 'O' : 'C')) + (dispMode || 0) + '_' + qw + 'x' + qh + '_' + rSig + '_' + Math.round(bend * 10) + '_' + Math.round((dispersion || 0) * 10);
    if (svgFilterCache.has(key)) return svgFilterCache.get(key);

    var depth = isOverlay ? clamp(Math.min(qw, qh) * 0.12, 14, 26) : clamp(Math.min(qw, qh) * 0.11, 12, 22);
    var map = buildDisplacementMap(qw, qh, qr, depth, bend, isOverlay, compact);
    var ns = 'http://www.w3.org/2000/svg';
    var fid = 'urppp-lg-f' + (++svgSeq);
    var f = document.createElementNS(ns, 'filter');
    f.id = fid;
    f.setAttribute('filterUnits', 'userSpaceOnUse');
    f.setAttribute('primitiveUnits', 'userSpaceOnUse');
    f.setAttribute('x', '0'); f.setAttribute('y', '0');
    f.setAttribute('width', String(qw)); f.setAttribute('height', String(qh));
    f.setAttribute('color-interpolation-filters', 'sRGB');

    function node(tag, attrs) {
      var n = document.createElementNS(ns, tag);
      Object.keys(attrs).forEach(function (k) { n.setAttribute(k, String(attrs[k])); });
      return n;
    }

    f.appendChild(node('feImage', { href: map.href, preserveAspectRatio: 'none', x: 0, y: 0, width: qw, height: qh, result: 'map' }));
    var split = clamp((dispersion || 0) * 0.14, 0, 0.28);
    if (dispMode === 3 && split > 0.015) {
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: (map.scale * (1 + split)).toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: 'rd' }));
      f.appendChild(node('feColorMatrix', { in: 'rd', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'r' }));
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: map.scale.toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: 'gd' }));
      f.appendChild(node('feColorMatrix', { in: 'gd', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'g' }));
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: (map.scale * (1 - split)).toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: 'bd' }));
      f.appendChild(node('feColorMatrix', { in: 'bd', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'b' }));
      f.appendChild(node('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'rg' }));
      f.appendChild(node('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0 }));
    } else if (dispMode === 2 && split > 0.015) {
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: (map.scale * (1 + split)).toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: 'rd' }));
      f.appendChild(node('feColorMatrix', { in: 'rd', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'r' }));
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: (map.scale * (1 - split * 0.45)).toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G', result: 'gbd' }));
      f.appendChild(node('feColorMatrix', { in: 'gbd', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'gb' }));
      f.appendChild(node('feComposite', { in: 'r', in2: 'gb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0 }));
    } else {
      f.appendChild(node('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: map.scale.toFixed(1), xChannelSelector: 'R', yChannelSelector: 'G' }));
    }

    var defs = ensureSvgDefs();
    if (svgFilterCache.size > 40) {
      var oldest = svgFilterCache.keys().next().value;
      var oldEl = document.getElementById(svgFilterCache.get(oldest));
      if (oldEl) oldEl.remove();
      svgFilterCache.delete(oldest);
    }
    defs.appendChild(f);
    svgFilterCache.set(key, fid);
    // 预解码 displacement map，防止 <feImage> 异步解码空窗导致弹窗先透明再闪出折射
    try {
      var preImg = new Image();
      preImg.src = map.href;
      var markDecoded = function () { svgDecoded.add(fid); };
      if (typeof preImg.decode === 'function') preImg.decode().then(markDecoded, markDecoded);
      else preImg.onload = markDecoded;
    } catch (_) { svgDecoded.add(fid); }
    return fid;
  }

  function clearSvgAll() {
    backdropTrackers.forEach(function (tid) { cancelAnimationFrame(tid); });
    backdropTrackers.clear();
    svgApplied.forEach(function (_, el) {
      el.style.removeProperty('backdrop-filter');
      el.style.removeProperty('-webkit-backdrop-filter');
      el.removeAttribute('data-lg-native');
      removeBackdropNode(el);
    });
    svgApplied.clear();
    backdropNodes.forEach(function (node, hostEl) {
      try { node.remove(); } catch (_) {}
      if (hostEl && hostEl.removeAttribute) hostEl.removeAttribute('data-lg-backdrop');
    });
    backdropNodes.clear();
    var svg = document.getElementById(SVG_ID);
    if (svg) svg.remove();
    svgFilterCache.clear();
    svgDecoded.clear();
  }

  function detachDesktopObservers() {
    if (desktopObs) { desktopObs.disconnect(); desktopObs = null; }
    observedCleanRoot = null;
    clearTimeout(scanTimer);
    scanTimer = 0;
  }

  function ensureDesktopObservers() {
    // 仅完整档挂 body 观察器；轻量档与关闭档零全树扫描，完全事件驱动响应浮层状态类
    if (!svgBackdropOk || effectiveMode() !== 'full' || !isSkinActive()) {
      detachDesktopObservers();
      return;
    }
    if (!desktopObs) {
      desktopObs = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          var m = muts[i];
          if (m.type === 'childList') {
            for (var a = 0; a < m.addedNodes.length; a++) {
              var n = m.addedNodes[a];
              if (n.nodeType === 1 && n.id !== SEC_ID && n.id !== SVG_ID && n.id !== 'urppp-bg-svg-layer' && n.id !== 'urppp-bg-video-layer' && !(n.classList && (n.classList.contains('urppp-lg-backdrop') || n.classList.contains('urppp-lg-ext-backdrop')))) {
                scheduleSync(48);
                return;
              }
            }
          } else if (m.type === 'attributes') {
            var t = m.target;
            if (t && (t.id === 'urppp-clean-root' || t.id === 'urppp-settings-panel' || t.id === 'urppp-cal-modal' || t.id === 'sidebar' || (t.classList && (t.classList.contains('uc-modal') || t.classList.contains('modal'))))) {
              scheduleSync(16);
              return;
            }
          }
        }
      });
      if (document.body) desktopObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    var cr = document.getElementById('urppp-clean-root');
    if (cr && cr !== observedCleanRoot) {
      observedCleanRoot = cr;
      desktopObs.observe(cr, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
  }

  function isOverlayOpen(el, role) {
    if (role === 'drawer') return el.classList.contains('display');
    if (el.classList.contains('open') || el.classList.contains('in') || el.classList.contains('show')) return true;
    var cal = el.closest && el.closest('#urppp-cal-modal');
    return !!(cal && !cal.classList.contains('closing'));
  }

  function syncSurfaceEffects() {
    rafId = 0;
    if (!isSkinActive()) { teardownAll(); return; }
    applyRootVars();
    if (document.getElementById('urppp-settings-panel')) ensureSection();

    var mode = effectiveMode();
    if (mode === 'off' || !svgBackdropOk) {
      detachDesktopObservers();
      if (svgApplied.size) clearSvgAll();
      engineMode = mode === 'off' ? 'frost' : (mode === 'lite' ? 'native-lite' : 'native-frost');
      syncTip();
      return;
    }

    var isLite = mode === 'lite';
    var mobile = isMobileDevice();
    if (isLite) detachDesktopObservers();
    else ensureDesktopObservers();
    engineMode = isLite ? (mobile ? 'mobile-lite' : 'compositor-lite') : 'compositor';

    var groups = isLite ? LITE_TARGET_GROUPS : TARGET_GROUPS;
    var satStr = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lg-sat')) || 1.6).toFixed(2);
    var cr = document.getElementById('urppp-clean-root');
    var cleanOpen = !!(cr && cr.classList.contains('open'));
    var keep = new Set();
    var seen = new Set();

    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      var nodes = document.querySelectorAll(group.sel);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (seen.has(el)) continue;
        if (cleanOpen && !isLite) {
          var inClean = !!(el.closest('#urppp-clean-root') || el.id === 'urppp-settings-panel' || el.closest('#urppp-cal-modal') || el.classList.contains('urppp-clean-sidebar') || el.id === 'urppp-confirm' || el.id === 'urppp-dl-progress' || el.id === 'urppp-toast');
          if (!inClean) continue;
        }
        if (group.role === 'card') {
          if (el.querySelector('#main-calendar')) continue;
          // 跳过已包在首页仪表板 .urppp-card 内的嵌套 .widget-box / .infobox，根治内部直角矩形白框与遮罩
          if (el.classList.contains('widget-box') && el.closest && el.closest('#urppp-dashboard')) continue;
          if ((el.classList.contains('infobox') || el.classList.contains('profile-user-info')) && el.closest && el.closest('.urppp-card, .uc-card')) continue;
        }
        var isOv = group.role === 'modal' || group.role === 'panel' || group.role === 'drawer';
        if (isOv && !isOverlayOpen(el, group.role)) continue;
        var ow = el.offsetWidth, oh = el.offsetHeight;
        if (ow < 20 || oh < 20) continue;

        seen.add(el);
        keep.add(el);

        var isFlush = group.role === 'chrome';
        var area = ow * oh;
        var isLargeCard = !isOv && (area > 220000 || oh > 540);
        // 移动端 TBDR GPU（3× DPR）下，大面积滚动浮层（设置/弹窗/抽屉）禁挂 SVG feDisplacementMap 与外部 rAF 背板，
        // 避免触控滑动每帧触发 200~300 万物理像素全帧回读，保留单通道 CSS 硬件磨砂与双源高光边
        var skipMobileHeavyOv = isLite && mobile && (needsIsolatedBackdrop(el) || group.role === 'drawer' || area > 110000);
        if (skipMobileHeavyOv) {
          removeBackdropNode(el);
          el.style.removeProperty('backdrop-filter');
          el.style.removeProperty('-webkit-backdrop-filter');
          svgApplied.set(el, 'css-lite');
          if (el.getAttribute('data-lg-native') !== '1') el.setAttribute('data-lg-native', '1');
          continue;
        }
        var rawBlur = isOv ? state.modalBlur : (isFlush ? Math.min(state.uiBlur, 8) : state.uiBlur);
        var blurPx = isLite ? Math.min(rawBlur, 4) : rawBlur;
        // 轻量档：桌面端对焦点浮层、移动端仅对小面积非滚动弹窗启用紧凑单通道斜面折射
        // 完整档：卡片与浮层全量折射 + 色散（超高滚动卡自动降载防白块）
        var allowSvg = !isFlush && state.bend > 0.05 && (isOv || !isLargeCard);
        var filterVal = '';
        var usedFid = '';
        if (allowSvg) {
          var cs = getComputedStyle(el);
          var maxRad = Math.min(ow, oh) * 0.5;
          var radii = [
            clamp(parseFloat(cs.borderTopLeftRadius) || 0, 0, maxRad),
            clamp(parseFloat(cs.borderTopRightRadius) || 0, 0, maxRad),
            clamp(parseFloat(cs.borderBottomRightRadius) || 0, 0, maxRad),
            clamp(parseFloat(cs.borderBottomLeftRadius) || 0, 0, maxRad)
          ];
          var dispMode = 0;
          if (!isLite && state.dispersion > 0.05) {
            if (group.role === 'panel') dispMode = state.dispersion >= 0.45 ? 2 : 0;
            else if (isOv || (!isLargeCard && state.uiBlur <= 6)) dispMode = 3;
          }
          usedFid = getSvgFilterId(ow, oh, radii, state.bend, dispMode ? state.dispersion : 0, isOv, dispMode, isLite || isLargeCard);
          if (isLite) {
            filterVal = blurPx > 0.1
              ? ('url(#' + usedFid + ') blur(' + blurPx + 'px)')
              : ('url(#' + usedFid + ')');
          } else {
            filterVal = blurPx > 4
              ? ('blur(' + blurPx + 'px) url(#' + usedFid + ') saturate(' + satStr + ')')
              : ('url(#' + usedFid + ') blur(' + blurPx + 'px) saturate(' + satStr + ')');
          }
        } else {
          filterVal = isLite ? ('blur(' + blurPx + 'px)') : ('blur(' + blurPx + 'px) saturate(' + satStr + ')');
        }
        var isolated = needsIsolatedBackdrop(el);
        var targetEl = isolated ? getOrCreateBackdropNode(el, group.role) : el;
        if (isolated) {
          syncBackdropGeometry(el, targetEl);
          if (usedFid && !svgDecoded.has(usedFid)) {
            // <feImage> 首次解码期间保留 CSS ::before 磨砂过渡，解码瞬间切换折射背板零空窗
            el.removeAttribute('data-lg-backdrop');
            setTimeout(function () {
              if (keep.has(el) && backdropNodes.has(el)) el.setAttribute('data-lg-backdrop', '1');
            }, 28);
          } else {
            el.setAttribute('data-lg-backdrop', '1');
          }
        }
        if (svgApplied.get(el) !== filterVal) {
          targetEl.style.setProperty('backdrop-filter', filterVal, 'important');
          targetEl.style.setProperty('-webkit-backdrop-filter', filterVal, 'important');
          svgApplied.set(el, filterVal);
        }
        if (el.getAttribute('data-lg-native') !== '1') el.setAttribute('data-lg-native', '1');
      }
    }

    svgApplied.forEach(function (_, el) {
      if (!keep.has(el)) {
        el.style.removeProperty('backdrop-filter');
        el.style.removeProperty('-webkit-backdrop-filter');
        el.removeAttribute('data-lg-native');
        removeBackdropNode(el);
        svgApplied.delete(el);
      }
    });
    syncTip();
  }

  function scheduleSync(delayMs) {
    if (!isSkinActive()) return;
    if (delayMs) {
      clearTimeout(scanTimer);
      scanTimer = setTimeout(function () {
        scanTimer = 0;
        if (!rafId) rafId = requestAnimationFrame(syncSurfaceEffects);
      }, delayMs);
      return;
    }
    if (!rafId) rafId = requestAnimationFrame(syncSurfaceEffects);
  }

  function teardownAll() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    detachDesktopObservers();
    if (panelObs) { panelObs.disconnect(); panelObs = null; }
    observedPanel = null;
    clearSvgAll();
    applyRootVars();
    var sec = document.getElementById(SEC_ID);
    if (sec) sec.remove();
    engineMode = 'frost';
  }

  function bindSettingsPanelObserver() {
    var panel = document.getElementById('urppp-settings-panel');
    if (!panel || panel === observedPanel) return;
    if (panelObs) panelObs.disconnect();
    observedPanel = panel;
    // 仅观察设置面板自身的 class 变更（subtree: false），零全树扫描且兼容未写入 urppp-settings-open 的旧版主脚本
    panelObs = new MutationObserver(function () {
      if (!isSkinActive()) return;
      ensureSection();
      if (effectiveMode() !== 'off') syncSurfaceEffects();
    });
    panelObs.observe(panel, { attributes: true, attributeFilter: ['class'] });
  }

  /* -------------------------------------------------- 设置分区（主题独占，按需挂载） */
  var pluginStylesInjected = false;
  function injectPluginStyles() {
    if (pluginStylesInjected || document.getElementById(STYLE_ID)) return;
    pluginStylesInjected = true;
    var css = '#' + SEC_ID + ' .urppp-lg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 10px}' +
      '#' + SEC_ID + ' .urppp-lg-head h3{margin:0!important}' +
      '#' + SEC_ID + ' .urppp-lg-ver{font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--text-muted,#8E8E93)}' +
      '#' + SEC_ID + ' .urppp-lg-mode-row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}' +
      '#' + SEC_ID + ' .urppp-lg-mode-lbl{font-size:12.5px;font-weight:500;color:var(--text,#1D1D1F);white-space:nowrap}' +
      '#' + SEC_ID + ' .urppp-lg-seg{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:3px;border-radius:10px;border:1px solid var(--border,rgba(0,0,0,.1));background:var(--lg-within,rgba(0,0,0,.05));flex:1;max-width:210px}' +
      '#' + SEC_ID + ' .urppp-lg-seg button{border:0;border-radius:7px;padding:5px 8px;font-size:12px;font-weight:500;background:transparent;color:var(--text-secondary,#6E6E73);cursor:pointer;transition:background .15s,color .15s}' +
      '#' + SEC_ID + ' .urppp-lg-seg button.ac{background:var(--primary,#0071E3);color:#FFFFFF;font-weight:600}' +
      '#' + SEC_ID + ' .urppp-lg-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:8px 10px;margin-bottom:10px;border-radius:10px;border:1px solid var(--border,rgba(0,0,0,.1));background:var(--lg-within,rgba(0,0,0,.05));color:var(--text,#1D1D1F);font-size:12.5px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s}' +
      '#' + SEC_ID + ' .urppp-lg-toggle.ac{background:var(--primary,#0071E3);border-color:transparent;color:#FFFFFF}' +
      '#' + SEC_ID + ' .urppp-lg-toggle em{font-style:normal;font-size:11px;opacity:.85}' +
      '#' + SEC_ID + ' .urppp-lg-presets{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}' +
      '#' + SEC_ID + ' .urppp-lg-preset{padding:5px 10px;border-radius:999px;border:1px solid var(--border,rgba(0,0,0,.1));background:transparent;color:var(--text-secondary,#6E6E73);font-size:11.5px;font-weight:500;cursor:pointer}' +
      '#' + SEC_ID + ' .urppp-lg-sliders{display:grid;gap:8px}' +
      '#' + SEC_ID + ' .urppp-lg-row{display:grid;grid-template-columns:86px 1fr 44px;align-items:center;gap:8px;margin:0;font-size:12px;color:var(--text-secondary,#6E6E73);transition:opacity .15s}' +
      '#' + SEC_ID + ' .urppp-lg-row.is-disabled{opacity:.42}' +
      '#' + SEC_ID + ' .urppp-lg-row input[type="range"]{width:100%;margin:0;cursor:pointer}' +
      '#' + SEC_ID + ' .urppp-lg-row.is-disabled input[type="range"]{cursor:default}' +
      '#' + SEC_ID + ' .urppp-lg-val{text-align:right;font-variant-numeric:tabular-nums;color:var(--text,#1D1D1F);font-size:11.5px;font-weight:600}' +
      '#' + SEC_ID + ' .urppp-lg-tip{margin:10px 0 0;font-size:11.5px;line-height:1.5;color:var(--text-muted,#8E8E93)}';
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function setRangeFill(input) {
    var min = Number(input.min || 0), max = Number(input.max || 100), val = Number(input.value || 0);
    var pct = max > min ? clamp(((val - min) / (max - min)) * 100, 0, 100) : 0;
    input.style.setProperty('--urppp-range-pct', pct.toFixed(1) + '%');
  }

  function ensureSection() {
    if (!isSkinActive()) return null;
    var pane = document.querySelector('#urppp-settings-panel [data-pane="theme"]');
    if (!pane) return null;
    var existing = document.getElementById(SEC_ID);
    if (existing) return existing;
    injectPluginStyles();
    var sec = document.createElement('section');
    sec.className = 'urppp-set-sec';
    sec.id = SEC_ID;
    sec.innerHTML =
      '<div class="urppp-lg-head"><h3>液态玻璃光学引擎</h3><span class="urppp-lg-ver">v' + VERSION + '</span></div>' +
      '<div class="urppp-lg-mode-row">' +
        '<span class="urppp-lg-mode-lbl">光学折射</span>' +
        '<div class="urppp-lg-seg" role="radiogroup" aria-label="光学折射档位">' +
          '<button type="button" data-lg-mode="off">关闭</button>' +
          '<button type="button" data-lg-mode="lite">轻量</button>' +
          '<button type="button" data-lg-mode="full">完整</button>' +
        '</div>' +
      '</div>' +
      '<button type="button" class="urppp-lg-toggle" data-lg-toggle="clear"><span>晶透全透明</span><em></em></button>' +
      '<div class="urppp-lg-presets">' +
        Object.keys(PRESETS).map(function (k) {
          return '<button type="button" class="urppp-lg-preset" data-lg-preset="' + k + '">' + PRESETS[k].label + '</button>';
        }).join('') +
      '</div>' +
      '<div class="urppp-lg-sliders">' +
        '<label class="urppp-lg-row" data-lg-row="bend"><span>折射弯折</span><input type="range" min="0" max="3" step="0.05" data-lg-range="bend"><span class="urppp-lg-val" data-lg-val="bend"></span></label>' +
        '<label class="urppp-lg-row" data-lg-row="dispersion"><span>边缘色散</span><input type="range" min="0" max="2" step="0.05" data-lg-range="dispersion"><span class="urppp-lg-val" data-lg-val="dispersion"></span></label>' +
        '<label class="urppp-lg-row" data-lg-row="uiBlur"><span>界面模糊</span><input type="range" min="0" max="24" step="1" data-lg-range="uiBlur"><span class="urppp-lg-val" data-lg-val="uiBlur"></span></label>' +
        '<label class="urppp-lg-row" data-lg-row="modalBlur"><span>弹窗/设置模糊</span><input type="range" min="0" max="16" step="0.5" data-lg-range="modalBlur"><span class="urppp-lg-val" data-lg-val="modalBlur"></span></label>' +
        '<label class="urppp-lg-row" data-lg-row="rim"><span>边缘高光</span><input type="range" min="0" max="1" step="0.05" data-lg-range="rim"><span class="urppp-lg-val" data-lg-val="rim"></span></label>' +
      '</div>' +
      '<p class="urppp-lg-tip" id="urppp-lg-tip"></p>';
    var bgSec = document.getElementById('urppp-set-background');
    if (bgSec && bgSec.parentNode === pane) bgSec.after(sec);
    else pane.appendChild(sec);
    bindSettingsPanelObserver();
    syncControls();
    return sec;
  }

  function formatVal(k, v) {
    if (k === 'uiBlur') return Math.round(v) + 'px';
    if (k === 'modalBlur') return Number(v).toFixed(1).replace(/\.0$/, '') + 'px';
    return Number(v).toFixed(2);
  }

  function syncTip() {
    var tip = document.getElementById('urppp-lg-tip');
    if (!tip) return;
    var mode = effectiveMode();
    var msg;
    if (mode === 'off') {
      msg = '提示：已关闭光学折射，仅保留基础通透层次；切换到「轻量」或「完整」可恢复边缘高光与弯折。';
    } else if (mode === 'lite') {
      if (isMobileDevice()) {
        msg = svgBackdropOk
          ? '提示：移动端轻量档免除滚动卡片与大浮层逐帧离屏回读（零触屏打断），保障滑屏跟手；固定栏与浮层保留单通道轻磨砂和双源高光，小弹窗启用紧凑折射。'
          : '提示：当前内核不支持 SVG 折射；移动端轻量档免除滚动卡片离屏模糊，固定栏与浮层保留轻磨砂和双源高光，保障滑屏流畅。';
      } else {
        msg = svgBackdropOk
          ? '提示：桌面轻量档仅对设置面板、弹窗、抽屉启用紧凑单通道斜面折射（关色散、零全页扫描），兼顾通透弯折与核显流畅。'
          : '提示：当前浏览器内核不支持 SVG 折射；轻量档启用单通道轻磨砂与定向高光边。';
      }
    } else {
      msg = svgBackdropOk
        ? '提示：完整档对卡片与浮层全量启用斜面折射与色散（超高滚动卡自动降载防白块）；若核显或手机掉帧，可切回「轻量」档。'
        : '提示：当前浏览器内核不支持 SVG 折射，完整档已启用原生硬件磨砂与双源高光边。';
    }
    if (tip.textContent !== msg) tip.textContent = msg;
  }

  function syncControls() {
    var sec = document.getElementById(SEC_ID);
    if (!sec) return;
    var mode = effectiveMode();
    sec.querySelectorAll('[data-lg-mode]').forEach(function (btn) {
      var ac = btn.getAttribute('data-lg-mode') === state.mode;
      btn.classList.toggle('ac', ac);
      btn.setAttribute('aria-pressed', String(ac));
    });
    sec.querySelectorAll('[data-lg-toggle]').forEach(function (btn) {
      var on = !!state[btn.getAttribute('data-lg-toggle')];
      btn.classList.toggle('ac', on);
      btn.setAttribute('aria-pressed', String(on));
      var em = btn.querySelector('em');
      if (em) em.textContent = on ? '已开' : '已关';
    });
    sec.querySelectorAll('[data-lg-range]').forEach(function (input) {
      var k = input.getAttribute('data-lg-range');
      var disabled = (mode === 'off' && (k === 'bend' || k === 'dispersion' || k === 'rim'))
        || (mode === 'lite' && k === 'dispersion')
        || (!svgBackdropOk && (k === 'bend' || k === 'dispersion'));
      input.disabled = disabled;
      var row = input.closest && input.closest('.urppp-lg-row');
      if (row) row.classList.toggle('is-disabled', disabled);
      input.value = String(state[k]);
      setRangeFill(input);
      var valEl = sec.querySelector('[data-lg-val="' + k + '"]');
      if (valEl) valEl.textContent = formatVal(k, state[k]);
    });
    syncTip();
  }

  // 主脚本设置入口按钮在点击回调里调用了 event.stopPropagation()，必须在捕获阶段监听才不会被截断
  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (!t.closest('#urppp-nav-settings, #uc-settings, .urppp-nav-settings')) return;
    if (!isSkinActive()) return;
    var mount = function () {
      if (!isSkinActive()) return;
      ensureSection();
      bindSettingsPanelObserver();
      if (effectiveMode() !== 'off') syncSurfaceEffects();
    };
    setTimeout(mount, 0);
    setTimeout(mount, 60);
  }, true);

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var modeBtn = t.closest('#' + SEC_ID + ' [data-lg-mode]');
    if (modeBtn) {
      var nextMode = modeBtn.getAttribute('data-lg-mode');
      if (nextMode === 'off' || nextMode === 'lite' || nextMode === 'full') {
        state.mode = nextMode;
        applyRootVars();
        syncControls();
        persistSoon();
        syncSurfaceEffects();
      }
      return;
    }
    var toggle = t.closest('#' + SEC_ID + ' [data-lg-toggle]');
    if (toggle) {
      var k = toggle.getAttribute('data-lg-toggle');
      state[k] = !state[k];
      applyRootVars();
      syncControls();
      persistSoon();
      scheduleSync();
      return;
    }
    var preset = t.closest('#' + SEC_ID + ' [data-lg-preset]');
    if (preset) {
      var p = PRESETS[preset.getAttribute('data-lg-preset')];
      if (!p) return;
      if (state.mode === 'off') state.mode = defaultMode();
      state.clear = p.clear; state.bend = p.bend; state.dispersion = p.dispersion;
      state.uiBlur = p.uiBlur; state.modalBlur = p.modalBlur; state.rim = p.rim;
      applyRootVars();
      syncControls();
      persistSoon();
      syncSurfaceEffects();
    }
  });

  document.addEventListener('input', function (ev) {
    var input = ev.target;
    if (!input || !input.matches || !input.matches('#' + SEC_ID + ' [data-lg-range]')) return;
    var k = input.getAttribute('data-lg-range');
    state[k] = Number(input.value);
    setRangeFill(input);
    var valEl = document.querySelector('#' + SEC_ID + ' [data-lg-val="' + k + '"]');
    if (valEl) valEl.textContent = formatVal(k, state[k]);
    applyRootVars();
    persistSoon();
    scheduleSync(32);
  });

  /* -------------------------------------------------- 过滤型根状态监听（零无关唤醒） */
  function readRootSig() {
    var root = document.documentElement;
    var cl = root.classList;
    return [
      isSkinActive() ? '1' : '0',
      cl.contains('urppp-mobile') ? '1' : '0',
      cl.contains('urppp-custom-bg') ? '1' : '0',
      cl.contains('urppp-theme-dark') ? '1' : '0',
      cl.contains('urppp-settings-open') ? '1' : '0',
      cl.contains('urppp-modal-open') ? '1' : '0',
      cl.contains('urppp-drawer-open') ? '1' : '0'
    ].join('|');
  }
  var lastRootSig = readRootSig();

  rootObs = new MutationObserver(function () {
    var nextSig = readRootSig();
    if (nextSig === lastRootSig) return;
    var prevCore = lastRootSig.slice(0, 7);
    var nextCore = nextSig.slice(0, 7);
    var prevOverlay = lastRootSig.slice(8);
    var nextOverlay = nextSig.slice(8);
    lastRootSig = nextSig;
    if (!isSkinActive()) { teardownAll(); return; }
    if (prevCore !== nextCore) applyRootVars();
    if (document.getElementById('urppp-settings-panel')) {
      ensureSection();
      bindSettingsPanelObserver();
    }
    var mode = effectiveMode();
    if (mode === 'off') return;
    // 浮层开启/关闭零延迟同步挂接外部折射背板（轻量档与完整档均即时响应，轻量档无普通卡片扫描）
    if (prevOverlay !== nextOverlay) syncSurfaceEffects();
    else if (mode === 'full') scheduleSync();
  });
  rootObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-urppp-skin', 'class'] });

  window.addEventListener('resize', function () {
    if (isSkinActive() && effectiveMode() !== 'off') {
      backdropNodes.forEach(function (node, hostEl) { syncBackdropGeometry(hostEl, node); });
      if (effectiveMode() === 'full') scheduleSync(120);
    }
  }, { passive: true });

  function setMode(next) {
    if (next !== 'off' && next !== 'lite' && next !== 'full') return;
    state.mode = next;
    applyRootVars(); syncControls(); persistSoon(); syncSurfaceEffects();
  }
  function enable() { setMode(defaultMode()); }
  function disable() { setMode('off'); }

  if (host) {
    try {
      host.register({
        id: ID,
        type: 'plugin',
        name: '液态玻璃光学引擎',
        description: '三档折射架构（关闭/轻量/完整）：外部兄弟背板隔离滚动树，轻量档焦点浮层紧凑折射零全页扫描',
        author: 'Chao_Lan',
        version: VERSION,
        subpanels: {
          glass: {
            label: '液态玻璃',
            open: function () {
              var sec = ensureSection();
              if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'center' });
              syncControls();
            }
          }
        }
      });
    } catch (_) {}
  }
  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('URP++ 液态玻璃：完整折射', function () { setMode('full'); });
      GM_registerMenuCommand('URP++ 液态玻璃：轻量折射', function () { setMode('lite'); });
      GM_registerMenuCommand('URP++ 液态玻璃：关闭折射', disable);
    }
  } catch (_) {}

  window.__urpppLiquidGlass = {
    version: VERSION,
    refresh: function () { scheduleSync(); },
    setMode: setMode,
    enable: enable,
    disable: disable,
    state: function () {
      return Object.assign({}, state, {
        on: state.mode !== 'off',
        engine: engineMode,
        skinActive: isSkinActive(),
        customBg: hasCustomBg(),
        applied: svgApplied.size,
        webgl: false
      });
    }
  };

  function boot() {
    lastRootSig = readRootSig();
    applyRootVars();
    if (isSkinActive()) {
      var mode = effectiveMode();
      if (document.getElementById('urppp-settings-panel')) {
        ensureSection();
        bindSettingsPanelObserver();
      }
      if (mode === 'off') {
        engineMode = 'frost';
      } else if (mode === 'lite') {
        engineMode = svgBackdropOk ? (isMobileDevice() ? 'mobile-lite' : 'compositor-lite') : 'native-lite';
        if (document.querySelector('#urppp-settings-panel.open, #urppp-clean-root .uc-modal.open, #urppp-cal-modal.open')) {
          syncSurfaceEffects();
        }
      } else {
        scheduleSync();
      }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
