/* =============================================================================
 * URP++ 插件：液态玻璃光学引擎（liquid-glass-refract） v2.1.2 (外部兄弟背板隔离 + 零延迟弹窗折射 + 去嵌套框)
 *
 * 架构原则：
 *  1. 移动端性能护航（默认开启）：纯 CSS 单通道硬件轻磨砂（无 saturate 二次滤镜）。
 *     零 body MutationObserver、零 ResizeObserver、零 IntersectionObserver、
 *     零 getComputedStyle 回流、零内联 backdrop-filter 写入、零冗余根变量回写；
 *     触控按下瞬间 320ms 静默暂歇动态壁纸动画，释放 GPU 队列优先呈现按钮反馈。
 *  2. 桌面 Chromium：合成器原生 backdrop-filter + 像素对齐 SVG 斜面折射与色散，
 *     含内部滚动区的设置面板/弹窗全部走独立底层 .urppp-lg-backdrop 背板隔离，
 *     滚屏期间 0 DOM 修改、0 渲染表面重建，根治滑动内容未加载与白块闪烁。
 *  3. 非 Chromium（Safari / Firefox）：原生硬件 backdrop-filter + 定向高光边。
 *  4. 严格主题隔离与状态去抖：rootObs 仅响应皮肤/暗色/背景/移动端实质变更，
 *     切回其他主题时一键断开观察器并清理滤镜/变量/设置分区。
 * ========================================================================== */
