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
 *   限制最大位移，避免宽卡片整块被放大；边缘那圈用未模糊的原始采样参与
 *   位移，中间保持模糊以保证文字可读。
 *
 * 限制：只有 Chromium 允许把 SVG 滤镜用于 backdrop-filter。Safari / Firefox
 * 直接不启用，主题的磨砂底照常工作。
 * ========================================================================== */
(function () {
  'use strict';

  var ID = 'liquid-glass-refract';
  var VERSION = '1.0.0';
  var RES = 0.5;            // 位移图相对元素的分辨率
  var MAX_TARGETS = 12;     // 同屏最多处理多少个元素
  var MAX_AREA = 900000;    // 单个元素最大面积（CSS px²），超过不处理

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
    return isFinite(v) && v > 0 ? v : fallback;
  }
  function bool(key, fallback) {
    var v = kv.get(key);
    return typeof v === 'boolean' ? v : fallback;
  }

  var state = {
    on: bool('on', true),
    auto: bool('auto', true),
    strength: num('strength', 68),
    blur: num('blur', 14),
    lowEnd: bool('lowEnd', false)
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
      var v = getComputedStyle(document.documentElement).getPropertyValue('--lg-refract').trim();
      return v !== '';
    } catch (e) { return false; }
  }

  /* ---------------------------------------------------------- 形状与位移图 */
  function sdRoundRect(x, y, hw, hh, r) {
    var qx = Math.abs(x) - hw + r;
    var qy = Math.abs(y) - hh + r;
    return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
  }

  function buildMap(w, h, opts) {
    var mw = Math.max(16, Math.round(w * RES));
    var mh = Math.max(16, Math.round(h * RES));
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

  function installFilter(el, w, h, radius) {
    var circle = radius >= Math.min(w, h) / 2 - 2;
    var k = Math.min(0.62, (state.strength / 100) * 0.62);
    var map = buildMap(w, h, {
      radius: radius,
      circle: circle,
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

    var blur = document.createElementNS(NS, 'feGaussianBlur');
    blur.setAttribute('in', 'SourceGraphic');
    blur.setAttribute('stdDeviation', String(state.blur));
    blur.setAttribute('result', 'src');

    var sharp = document.createElementNS(NS, 'feComposite');
    sharp.setAttribute('in', 'SourceGraphic');
    sharp.setAttribute('in2', 'rim');
    sharp.setAttribute('operator', 'in');
    sharp.setAttribute('result', 'sharpRim');

    var merge = document.createElementNS(NS, 'feComposite');
    merge.setAttribute('in', 'sharpRim');
    merge.setAttribute('in2', 'src');
    merge.setAttribute('operator', 'over');
    merge.setAttribute('result', 'glass');

    var dm = document.createElementNS(NS, 'feDisplacementMap');
    dm.setAttribute('in', 'glass');
    dm.setAttribute('in2', 'map');
    dm.setAttribute('scale', String(map.scale));
    dm.setAttribute('xChannelSelector', 'R');
    dm.setAttribute('yChannelSelector', 'G');

    f.appendChild(image(map.map, 'map'));
    f.appendChild(image(map.rim, 'rim'));
    f.appendChild(blur);
    f.appendChild(sharp);
    f.appendChild(merge);
    f.appendChild(dm);
    ensureDefs().appendChild(f);
    return id;
  }

  /* -------------------------------------------------------------- 目标 */
  var MAIN_TARGETS = ['#navbar', '.urppp-card', '.urppp-stat-card', '.widget-box', '.panel'];
  var CLEAN_TARGETS = ['#urppp-clean-root .uc-top', '#urppp-clean-root .uc-card', '#urppp-clean-root .uc-modal', '#urppp-settings-panel'];

  function visible(el) {
    if (!el || !el.isConnected) return null;
    var r = el.getBoundingClientRect();
    if (r.width < 80 || r.height < 40) return null;
    if (r.width * r.height > MAX_AREA) return null;
    if (r.bottom < -80 || r.top > innerHeight + 80) return null;
    var cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.99) return null;
    return r;
  }

  function collect() {
    var list = [];
    var seen = new Set();
    var groups = CLEAN_TARGETS.concat(MAIN_TARGETS);
    for (var i = 0; i < groups.length && list.length < MAX_TARGETS; i++) {
      var nodes = document.querySelectorAll(groups[i]);
      for (var j = 0; j < nodes.length && list.length < MAX_TARGETS; j++) {
        var el = nodes[j];
        if (seen.has(el)) continue;
        seen.add(el);
        if (visible(el)) list.push(el);
      }
    }
    return list;
  }

  var applied = new Map();   // el -> filterId
  var saved = new Map();     // el -> 原 inline backdrop-filter

  function apply(el) {
    var rect = visible(el);
    if (!rect) { release(el); return; }
    var radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
    release(el);
    if (!saved.has(el)) {
      saved.set(el, {
        bf: el.style.getPropertyValue('backdrop-filter'),
        wbf: el.style.getPropertyValue('-webkit-backdrop-filter'),
        priority: el.style.getPropertyPriority('backdrop-filter')
      });
    }
    var id = installFilter(el, Math.round(rect.width), Math.round(rect.height), radius);
    var chain = 'url(#' + id + ') blur(' + state.blur + 'px) saturate(1.35) brightness(1.02)';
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
  var timer = 0;
  var resizeTimers = new WeakMap();

  function shouldRun() {
    if (!supported) return false;
    if (!state.on) return false;
    if (state.auto && !themeActive()) return false;
    return true;
  }

  function refresh() {
    if (!shouldRun()) {
      if (applied.size || (defs && defs.isConnected)) clearAll();
      return;
    }
    document.documentElement.classList.add('urppp-lg-on');
    var targets = collect();
    // 先放掉已经不可见或超额的
    Array.from(applied.keys()).forEach(function (el) {
      if (targets.indexOf(el) < 0) release(el);
    });
    targets.forEach(function (el) {
      var old = applied.get(el);
      if (old) return;
      apply(el);
      observeSize(el);
    });
  }

  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(refresh, delay || 160);
  }

  var ro = null;
  function observeSize(el) {
    if (!ro || el.__urpppLgObserved) return;
    el.__urpppLgObserved = true;
    ro.observe(el);
  }

  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(function (entries) {
      entries.forEach(function (entry) {
        var el = entry.target;
        if (!applied.has(el)) return;
        clearTimeout(resizeTimers.get(el));
        resizeTimers.set(el, setTimeout(function () { apply(el); }, 140));
      });
    });
  }

  var mo = null;
  function startObserve() {
    if (mo || typeof MutationObserver !== 'function') return;
    mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === 'attributes' && r.attributeName === 'class') { schedule(220); return; }
        if (r.addedNodes && r.addedNodes.length) { schedule(260); return; }
      }
    });
    mo.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class']
    });
  }

  window.addEventListener('resize', function () { schedule(240); }, { passive: true });
  window.addEventListener('pageshow', function () { schedule(300); });

  /* ------------------------------------------------------------ 设置界面 */
  var SECTION_ID = 'urppp-lg-sec';

  function ensureSection() {
    var panel = document.getElementById('urppp-settings-panel');
    if (!panel) return null;
    var existed = panel.querySelector('#' + SECTION_ID);
    if (existed) return existed;

    var body = panel.querySelector('.urppp-set-body') || panel;
    var sec = document.createElement('section');
    sec.className = 'urppp-set-sec';
    sec.id = SECTION_ID;
    sec.innerHTML = [
      '<h3>液态玻璃</h3>',
      '<div class="urppp-lg-row"><span>边缘折射</span><button type="button" class="urppp-set-btn ghost urppp-lg-toggle" data-k="on"></button></div>',
      '<div class="urppp-lg-row"><span>仅在液态玻璃主题下生效</span><button type="button" class="urppp-set-btn ghost urppp-lg-toggle" data-k="auto"></button></div>',
      '<label class="urppp-lg-slider">强度<input type="range" min="0" max="100" step="1" data-k="strength"></label>',
      '<label class="urppp-lg-slider">模糊<input type="range" min="0" max="24" step="1" data-k="blur"></label>',
      '<p class="urppp-set-tip urppp-lg-tip"></p>'
    ].join('');
    body.appendChild(sec);

    sec.querySelectorAll('.urppp-lg-toggle').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var key = btn.getAttribute('data-k');
        state[key] = !state[key];
        kv.set(key, state[key]);
        sync();
        refresh();
      });
    });
    sec.querySelectorAll('input[type=range]').forEach(function (input) {
      input.addEventListener('input', function () {
        var key = input.getAttribute('data-k');
        state[key] = Number(input.value);
        kv.set(key, state[key]);
        sync();
        schedule(120);
      });
    });
    return sec;
  }

  function sync() {
    var sec = document.getElementById(SECTION_ID);
    if (!sec) return;
    sec.querySelectorAll('.urppp-lg-toggle').forEach(function (btn) {
      var key = btn.getAttribute('data-k');
      btn.textContent = state[key] ? '已开启' : '已关闭';
      btn.classList.toggle('ac', !!state[key]);
    });
    sec.querySelectorAll('input[type=range]').forEach(function (input) {
      input.value = state[input.getAttribute('data-k')];
    });
    var tip = sec.querySelector('.urppp-lg-tip');
    if (tip) {
      if (!supported) tip.textContent = '当前浏览器不支持把 SVG 滤镜用于 backdrop-filter（仅 Chromium 支持），折射不生效，玻璃保持磨砂。';
      else if (!state.auto && !themeActive()) tip.textContent = '已强制开启：当前主题没有声明液态玻璃材质，效果可能不协调。';
      else tip.textContent = '边缘折射由脚本生成位移图实现，随窗口尺寸自动重算。';
    }
  }

  /* ---------------------------------------------------------------- 注册 */
  function enable() { state.on = true; kv.set('on', true); sync(); refresh(); }
  function disable() { state.on = false; kv.set('on', false); sync(); refresh(); }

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
    refresh: refresh,
    enable: enable,
    disable: disable,
    state: function () { return Object.assign({}, state, { supported: supported, applied: applied.size }); }
  };

  /* ------------------------------------------------------------ 启动 */
  function boot() {
    startObserve();
    schedule(80);
    // 设置面板是懒创建的，出现后再补上分区
    var tries = 0;
    var tick = function () {
      tries += 1;
      if (ensureSection()) { sync(); return; }
      if (tries < 40) setTimeout(tick, 500);
    };
    setTimeout(tick, 800);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
