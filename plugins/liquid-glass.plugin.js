/* =============================================================================
 * URP++ 插件：液态玻璃折射（liquid-glass-refract）
 *
 * 主题「liquid-glass」负责材质的静态层（底色/描边/模糊）；本插件补上它做不到
 * 的那一半——边缘折射。
 *
 * 原理（参考 shuding/liquid-glass）：
 *   1. 用 SDF 描述元素形状，算每个像素离边缘多深；
 *   2. 按深度把采样点朝中心收缩，收缩量编码成位移图（R=水平 G=垂直）；
 *   3. 位移图塞进 feImage，经 feDisplacementMap 挂到 backdrop-filter 上。
 *   与参考实现的差别：只作用于边缘一圈（bevel），并按元素尺寸反推系数、
 *   限制最大位移；边缘那圈用未模糊的原始采样参与位移，中间保持模糊以保证可读。
 *
 * 性能约束（改之前先读）：
 *   - 每个挂滤镜的元素每帧都要重采样，元素越大越贵。这里只挂卡片级元素，
 *     并且同屏封顶 10 个；顶栏、侧栏这类大面积 chrome 由主题用半透明底色处理。
 *   - 每次 refresh 都要读一次布局。所以 refresh 必须做「目标没变就退出」的
 *     签名比对，且被 MutationObserver 触发时节流（默认 700ms）。
 *
 * 限制：只有 Chromium 允许把 SVG 滤镜用于 backdrop-filter。Safari / Firefox
 * 不启用，主题的磨砂底照常工作。
 * ========================================================================== */