(function () {
  'use strict';

  var ID = 'liquid-glass-refract';
  var VERSION = '2.1.2';
  var SEC_ID = 'urppp-lg-sec';
  var STYLE_ID = 'urppp-lg-plugin-style';
  var SVG_ID = 'urppp-lg-svg-defs';
  var host = (typeof window.__urpppPlugin === 'object' && window.__urpppPlugin) || null;

  var PRESETS = {
    apple: { label: 'Apple 标准', clear: false, bend: 1.85, dispersion: 0.72, uiBlur: 10, modalBlur: 2.0, rim: 0.44 },
    clear: { label: '晶透强折射', clear: true,  bend: 2.35, dispersion: 1.10, uiBlur: 4,  modalBlur: 1.0, rim: 0.62 },
    soft:  { label: '柔雾护眼',   clear: false, bend: 1.35, dispersion: 0.40, uiBlur: 18, modalBlur: 6.0, rim: 0.34 },
    prism: { label: '强色散',     clear: false, bend: 2.50, dispersion: 1.80, uiBlur: 6,  modalBlur: 1.5, rim: 0.56 }
  };

  var TARGET_GROUPS = [
    { role: 'modal',  sel: '#urppp-clean-root .uc-modal, #urppp-cal-modal .cal-dialog, .modal.in .modal-content, .modal.show .modal-content, #urppp-confirm, #urppp-dl-progress, #urppp-toast' },
    { role: 'panel',  sel: '#urppp-settings-panel, html > #urpppp-subpanel' },
    { role: 'drawer', sel: '#sidebar.urppp-clean-sidebar.display' },
    { role: 'chrome', sel: '#urppp-clean-root.open .uc-top, #urppp-clean-root.open .uc-tabbar, #navbar, #sidebar:not(.urppp-clean-sidebar)' },
    { role: 'card',   sel: '#urppp-clean-root.open .uc-card, .widget-box, .panel, .well, .infobox, .profile-user-info, .urppp-card, .urppp-stat-card, .urppp-db-card, .urppp-db-panel' }
  ];

  var kv = (host && typeof host.pluginStorage === 'function')
    ? host.pluginStorage(ID)
    : {
        get: function (k) { return typeof GM_getValue === 'function' ? GM_getValue('urppp_lg2_' + k) : undefined; },
        set: function (k, v) { if (typeof GM_setValue === 'function') GM_setValue('urppp_lg2_' + k, v); }
      };

  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
  function readNum(k, def, min, max) { var v = Number(kv.get(k)); return isFinite(v) ? clamp(v, min, max) : def; }
  function readBool(k, def) { var v = kv.get(k); return typeof v === 'boolean' ? v : def; }

  var state = {
    on: readBool('on', true),
    clear: readBool('clear', false),
    mobileLite: readBool('mobileLite', true),
    bend: readNum('bend', 1.85, 0, 3.0),
    dispersion: readNum('dispersion', 0.72, 0, 2.0),
    uiBlur: readNum('uiBlur', 10, 0, 24),
    modalBlur: readNum('modalBlur', 2.0, 0, 12),
    rim: readNum('rim', 0.44, 0, 1.0)
  };

  var saveTimer = 0;
  function persistSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      Object.keys(state).forEach(function (k) { kv.set(k, state[k]); });
    }, 180);
  }

  function isSkinActive() { return document.documentElement.getAttribute('data-urppp-skin') === 'liquid-glass'; }
  function hasCustomBg() { return document.documentElement.classList.contains('urppp-custom-bg'); }
  function isMobileDevice() {
    try {
      if (document.documentElement.classList.contains('urppp-mobile')) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) <= 900) return true;
      return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent || '');
    } catch (_) { return false; }
  }
  function isMobileLiteActive() { return isMobileDevice() && !!state.mobileLite; }
  function reducedTransparency() {
    try { return matchMedia('(prefers-reduced-transparency: reduce)').matches; } catch (_) { return false; }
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
      if (root.classList.contains('urppp-lg-clear')) { root.classList.remove('urppp-lg-clear'); mutatedClass = true; }
      if (root.classList.contains('urppp-lg-mobile-lite')) { root.classList.remove('urppp-lg-mobile-lite'); mutatedClass = true; }
      clearRootVarIfPresent(root, '--lg-blur');
      clearRootVarIfPresent(root, '--lg-blur-modal');
      clearRootVarIfPresent(root, '--lg-rim-shine');
      clearRootVarIfPresent(root, '--lg-glass-bend');
      clearRootVarIfPresent(root, '--lg-glass-dispersion');
      if (mutatedClass && rootObs) rootObs.takeRecords();
      return;
    }
    var lite = isMobileLiteActive();
    var wantClear = !!state.clear;
    if (root.classList.contains('urppp-lg-clear') !== wantClear) {
      root.classList.toggle('urppp-lg-clear', wantClear);
      mutatedClass = true;
    }
    if (root.classList.contains('urppp-lg-mobile-lite') !== lite) {
      root.classList.toggle('urppp-lg-mobile-lite', lite);
      mutatedClass = true;
    }
    setRootVarIfChanged(root, '--lg-blur', (lite ? Math.min(state.uiBlur, 4) : state.uiBlur) + 'px');
    setRootVarIfChanged(root, '--lg-blur-modal', (lite ? Math.min(state.modalBlur, 4) : state.modalBlur) + 'px');
    setRootVarIfChanged(root, '--lg-rim-shine', state.on ? String(state.rim) : '0');
    setRootVarIfChanged(root, '--lg-glass-bend', String(state.bend));
    setRootVarIfChanged(root, '--lg-glass-dispersion', String(state.dispersion));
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
  var rafId = 0;
  var scanTimer = 0;
  var touchPauseTimer = 0;

  function clearTouchPause() {
    clearTimeout(touchPauseTimer);
    touchPauseTimer = 0;
    if (document.documentElement) document.documentElement.classList.remove('urppp-lg-touching');
  }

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
    if (!hostEl || !node || !hostEl.isConnected) return false;
    var r = hostEl.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return false;
    var cs = getComputedStyle(hostEl);
    node.style.left = r.left.toFixed(1) + 'px';
    node.style.top = r.top.toFixed(1) + 'px';
    node.style.width = r.width.toFixed(1) + 'px';
    node.style.height = r.height.toFixed(1) + 'px';
    node.style.borderRadius = cs.borderRadius || '20px';
    node.style.opacity = cs.opacity || '1';
    return true;
  }

  function trackBackdropAnimation(hostEl, node, durationMs) {
    var oldId = backdropTrackers.get(hostEl);
    if (oldId) cancelAnimationFrame(oldId);
    var endAt = performance.now() + (durationMs || 480);
    function tick() {
      if (!hostEl.isConnected || !node.isConnected || backdropNodes.get(hostEl) !== node) {
        backdropTrackers.delete(hostEl);
        return;
      }
      syncBackdropGeometry(hostEl, node);
      if (performance.now() < endAt) {
        backdropTrackers.set(hostEl, requestAnimationFrame(tick));
      } else {
        backdropTrackers.delete(hostEl);
      }
    }
    syncBackdropGeometry(hostEl, node);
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

  function buildDisplacementMap(w, h, radius, depth, bend, isOverlay, compact) {
    // 边缘折射只在 14~24px 斜面有效，96px 上限即可保持光滑且将 PNG 编解码提速 4 倍，消除弹窗折射延迟
    var ratio = compact ? 0.14 : (isOverlay ? 0.18 : 0.16);
    var maxSide = compact ? 72 : (isOverlay ? 96 : 84);
    var cols = clamp(Math.round(w * ratio), 32, maxSide);
    var rows = clamp(Math.round(h * ratio), 32, maxSide);
    var hw = w / 2, hh = h / 2;
    var r = clamp(radius, 0, Math.min(hw, hh));
    var turn = Math.min(Math.max(r, depth), Math.min(hw, hh));
    var c = document.createElement('canvas');
    c.width = cols; c.height = rows;
    var ctx = c.getContext('2d');
    var img = ctx.createImageData(cols, rows);
    var d = img.data;
    var capPull = compact ? 18 : (isOverlay ? 40 : 28);
    var maxPull = clamp(Math.abs(bend) * depth * 0.82, 4, capPull);

    for (var row = 0; row < rows; row++) {
      var py = ((row + 0.5) / rows) * h - hh;
      for (var col = 0; col < cols; col++) {
        var px = ((col + 0.5) / cols) * w - hw;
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

  function getSvgFilterId(w, h, radius, bend, dispersion, isOverlay, dispMode, compact) {
    var qw = Math.max(24, Math.ceil(w / 8) * 8);
    var qh = Math.max(24, Math.ceil(h / 8) * 8);
    var qr = Math.round(radius / 2) * 2;
    var key = (compact ? 'M' : (isOverlay ? 'O' : 'C')) + (dispMode || 0) + '_' + qw + 'x' + qh + '_' + qr + '_' + Math.round(bend * 10) + '_' + Math.round((dispersion || 0) * 10);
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
    if (!svgBackdropOk || isMobileLiteActive() || !isSkinActive() || !state.on) {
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

    // 移动端护航 / 折射关闭 / 降低透明度 / 非 Chromium：零 DOM 扫描，100% 由 CSS 硬件磨砂承担
    if (!state.on || reducedTransparency() || isMobileLiteActive() || !svgBackdropOk) {
      detachDesktopObservers();
      if (svgApplied.size) clearSvgAll();
      engineMode = !state.on || reducedTransparency() ? 'frost' : (isMobileLiteActive() ? 'compositor-lite' : 'native-frost');
      syncTip();
      return;
    }

    ensureDesktopObservers();
    engineMode = 'compositor';
    var satStr = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--lg-sat')) || 1.6).toFixed(2);
    var cr = document.getElementById('urppp-clean-root');
    var cleanOpen = !!(cr && cr.classList.contains('open'));
    var keep = new Set();
    var seen = new Set();

    for (var g = 0; g < TARGET_GROUPS.length; g++) {
      var group = TARGET_GROUPS[g];
      var nodes = document.querySelectorAll(group.sel);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (seen.has(el)) continue;
        if (cleanOpen) {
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
        var blurPx = isOv ? state.modalBlur : (isFlush ? Math.min(state.uiBlur, 8) : state.uiBlur);
        // 超高/超大滚动卡片（如 12 节课表卡）即使在晶透模式下也不套 SVG feDisplacementMap，避免滚动时下方瓦片空白
        var allowSvg = !isFlush && state.bend > 0.05 && (isOv || !isLargeCard);
        var filterVal = '';
        var usedFid = '';
        if (allowSvg) {
          var cs = getComputedStyle(el);
          var radius = clamp(parseFloat(cs.borderTopLeftRadius) || 0, 0, Math.min(ow, oh) * 0.5);
          var dispMode = 0;
          if (state.dispersion > 0.05) {
            if (group.role === 'panel') dispMode = state.dispersion >= 0.45 ? 2 : 0;
            else if (isOv || (!isLargeCard && state.uiBlur <= 6)) dispMode = 3;
          }
          usedFid = getSvgFilterId(ow, oh, radius, state.bend, dispMode ? state.dispersion : 0, isOv, dispMode, isLargeCard);
          filterVal = blurPx > 4
            ? ('blur(' + blurPx + 'px) url(#' + usedFid + ') saturate(' + satStr + ')')
            : ('url(#' + usedFid + ') blur(' + blurPx + 'px) saturate(' + satStr + ')');
        } else {
          filterVal = 'blur(' + blurPx + 'px) saturate(' + satStr + ')';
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
    clearTouchPause();
    detachDesktopObservers();
    clearSvgAll();
    applyRootVars();
    var sec = document.getElementById(SEC_ID);
    if (sec) sec.remove();
    engineMode = 'frost';
  }

  /* -------------------------------------------------- 设置分区（主题独占，按需挂载） */
  var pluginStylesInjected = false;
  function injectPluginStyles() {
    if (pluginStylesInjected || document.getElementById(STYLE_ID)) return;
    pluginStylesInjected = true;
    var css = '#' + SEC_ID + ' .urppp-lg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}' +
      '#' + SEC_ID + ' .urppp-lg-head h3{margin:0!important}' +
      '#' + SEC_ID + ' .urppp-lg-ver{font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--text-muted,#8E8E93)}' +
      '#' + SEC_ID + ' .urppp-lg-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}' +
      '#' + SEC_ID + ' .urppp-lg-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;border:1px solid var(--border,rgba(0,0,0,.1));background:var(--lg-within,rgba(0,0,0,.05));color:var(--text,#1D1D1F);font-size:12.5px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s}' +
      '#' + SEC_ID + ' .urppp-lg-toggle.ac{background:var(--primary,#0071E3);border-color:transparent;color:#FFFFFF}' +
      '#' + SEC_ID + ' .urppp-lg-toggle em{font-style:normal;font-size:11px;opacity:.85}' +
      '#' + SEC_ID + ' .urppp-lg-presets{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}' +
      '#' + SEC_ID + ' .urppp-lg-preset{padding:5px 10px;border-radius:999px;border:1px solid var(--border,rgba(0,0,0,.1));background:transparent;color:var(--text-secondary,#6E6E73);font-size:11.5px;font-weight:500;cursor:pointer}' +
      '#' + SEC_ID + ' .urppp-lg-sliders{display:grid;gap:8px}' +
      '#' + SEC_ID + ' .urppp-lg-row{display:grid;grid-template-columns:86px 1fr 44px;align-items:center;gap:8px;margin:0;font-size:12px;color:var(--text-secondary,#6E6E73)}' +
      '#' + SEC_ID + ' .urppp-lg-row input[type="range"]{width:100%;margin:0;cursor:pointer}' +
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
      '<div class="urppp-lg-grid">' +
        '<button type="button" class="urppp-lg-toggle" data-lg-toggle="on"><span>光学折射</span><em></em></button>' +
        '<button type="button" class="urppp-lg-toggle" data-lg-toggle="clear"><span>晶透全透明</span><em></em></button>' +
        '<button type="button" class="urppp-lg-toggle" data-lg-toggle="mobileLite" style="grid-column:1/-1"><span>移动端性能护航（单通道轻磨砂，零 JS 扫描）</span><em></em></button>' +
      '</div>' +
      '<div class="urppp-lg-presets">' +
        Object.keys(PRESETS).map(function (k) {
          return '<button type="button" class="urppp-lg-preset" data-lg-preset="' + k + '">' + PRESETS[k].label + '</button>';
        }).join('') +
      '</div>' +
      '<div class="urppp-lg-sliders">' +
        '<label class="urppp-lg-row"><span>折射弯折</span><input type="range" min="0" max="3" step="0.05" data-lg-range="bend"><span class="urppp-lg-val" data-lg-val="bend"></span></label>' +
        '<label class="urppp-lg-row"><span>边缘色散</span><input type="range" min="0" max="2" step="0.05" data-lg-range="dispersion"><span class="urppp-lg-val" data-lg-val="dispersion"></span></label>' +
        '<label class="urppp-lg-row"><span>界面模糊</span><input type="range" min="0" max="24" step="1" data-lg-range="uiBlur"><span class="urppp-lg-val" data-lg-val="uiBlur"></span></label>' +
        '<label class="urppp-lg-row"><span>弹窗/设置模糊</span><input type="range" min="0" max="12" step="0.5" data-lg-range="modalBlur"><span class="urppp-lg-val" data-lg-val="modalBlur"></span></label>' +
        '<label class="urppp-lg-row"><span>边缘高光</span><input type="range" min="0" max="1" step="0.05" data-lg-range="rim"><span class="urppp-lg-val" data-lg-val="rim"></span></label>' +
      '</div>' +
      '<p class="urppp-lg-tip" id="urppp-lg-tip"></p>';
    var bgSec = document.getElementById('urppp-set-background');
    if (bgSec && bgSec.parentNode === pane) bgSec.after(sec);
    else pane.appendChild(sec);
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
    var msg = !state.on
      ? '提示：已关闭光学折射并切换为轻磨砂，滑动更省资源；重新开启「光学折射」可恢复边缘弯折与高光。'
      : (isMobileLiteActive()
        ? '提示：移动端性能护航已启用（纯 CSS 单通道硬件轻磨砂，零 JS 扫描与根样式回写）；旗舰机型可关闭以体验全量折射。'
        : '提示：开启光学折射会增加图形渲染负担。清爽模式巨型课表卡在常规模糊下自动降载；若仍掉帧可调低弯折或色散。');
    if (tip.textContent !== msg) tip.textContent = msg;
  }

  function syncControls() {
    var sec = document.getElementById(SEC_ID);
    if (!sec) return;
    sec.querySelectorAll('[data-lg-toggle]').forEach(function (btn) {
      var on = !!state[btn.getAttribute('data-lg-toggle')];
      btn.classList.toggle('ac', on);
      btn.setAttribute('aria-pressed', String(on));
      var em = btn.querySelector('em');
      if (em) em.textContent = on ? '已开' : '已关';
    });
    sec.querySelectorAll('[data-lg-range]').forEach(function (input) {
      var k = input.getAttribute('data-lg-range');
      input.value = String(state[k]);
      setRangeFill(input);
      var valEl = sec.querySelector('[data-lg-val="' + k + '"]');
      if (valEl) valEl.textContent = formatVal(k, state[k]);
    });
    syncTip();
  }

  // 移动端液态玻璃 + 动态壁纸下，手指按下瞬间暂歇壁纸位移 320ms（位移 <0.3px 肉眼无感），
  // 立即清空 GPU 连续离屏模糊排队，让按钮按压与界面切换跟手响应
  document.addEventListener('pointerdown', function () {
    if (!isSkinActive() || !isMobileLiteActive()) return;
    var root = document.documentElement;
    if (!root || !root.classList.contains('urppp-custom-bg-animated')) return;
    root.classList.add('urppp-lg-touching');
    clearTimeout(touchPauseTimer);
    touchPauseTimer = setTimeout(clearTouchPause, 320);
  }, { passive: true, capture: true });

  document.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest('#urppp-nav-settings, #uc-settings')) {
      if (isSkinActive()) {
        setTimeout(function () {
          ensureSection();
          if (!isMobileLiteActive()) syncSurfaceEffects();
        }, 0);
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
      state.on = true;
      state.clear = p.clear; state.bend = p.bend; state.dispersion = p.dispersion;
      state.uiBlur = p.uiBlur; state.modalBlur = p.modalBlur; state.rim = p.rim;
      applyRootVars();
      syncControls();
      persistSoon();
      scheduleSync();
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
    if (!isMobileLiteActive()) {
      // 浮层开启/关闭零延迟同步挂接外部折射背板，彻底消除弹窗先透明再出折射的滞后
      if (prevOverlay !== nextOverlay) syncSurfaceEffects();
      else scheduleSync();
    }
  });
  rootObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-urppp-skin', 'class'] });

  window.addEventListener('resize', function () {
    if (isSkinActive() && !isMobileLiteActive()) {
      backdropNodes.forEach(function (node, hostEl) { syncBackdropGeometry(hostEl, node); });
      scheduleSync(120);
    }
  }, { passive: true });

  function enable() { state.on = true; applyRootVars(); syncControls(); persistSoon(); scheduleSync(); }
  function disable() { state.on = false; applyRootVars(); syncControls(); persistSoon(); scheduleSync(); }

  if (host) {
    try {
      host.register({
        id: ID,
        type: 'plugin',
        name: '液态玻璃光学引擎',
        description: '深度轻量重构版：桌面合成器原生折射与色散，移动端零 JS 扫描单通道硬件轻磨砂',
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
      GM_registerMenuCommand('URP++ 液态玻璃：开启光学折射', enable);
      GM_registerMenuCommand('URP++ 液态玻璃：关闭光学折射', disable);
    }
  } catch (_) {}

  window.__urpppLiquidGlass = {
    version: VERSION,
    refresh: function () { scheduleSync(); },
    enable: enable,
    disable: disable,
    state: function () {
      return Object.assign({}, state, {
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
      if (isMobileLiteActive()) {
        engineMode = state.on && !reducedTransparency() ? 'compositor-lite' : 'frost';
      } else {
        scheduleSync();
      }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