(function () {
  'use strict';

  var ID = 'liquid-glass-refract';
  var VERSION = "1.0.18";

  var lowEnd = (navigator.hardwareConcurrency || 8) <= 4;
  var RES = lowEnd ? 0.32 : 0.42;   // 位移图相对元素的分辨率
  var MAX_TARGETS = lowEnd ? 4 : 6;
  var MAX_AREA = 1200000;           // 单个元素最大面积（CSS px²）
  var BIG_AREA = 320000;            // 超过这个面积用更低的位移图分辨率
  var MIN_GAP = 700;                // 两次 refresh 的最小间隔

  var host = (typeof window.__urpppPlugin === 'object' && window.__urpppPlugin) || null;

  /* ---------------------------------------------------------------- 存储 */
  function store() {
    if (host && typeof host.pluginStorage === 'function') return host.pluginStorage(ID);
    return {
      get: function (k) { return typeof GM_getValue === 'function' ? GM_getValue('urppp_lg_' + k) : undefined; },
      set: function (k, v) { if (typeof GM_setValue === 'function') GM_setValue('urppp_lg_' + k, v); },
      remove: function (k) { if (typeof GM_deleteValue === 'function') GM_deleteValue('urppp_lg_' + k); }
    };
  }
  var kv = store();

  function num(key, fallback) {
    var v = Number(kv.get(key));
    return isFinite(v) && v >= 0 ? v : fallback;
  }
  function bool(key, fallback) {
    var v = kv.get(key);
    return typeof v === 'boolean' ? v : fallback;
  }

  var state = {
    on: bool('on', true),
    auto: bool('auto', true),
    strength: num('strength', 60),
    blur: num('blur', 4),        // 折射链里的模糊（只作用于挂了位移的元素）
    uiBlur: num('uiBlur', 10),   // 界面本身磨砂程度，写进 --lg-blur
    clear: bool('clear', false)
  };

  /* ---------------------------------------------------------- 能力检测 */
  var supported = (function () {
    try {
      if (!window.CSS || !CSS.supports) return false;
      return !!(CSS.supports('backdrop-filter', 'url(#probe)') || CSS.supports('-webkit-backdrop-filter', 'url(#probe)'));
    } catch (e) { return false; }
  })();

  function themeActive() {
    try {
      // 以皮肤 id 判定优先：主脚本刷新时会短暂重建主题样式表，
      // 那一刻 --lg-refract 读不到，若只靠变量判断会被误判成「主题没了」，
      // 于是整批滤镜被 clearAll 清掉，几百毫秒后才重新挂上——就是那次闪烁。
      if (document.documentElement.getAttribute('data-urppp-skin') === 'liquid-glass') return true;
      return getComputedStyle(document.documentElement).getPropertyValue('--lg-refract').trim() !== '';
    } catch (e) { return false; }
  }

  /* ---------------------------------------------------------- 形状与位移图 */
  function sdRoundRect(x, y, hw, hh, r) {
    var qx = Math.abs(x) - hw + r;
    var qy = Math.abs(y) - hh + r;
    return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
  }

  function buildMap(w, h, opts) {
    var res = opts.res || RES;
    var mw = Math.max(16, Math.round(w * res));
    var mh = Math.max(16, Math.round(h * res));
    var sx = w / mw;
    var cx = mw / 2, cy = mh / 2;
    var circle = !!opts.circle;
    var rm = circle ? Math.min(mw, mh) / 2 - 1 : Math.max(0, (opts.radius || 0) / sx);
    var bevel = Math.max(2.5, opts.bevel / sx);
    var halfMax = Math.max(mw, mh) / 2;
    var k = Math.min(opts.k, (opts.dmax / sx) / halfMax);

    var raw = new Float32Array(mw * mh * 2);
    var rim = new Uint8ClampedArray(mw * mh);
    var maxScale = 0;
    var py, px, i;

    for (py = 0; py < mh; py++) {
      for (px = 0; px < mw; px++) {
        var x = px + 0.5, y = py + 0.5;
        var xi = x - cx, yi = y - cy;
        var d = circle ? Math.hypot(xi, yi) - rm : sdRoundRect(xi, yi, cx, cy, rm);
        var t = d >= 0 ? 0 : Math.min(1, -d / bevel);
        var scaled = 1 - k * Math.cos(t * Math.PI / 2);
        var dx = xi * (scaled - 1);
        var dy = yi * (scaled - 1);
        i = (py * mw + px) * 2;
        raw[i] = dx; raw[i + 1] = dy;
        rim[py * mw + px] = 255 * Math.pow(1 - t, 1.4);
        if (Math.abs(dx) > maxScale) maxScale = Math.abs(dx);
        if (Math.abs(dy) > maxScale) maxScale = Math.abs(dy);
      }
    }
    if (maxScale < 0.0001) maxScale = 1;

    var mapCanvas = document.createElement('canvas');
    mapCanvas.width = mw; mapCanvas.height = mh;
    var mctx = mapCanvas.getContext('2d');
    var mimg = mctx.createImageData(mw, mh);
    for (i = 0; i < mw * mh * 2; i += 2) {
      var o = (i / 2) * 4;
      mimg.data[o] = (raw[i] / (2 * maxScale) + 0.5) * 255;
      mimg.data[o + 1] = (raw[i + 1] / (2 * maxScale) + 0.5) * 255;
      mimg.data[o + 2] = 128;
      mimg.data[o + 3] = 255;
    }
    mctx.putImageData(mimg, 0, 0);

    var rimCanvas = document.createElement('canvas');
    rimCanvas.width = mw; rimCanvas.height = mh;
    var rctx = rimCanvas.getContext('2d');
    var rimg = rctx.createImageData(mw, mh);
    for (i = 0; i < mw * mh; i++) {
      rimg.data[i * 4] = 255;
      rimg.data[i * 4 + 1] = 255;
      rimg.data[i * 4 + 2] = 255;
      rimg.data[i * 4 + 3] = rim[i];
    }
    rctx.putImageData(rimg, 0, 0);

    return { map: mapCanvas.toDataURL('image/png'), rim: rimCanvas.toDataURL('image/png'), scale: 2 * maxScale * sx };
  }

  /* -------------------------------------------------------------- 滤镜 */
  // 同一尺寸的位移图只算一次。主脚本重渲染卡片时节点是新的，
  // 但尺寸通常不变，缓存命中后挂滤镜就是纯 DOM 操作，不会再有可感知的空窗。
  var mapCache = new Map();
  var MAP_CACHE_MAX = 24;

  function cachedMap(w, h, opts) {
    var key = w + 'x' + h + '@' + (opts.radius || 0) + '#' + (opts.circle ? 'c' : 'r') + '#' + Math.round((opts.k || 0) * 100) + '#' + opts.bevel;
    var hit = mapCache.get(key);
    if (hit) return hit;
    var made = buildMap(w, h, opts);
    if (mapCache.size >= MAP_CACHE_MAX) mapCache.delete(mapCache.keys().next().value);
    mapCache.set(key, made);
    return made;
  }

  var NS = 'http://www.w3.org/2000/svg';
  var defs = null;
  var seq = 0;

  function ensureDefs() {
    if (defs && defs.isConnected) return defs;
    defs = document.createElementNS(NS, 'svg');
    defs.setAttribute('width', '0');
    defs.setAttribute('height', '0');
    defs.setAttribute('aria-hidden', 'true');
    defs.setAttribute('data-urppp-lg', 'defs');
    defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    (document.body || document.documentElement).appendChild(defs);
    return defs;
  }

  function removeFilter(id) {
    var node = document.getElementById(id);
    if (node && node.parentNode) node.parentNode.removeChild(node);
  }

  function installFilter(el, w, h, radius, res) {
    var circle = radius >= Math.min(w, h) / 2 - 2;
    var k = Math.min(0.62, (state.strength / 100) * 0.62);
    var map = cachedMap(w, h, {
      radius: radius,
      circle: circle,
      res: res,
      bevel: 26,
      k: k,
      dmax: (state.strength / 100) * 34
    });

    var id = 'urppp-lg' + (seq++);
    var f = document.createElementNS(NS, 'filter');
    f.setAttribute('id', id);
    f.setAttribute('filterUnits', 'userSpaceOnUse');
    f.setAttribute('color-interpolation-filters', 'sRGB');
    f.setAttribute('x', '0'); f.setAttribute('y', '0');
    f.setAttribute('width', String(w)); f.setAttribute('height', String(h));

    function image(href, result) {
      var n = document.createElementNS(NS, 'feImage');
      n.setAttribute('href', href);
      n.setAttribute('x', '0'); n.setAttribute('y', '0');
      n.setAttribute('width', String(w)); n.setAttribute('height', String(h));
      n.setAttribute('preserveAspectRatio', 'none');
      n.setAttribute('result', result);
      return n;
    }

    /*
     * 这里刻意不做 feGaussianBlur：大半径的高斯在 SVG 滤镜链里逐像素跑，
     * 一屏几张卡片就能把主线程拖住。模糊改由 CSS 链的 blur() 交给合成器，
     * 位移之后的轻微模糊在观感上没有差别，成本低一个量级。
     */
    var dm = document.createElementNS(NS, 'feDisplacementMap');
    dm.setAttribute('in', 'SourceGraphic');
    dm.setAttribute('in2', 'map');
    dm.setAttribute('scale', String(map.scale));
    dm.setAttribute('xChannelSelector', 'R');
    dm.setAttribute('yChannelSelector', 'G');

    f.appendChild(image(map.map, 'map'));
    f.appendChild(dm);
    ensureDefs().appendChild(f);
    return id;
  }

  /* -------------------------------------------------------------- 目标 */
  // 顺序即优先级：同屏达到上限时保前面的
  var GROUPS = [
    '#sidebar',
    '#urppp-clean-root .uc-modal.open',
    '.uc-modal.open',
    '#urppp-cal-modal.open .cal-dialog',
    '.cal-dialog',
    '#urppp-clean-root .uc-card',
    '#urppp-settings-panel.open',
    '#urppp-clean-root .uc-top',
    '#urppp-clean-root .uc-svc',
    '#urppp-clean-root .uc-tabbar',
    '.modal-content',
    '.widget-box',
    '.urppp-card',
    '.urppp-stat-card',
    '.urppp-db-card',
    '.urppp-db-panel',
    '.panel',
    '.profile-user-info',
    '.infobox'
  ];

  function measure(el) {
    var r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 40) return null;
    if (r.width * r.height > MAX_AREA) return null;
    // 刻意不做视口判断：滚出视口的卡片若被摘掉滤镜，下次 refresh 又要重装，
    // 点一次按钮就会看到「先糊回磨砂、再变回折射」的闪烁。
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return null;
    if (Number(cs.opacity) < 0.99) return null;
    return r;
  }

  function collect() {
    var out = [];
    var seen = new Set();
    // 清爽模式里卡片才是主角，侧边栏不参与，否则它占一个名额、卡片就少一张
    var cleanOpen = !!document.querySelector('#urppp-clean-root.open');
    for (var i = 0; i < GROUPS.length && out.length < MAX_TARGETS; i++) {
      if (cleanOpen && GROUPS[i] === '#sidebar') continue;
      var nodes = document.querySelectorAll(GROUPS[i]);
      for (var j = 0; j < nodes.length && out.length < MAX_TARGETS; j++) {
        var el = nodes[j];
        if (seen.has(el)) continue;
        seen.add(el);
        var r = measure(el);
        if (r) {
          var w = Math.round(r.width);
          var h = Math.round(r.height);
          out.push({ el: el, w: w, h: h, big: w * h > BIG_AREA });
        }
      }
    }
    // 面积大的优先：小格子挂了也看不出折射，却同样吃每帧成本
    out.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
    return out.slice(0, MAX_TARGETS);
  }

  var applied = new Map();   // el -> filterId
  var sizes = new WeakMap(); // el -> 'w x h'，尺寸没变就不重建
  var saved = new Map();     // el -> 原 inline backdrop-filter

  function apply(item) {
    var el = item.el;
    var radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    release(el);
    if (!saved.has(el)) {
      saved.set(el, {
        bf: el.style.getPropertyValue('backdrop-filter'),
        wbf: el.style.getPropertyValue('-webkit-backdrop-filter'),
        priority: el.style.getPropertyPriority('backdrop-filter')
      });
    }
    var id = installFilter(el, item.w, item.h, radius, item.big ? 0.28 : RES);
    // 弹窗的模糊压小一点，否则折射被糊掉
    var isModal = el.classList.contains('uc-modal') || el.classList.contains('cal-dialog');
    var blurPx = isModal ? Math.min(state.blur, 2) : state.blur;
    var chain = 'url(#' + id + ') blur(' + blurPx + 'px) saturate(1.3) brightness(1.02)';
    try {
      el.style.setProperty('-webkit-backdrop-filter', chain, 'important');
      el.style.setProperty('backdrop-filter', chain, 'important');
      el.setAttribute('data-urppp-lg', 'on');
    } catch (e) { /* ignore */ }
    applied.set(el, id);
  }

  function release(el) {
    var id = applied.get(el);
    if (id) { removeFilter(id); applied.delete(el); }
    sizes.delete(el);
    el.removeAttribute('data-urppp-lg');
    var prev = saved.get(el);
    if (prev) {
      try {
        if (prev.bf) el.style.setProperty('backdrop-filter', prev.bf, prev.priority || '');
        else el.style.removeProperty('backdrop-filter');
        if (prev.wbf) el.style.setProperty('-webkit-backdrop-filter', prev.wbf, '');
        else el.style.removeProperty('-webkit-backdrop-filter');
      } catch (e) { /* ignore */ }
      saved.delete(el);
    }
  }

  function clearAll() {
    Array.from(applied.keys()).forEach(release);
    applied.clear();
    saved.clear();
    if (defs && defs.parentNode) defs.parentNode.removeChild(defs);
    defs = null;
    document.documentElement.classList.remove('urppp-lg-on');
  }

  /* --------------------------------------------------------- 调度与观察 */
  var lastRun = 0;
  var timer = 0;
  var lastSig = '';

  function shouldRun() {
    return supported && state.on && (!state.auto || themeActive());
  }

  // 设置项只在液态玻璃主题下出现；换到别的主题就收起来，
  // 否则用户装了插件却在任何主题里都能看到这组开关。
  function syncSectionVisibility() {
    var show = themeActive() || !state.auto;
    var sec = document.getElementById(SEC_ID);
    if (!show) { if (sec) sec.remove(); return; }
    if (!sec) ensureSection(); else sync();
  }

  function refresh(force) {
    lastRun = Date.now();
    if (!shouldRun()) {
      if (applied.size || (defs && defs.isConnected)) clearAll();
      lastSig = '';
      syncSectionVisibility();
      return;
    }
    document.documentElement.classList.add('urppp-lg-on');

    var targets = collect();
    var sig = targets.map(function (t) { return t.el.__lgKey + ':' + t.w + 'x' + t.h; }).join('|');
    if (!force && sig === lastSig) return;
    lastSig = sig;

    var keep = new Set(targets.map(function (t) { return t.el; }));
    Array.from(applied.keys()).forEach(function (el) {
      if (!keep.has(el)) release(el);
    });
    targets.forEach(function (t) {
      if (!t.el.__lgKey) t.el.__lgKey = 'g' + (seq++);
      var stamp = t.w + 'x' + t.h;
      if (!applied.has(t.el) || sizes.get(t.el) !== stamp) {
        sizes.set(t.el, stamp);
        apply(t);
      }
      if (ro) ro.observe(t.el);
    });
    syncSectionVisibility();
  }

  function schedule(delay, force) {
    clearTimeout(timer);
    var wait = Math.max(delay || 0, lastRun + MIN_GAP - Date.now(), 0);
    timer = setTimeout(function () { refresh(force); }, wait);
  }

  var ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(function (entries) {
      var changed = entries.some(function (e) { return applied.has(e.target); });
      if (changed) schedule(180, true);
    });
  }

  var SELECTOR = GROUPS.join(',');

  // 清掉已经脱离文档的登记项。重渲染后旧节点还在 map 里占着名额，
  // 新节点就会因为「已满」挂不上，直到 600ms 后那轮 refresh 才回收。
  function prune() {
    applied.forEach(function (id, el) {
      if (!el.isConnected) release(el);
    });
  }

  function matchesAny(el) {
    try { return !!(el.matches && el.matches(SELECTOR)); } catch (e) { return false; }
  }

  // 新增节点立刻补上滤镜，不等节流；名额满了就交给下一轮 refresh 统一排序
  function adopt(node) {
    if (!shouldRun()) return;
    prune();
    if (applied.size >= MAX_TARGETS) return;
    var candidates = [];
    if (matchesAny(node)) candidates.push(node);
    if (node.querySelectorAll) {
      var inner = node.querySelectorAll(SELECTOR);
      for (var i = 0; i < inner.length; i++) candidates.push(inner[i]);
    }
    candidates.forEach(function (el) {
      if (applied.has(el) || !el.isConnected) return;
      if (applied.size >= MAX_TARGETS) return;
      var r = measure(el);
      if (!r) return;
      var item = { el: el, w: Math.round(r.width), h: Math.round(r.height), big: r.width * r.height > BIG_AREA };
      el.__lgKey = el.__lgKey || ('g' + (seq++));
      sizes.set(el, item.w + 'x' + item.h);
      apply(item);
      if (ro) ro.observe(el);
    });
  }

  // 重建可能分几帧完成，单靠一次 adopt 会漏掉后插入的节点；
  // 下一帧再扫一遍，把还没挂上的补上（只在有缺口时才跑）。
  var sweepTries = 0;
  function sweep() {
    if (!shouldRun()) { sweepTries = 0; return; }
    prune();
    var nodes = document.querySelectorAll(SELECTOR);
    for (var i = 0; i < nodes.length && applied.size < MAX_TARGETS; i++) {
      var el = nodes[i];
      if (applied.has(el) || !el.isConnected) continue;
      var r = measure(el);
      if (!r) continue;
      el.__lgKey = el.__lgKey || ('g' + (seq++));
      sizes.set(el, Math.round(r.width) + 'x' + Math.round(r.height));
      apply({ el: el, w: Math.round(r.width), h: Math.round(r.height), big: r.width * r.height > BIG_AREA });
      if (ro) ro.observe(el);
    }
    // 还有没挂上的（多半是刚插入、布局未完成），再等两帧重试，最多 10 次
    var still = 0;
    nodes = document.querySelectorAll(SELECTOR);
    for (var j = 0; j < nodes.length; j++) {
      if (!nodes[j].hasAttribute('data-urppp-lg')) still += 1;
    }
    if (still > 0 && sweepTries < 10) {
      sweepTries += 1;
      requestAnimationFrame(sweep);
    } else {
      sweepTries = 0;
    }
  }

  var mo = null;
  function startObserve() {
    if (mo || typeof MutationObserver !== 'function') return;
    mo = new MutationObserver(function (records) {
      // 只关心「有没有新元素进来」和「主题/暗色类名变化」，其余一律忽略，
      // 否则站点每切一次 class 都会触发一次全量收集。
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === 'childList') {
          var touched = false;
          // 先把被移除的卡片占用的名额还回来：重渲染时新旧卡片会短暂共存，
          // 名额被旧节点占满，新卡片就挂不上，用户看到的就是「先糊一下」。
          if (r.removedNodes && r.removedNodes.length) {
            for (var q = 0; q < r.removedNodes.length; q++) {
              var gone = r.removedNodes[q];
              if (gone.nodeType !== 1) continue;
              // 只是移动位置（remove+insert 同一批）的节点仍然连接着，
              // 这时摘掉滤镜会白闪一次，放过它。
              if (gone.isConnected) continue;
              if (applied.has(gone)) { release(gone); }
              if (gone.querySelectorAll) {
                gone.querySelectorAll('[data-urppp-lg="on"]').forEach(function (el) {
                  if (applied.has(el)) release(el);
                });
              }
              touched = true;
            }
          }
          if (r.addedNodes && r.addedNodes.length) {
            for (var k = 0; k < r.addedNodes.length; k++) {
              if (r.addedNodes[k].nodeType === 1) adopt(r.addedNodes[k]);
            }
            touched = true;
          }
          if (touched) {
            requestAnimationFrame(sweep);
            schedule(600);
          }
          return;
        }
        if (r.type === 'attributes' && (r.target === document.documentElement || r.target === document.body)) {
          schedule(500);
          return;
        }
      }
    });
    mo.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'data-urppp-skin']
    });
  }

  // 弹窗/抽屉这类是靠点击后加 class 打开的，不产生会被观察到的节点变更。
  // 点击后补一次扫描，让打开的面板也能拿到折射。
  document.addEventListener('click', function () {
    sweep();
    requestAnimationFrame(sweep);
    setTimeout(sweep, 120);
    setTimeout(sweep, 500);
  }, true);

  window.addEventListener('resize', function () { schedule(320, true); }, { passive: true });
  window.addEventListener('pageshow', function () { schedule(400); });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) schedule(600);
  });

  /* ------------------------------------------------------------ 设置界面 */
  var SEC_ID = 'urppp-lg-sec';
  var ROWS = [
    { key: 'on', type: 'toggle', label: '边缘折射' },
    { key: 'clear', type: 'toggle', label: '透明（不染色）' },
    { key: 'auto', type: 'toggle', label: '仅在本主题下生效' },
    { key: 'strength', type: 'range', label: '强度', min: 0, max: 100, step: 1 },
    { key: 'blur', type: 'range', label: '折射模糊', min: 0, max: 12, step: 1 },
    { key: 'uiBlur', type: 'range', label: '界面模糊', min: 0, max: 24, step: 1 }
  ];

  /* 分区样式自己带，不依赖主题：换到别的主题、或主题没写这段 CSS 时，
     布局也不会散（按钮压字、滑块重叠）。 */
  var SEC_CSS = [
    '#urppp-lg-sec{display:grid;gap:2px}',
    '#urppp-lg-sec .urppp-lg-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;font-size:12.5px;color:var(--text-secondary,#555)}',
    '#urppp-lg-sec .urppp-lg-row>span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '#urppp-lg-sec .urppp-lg-toggle{flex:0 0 auto;min-width:62px;height:26px;padding:0 10px;border-radius:8px;',
    'border:1px solid var(--border,#ddd);background:var(--input-bg,rgba(128,128,128,.12));color:var(--text,#111);',
    'font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .16s ease,color .16s ease,border-color .16s ease}',
    '#urppp-lg-sec .urppp-lg-toggle:hover{border-color:var(--primary,#2b231e)}',
    '#urppp-lg-sec .urppp-lg-toggle.ac{background:var(--primary,#2b231e);border-color:transparent;color:#fff}',
    '#urppp-lg-sec .urppp-lg-slider{display:grid;grid-template-columns:46px 1fr;align-items:center;gap:10px;padding:6px 0;font-size:12.5px;color:var(--text-secondary,#555)}',
    '#urppp-lg-sec .urppp-lg-slider input[type=range]{width:100%;height:16px;accent-color:var(--primary,#2b231e)}',
    '#urppp-lg-sec .urppp-lg-tip{margin:8px 0 0;font-size:11.5px;line-height:1.5;color:var(--text-muted,#888)}'
  ].join('\n');

  function injectStyle() {
    if (document.getElementById('urppp-lg-style')) return;
    var st = document.createElement('style');
    st.id = 'urppp-lg-style';
    st.textContent = SEC_CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  function ensureSection() {
    var panel = document.getElementById('urppp-settings-panel');
    if (!panel) return null;
    injectStyle();
    if (panel.querySelector('#' + SEC_ID)) return panel.querySelector('#' + SEC_ID);

    var host0 = panel.querySelector('.urppp-set-pane[data-pane="theme"]') || panel.querySelector('.urppp-set-body') || panel;
    var sec = document.createElement('section');
    sec.className = 'urppp-set-sec';
    sec.id = SEC_ID;
    sec.innerHTML = ROWS.map(function (row) {
      if (row.type === 'toggle') {
        return '<div class="urppp-lg-row"><span>' + row.label + '</span>' +
          '<button type="button" class="urppp-lg-toggle" data-lg-k="' + row.key + '"></button></div>';
      }
      return '<label class="urppp-lg-slider">' + row.label +
        '<input type="range" min="' + row.min + '" max="' + row.max + '" step="' + row.step +
        '" data-lg-k="' + row.key + '"></label>';
    }).join('') + '<p class="urppp-set-tip urppp-lg-tip"></p>';
    host0.appendChild(sec);
    sync();
    return sec;
  }

  function applyUiBlur() {
    try {
      var root = document.documentElement;
      root.style.setProperty('--lg-blur', state.uiBlur + 'px');
      root.style.setProperty('--lg-blur-modal', Math.min(state.uiBlur, 4) + 'px');
    } catch (e) { /* ignore */ }
  }

  function applyClear() {
    try { document.documentElement.classList.toggle('urppp-lg-clear', !!state.clear); } catch (e) { /* ignore */ }
  }

  function sync() {
    var sec = document.getElementById(SEC_ID);
    if (!sec) return;
    sec.querySelectorAll('.urppp-lg-toggle').forEach(function (btn) {
      var key = btn.getAttribute('data-lg-k');
      btn.textContent = state[key] ? '已开启' : '已关闭';
      btn.classList.toggle('ac', !!state[key]);
    });
    sec.querySelectorAll('input[type=range]').forEach(function (input) {
      input.value = state[input.getAttribute('data-lg-k')];
    });
    var tip = sec.querySelector('.urppp-lg-tip');
    if (tip) {
      if (!supported) tip.textContent = '当前浏览器不支持把 SVG 滤镜用于 backdrop-filter（仅 Chromium 支持），折射不生效，玻璃保持磨砂。';
      else if (!state.auto && !themeActive()) tip.textContent = '已强制开启：当前主题没有声明液态玻璃材质，效果可能不协调。';
      else tip.textContent = 'v' + VERSION + ' · 边缘折射由脚本生成位移图实现，同屏最多处理 ' + MAX_TARGETS + ' 个元素。';
    }
  }

  // 事件委托：面板内容被主插件重渲染时，监听不会丢
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest && ev.target.closest('#' + SEC_ID + ' .urppp-lg-toggle');
    if (!btn) return;
    var key = btn.getAttribute('data-lg-k');
    state[key] = !state[key];
    kv.set(key, state[key]);
    if (key === 'clear') applyClear();
    if (key === 'uiBlur') applyUiBlur();
    sync();
    schedule(0, true);
  }, true);

  document.addEventListener('input', function (ev) {
    var input = ev.target;
    if (!input || !input.matches || !input.matches('#' + SEC_ID + ' input[type=range]')) return;
    var key = input.getAttribute('data-lg-k');
    state[key] = Number(input.value);
    kv.set(key, state[key]);
    if (key === 'uiBlur') { applyUiBlur(); sync(); return; }
    sync();
    schedule(220, true);
  }, true);

  /* ---------------------------------------------------------------- 注册 */
  function enable() { state.on = true; kv.set('on', true); sync(); schedule(0, true); }
  function disable() { state.on = false; kv.set('on', false); sync(); schedule(0, true); }

  if (host) {
    try {
      host.register({
        id: ID,
        type: 'plugin',
        name: '液态玻璃折射',
        description: '为液态玻璃主题提供边缘折射',
        author: 'Chao_Lan',
        version: VERSION,
        subpanels: {
          glass: {
            label: '液态玻璃',
            open: function () {
              var sec = ensureSection();
              if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'center' });
              sync();
            }
          }
        }
      });
    } catch (e) { /* ignore */ }
  }

  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('URP++ 液态玻璃：开启边缘折射', enable);
      GM_registerMenuCommand('URP++ 液态玻璃：关闭边缘折射', disable);
    }
  } catch (e) { /* ignore */ }

  window.__urpppLiquidGlass = {
    version: VERSION,
    refresh: function () { schedule(0, true); },
    enable: enable,
    disable: disable,
    state: function () {
      return Object.assign({}, state, { supported: supported, applied: applied.size, res: RES, max: MAX_TARGETS });
    }
  };

  /* ------------------------------------------------------------ 启动 */
  function boot() {
    applyClear();
    applyUiBlur();
    startObserve();
    schedule(120);
    // 设置面板是懒创建的：出现后再补分区，并用观察器兜住重渲染
    var secTimer = setInterval(function () {
      if (!(themeActive() || !state.auto)) return;
      if (ensureSection()) clearInterval(secTimer);
    }, 600);
    setTimeout(function () { clearInterval(secTimer); }, 30000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
