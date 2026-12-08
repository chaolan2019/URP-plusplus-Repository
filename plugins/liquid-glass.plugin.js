/* =============================================================================
 * URP++ 插件：液态玻璃光学引擎（liquid-glass-refract） v2.0.18
 *
 * 架构（基于 Glisse 0kzh/glisse 分层光学渲染管线）：
 *  1. Chromium 主引擎（GPU 合成器原生 backdrop-filter + 像素对齐 SVG 折射/色散 + 双源高光）：
 *     所有卡片、弹窗、设置界面与侧边抽屉均在浏览器 GPU 合成器线程上与滚动同帧完成
 *     Apple 斜面曲率折射、色散与磨砂，滚动期间 0ms JS 重绘、0 帧相位割裂，且完整
 *     保留 Edge / 系统原生边界弹性拉长与弹窗实景透出底层卡片。
 *  2. 非 Chromium 回退引擎（Safari / Firefox）：
 *     浮层保留原生 backdrop-filter 实景透出底层卡片与双源高光；底层卡片在开启
 *     自定义背景时由共享 WebGL2 单通道着色器接管。
 *  3. 严格主题隔离：
 *     仅在 data-urppp-skin="liquid-glass" 时运行并展示设置分区；切回其他主题
 *     时立即清理画布、滤镜、高光层、内联变量与设置项，零残留。
 * ========================================================================== */
(function () {
  'use strict';

  var ID = 'liquid-glass-refract';
  var VERSION = '2.0.18';
  var SEC_ID = 'urppp-lg-sec';
  var STYLE_ID = 'urppp-lg-plugin-style';
  var SVG_ID = 'urppp-lg-svg-defs';

  var host = (typeof window.__urpppPlugin === 'object' && window.__urpppPlugin) || null;
  var lowEnd = (navigator.hardwareConcurrency || 8) <= 4;

  function isMobileDevice() {
    try {
      if (document.documentElement && document.documentElement.classList.contains('urppp-mobile')) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) <= 900) return true;
      return /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent || '');
    } catch (e) { return false; }
  }

  /* ------------------------------------------------------------------ 存储 */
  var kv = (function () {
    if (host && typeof host.pluginStorage === 'function') return host.pluginStorage(ID);
    return {
      get: function (k) { return typeof GM_getValue === 'function' ? GM_getValue('urppp_lg2_' + k) : undefined; },
      set: function (k, v) { if (typeof GM_setValue === 'function') GM_setValue('urppp_lg2_' + k, v); },
      remove: function (k) { if (typeof GM_deleteValue === 'function') GM_deleteValue('urppp_lg2_' + k); }
    };
  })();

  function readNum(k, def, min, max) {
    var v = Number(kv.get(k));
    if (!isFinite(v)) return def;
    return Math.min(max, Math.max(min, v));
  }
  function readBool(k, def) {
    var v = kv.get(k);
    return typeof v === 'boolean' ? v : def;
  }

  var PRESETS = {
    apple:  { label: 'Apple 标准', clear: false, bend: 1.85, dispersion: 0.72, uiBlur: 10, modalBlur: 2.0, rim: 0.44 },
    clear:  { label: '晶透强折射', clear: true,  bend: 2.35, dispersion: 1.10, uiBlur: 4,  modalBlur: 1.0, rim: 0.62 },
    soft:   { label: '柔雾护眼',   clear: false, bend: 1.35, dispersion: 0.40, uiBlur: 18, modalBlur: 6.0, rim: 0.34 },
    prism:  { label: '强色散',     clear: false, bend: 2.50, dispersion: 1.80, uiBlur: 6,  modalBlur: 1.5, rim: 0.56 }
  };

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

  function isMobileLiteActive() {
    return isMobileDevice() && !!state.mobileLite;
  }

  var saveTimer = 0;
  function persistSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      Object.keys(state).forEach(function (k) { kv.set(k, state[k]); });
    }, 180);
  }

  /* -------------------------------------------------------------- 工具函数 */
  function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

  function isSkinActive() {
    return document.documentElement.getAttribute('data-urppp-skin') === 'liquid-glass';
  }
  function isDarkMode() {
    return document.documentElement.classList.contains('urppp-theme-dark');
  }
  function hasCustomBg() {
    return document.documentElement.classList.contains('urppp-custom-bg');
  }
  function reducedTransparency() {
    try { return matchMedia('(prefers-reduced-transparency: reduce)').matches; } catch (e) { return false; }
  }
  function supportsBackdropSvg() {
    try {
      return /Chrom(?:e|ium)\//.test(navigator.userAgent) &&
        !!(window.CSS && CSS.supports && (CSS.supports('backdrop-filter', 'url(#a)') || CSS.supports('-webkit-backdrop-filter', 'url(#a)')));
    } catch (e) { return false; }
  }

  /* 颜色解析器（使用 1x1 canvas，支持 color-mix / oklch / rgba 等所有现代 CSS 颜色） */
  var colorCache = new Map();
  var swatchCtx = null;
  function parseColor(str) {
    var key = String(str || '').trim();
    if (!key || key === 'transparent') return [0, 0, 0, 0];
    if (colorCache.has(key)) return colorCache.get(key);
    if (!swatchCtx) {
      var c = document.createElement('canvas');
      c.width = 1; c.height = 1;
      swatchCtx = c.getContext('2d', { willReadFrequently: true });
    }
    if (!swatchCtx) return [0, 0, 0, 0];
    swatchCtx.clearRect(0, 0, 1, 1);
    swatchCtx.fillStyle = 'rgba(0,0,0,0)';
    swatchCtx.fillStyle = key;
    swatchCtx.fillRect(0, 0, 1, 1);
    var d = swatchCtx.getImageData(0, 0, 1, 1).data;
    var out = [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255];
    if (colorCache.size > 128) colorCache.clear();
    colorCache.set(key, out);
    return out;
  }

  /* 提取 --urppp-bg-image 中的 URL */
  function extractBgUrl() {
    var raw = getComputedStyle(document.documentElement).getPropertyValue('--urppp-bg-image').trim();
    if (!raw || raw === 'none') return '';
    var m = raw.match(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/i);
    if (!m) return '';
    return (m[1] || m[2] || m[3] || '').replace(/\\(["'\\])/g, '$1');
  }

  /* 解析 --urppp-bg-mask 与暗色压暗，合成为单个 Porter-Duff source-over rgba */
  function readBgMaskAndBlur() {
    var cs = getComputedStyle(document.documentElement);
    var maskRaw = cs.getPropertyValue('--urppp-bg-mask').trim();
    var blurRaw = parseFloat(cs.getPropertyValue('--urppp-bg-blur')) || 0;
    var r = 0, g = 0, b = 0, a = 0;
    var m = maskRaw.match(/rgba?\([^)]+\)/i);
    if (m) {
      var c = parseColor(m[0]);
      r = c[0]; g = c[1]; b = c[2]; a = c[3];
    }
    // URP++ 暗色模式压暗叠加一层 rgba(0,0,0,0.42) 在 mask 之上
    if (document.documentElement.classList.contains('urppp-bg-dark-boost') && isDarkMode()) {
      var da = 0.42;
      var outA = da + a * (1 - da);
      if (outA > 1e-4) {
        r = (0 * da + r * a * (1 - da)) / outA;
        g = (0 * da + g * a * (1 - da)) / outA;
        b = (0 * da + b * a * (1 - da)) / outA;
      }
      a = outA;
    }
    return { mask: [r, g, b, a], blur: Math.max(0, blurRaw) };
  }

  /* -------------------------------------------------- Glisse WebGL2 着色器 */
  var VS_SRC =
    '#version 300 es\n' +
    'out vec2 st;\n' +
    'void main(){\n' +
    '  vec2 c=vec2(gl_VertexID==1?3.0:-1.0,gl_VertexID==2?3.0:-1.0);\n' +
    '  st=vec2(c.x+1.0,1.0-c.y)*0.5;\n' +
    '  gl_Position=vec4(c,0.0,1.0);\n' +
    '}';

  var FS_SRC =
    '#version 300 es\n' +
    'precision highp float;\n' +
    'uniform sampler2D u_under;\n' +
    'uniform vec2 u_size;\n' +
    'uniform float u_radius;\n' +
    'uniform float u_turn;\n' +
    'uniform float u_depth;\n' +
    'uniform float u_bend;\n' +
    'uniform float u_split;\n' +
    'uniform float u_soft;\n' +
    'uniform float u_finest;\n' +
    'uniform vec2 u_origin;\n' +
    'uniform vec2 u_span;\n' +
    'uniform float u_sat;\n' +
    'uniform float u_gain;\n' +
    'uniform vec4 u_bgMask;\n' +
    'uniform vec4 u_tint;\n' +
    'uniform vec4 u_edgeColor;\n' +
    'uniform float u_rimShine;\n' +
    'uniform float u_dpr;\n' +
    'in vec2 st;\n' +
    'out vec4 fragColor;\n' +
    'float sdRoundRect(vec2 p,vec2 b,float r){\n' +
    '  vec2 q=abs(p)-b+r;\n' +
    '  return length(max(q,0.0))+min(max(q.x,q.y),0.0)-r;\n' +
    '}\n' +
    'vec3 sampleFast(vec2 pt,float lvl){\n' +
    '  vec2 uv=clamp((u_origin+pt)/u_span,vec2(0.001),vec2(0.999));\n' +
    '  return textureLod(u_under,uv,lvl).rgb;\n' +
    '}\n' +
    'vec3 sampleBlur(vec2 pt,float lvl){\n' +
    '  vec2 uv=clamp((u_origin+pt)/u_span,vec2(0.001),vec2(0.999));\n' +
    '  if(lvl<0.5) return textureLod(u_under,uv,lvl).rgb;\n' +
    '  float finer=max(lvl-0.75,0.0);\n' +
    '  vec2 d=exp2(finer)/vec2(textureSize(u_under,0));\n' +
    '  vec3 s=textureLod(u_under,uv,finer).rgb*0.40;\n' +
    '  s+=(textureLod(u_under,clamp(uv+d,0.001,0.999),finer).rgb+\n' +
    '      textureLod(u_under,clamp(uv-d,0.001,0.999),finer).rgb+\n' +
    '      textureLod(u_under,clamp(uv+vec2(d.x,-d.y),0.001,0.999),finer).rgb+\n' +
    '      textureLod(u_under,clamp(uv+vec2(-d.x,d.y),0.001,0.999),finer).rgb)*0.15;\n' +
    '  return s;\n' +
    '}\n' +
    'void main(){\n' +
    '  vec2 pt=st*u_size;\n' +
    '  vec2 halfSize=u_size*0.5;\n' +
    '  vec2 p=pt-halfSize;\n' +
    '  float dist=sdRoundRect(p,halfSize,u_radius);\n' +
    '  float alpha=clamp(0.5-dist,0.0,1.0);\n' +
    '  if(alpha<=0.001) discard;\n' +
    '  float d=max(0.0,-dist);\n' +
    '  vec2 qT=abs(p)-halfSize+u_turn;\n' +
    '  vec2 outN;\n' +
    '  if(qT.x>0.0&&qT.y>0.0){\n' +
    '    outN=normalize(qT)*sign(p);\n' +
    '  }else if(qT.x>qT.y){\n' +
    '    outN=vec2(sign(p.x),0.0);\n' +
    '  }else{\n' +
    '    outN=vec2(0.0,sign(p.y));\n' +
    '  }\n' +
    '  float x=clamp(d/max(u_depth,0.001),0.0,1.0);\n' +
    '  float slope=1.0-sqrt(max(0.0,(2.0-x)*x));\n' +
    '  vec2 pull=outN*(u_bend*slope);\n' +
    '  float lvl=max(u_finest,u_soft);\n' +
    '  // 边缘 7 采样单次硬件三线性色散（从 63 次降至 7 次纹理读取），中心 5-tap 高斯\n' +
    '  vec3 rgb;\n' +
    '  if(abs(u_split)>0.001&&length(pull)>0.25){\n' +
    '    vec3 acc=vec3(0.0);\n' +
    '    vec3 wsum=vec3(0.0);\n' +
    '    for(int i=0;i<7;i++){\n' +
    '      float t=(float(i)/6.0)*2.0-1.0;\n' +
    '      vec2 sp=pt-pull*(1.0+t*u_split);\n' +
    '      vec3 c=sampleFast(sp,lvl);\n' +
    '      float wr=max(0.0,1.0-abs(t-0.65)*1.25);\n' +
    '      float wg=max(0.0,1.0-abs(t)*1.35);\n' +
    '      float wb=max(0.0,1.0-abs(t+0.65)*1.25);\n' +
    '      acc+=vec3(c.r*wr,c.g*wg,c.b*wb);\n' +
    '      wsum+=vec3(wr,wg,wb);\n' +
    '    }\n' +
    '    rgb=acc/max(wsum,vec3(0.001));\n' +
    '  }else{\n' +
    '    rgb=sampleBlur(pt-pull,lvl);\n' +
    '  }\n' +
    '  // 自定义背景颜色遮罩与暗色压暗\n' +
    '  if(u_bgMask.a>0.001) rgb=mix(rgb,u_bgMask.rgb,u_bgMask.a);\n' +
    '  // 增益与饱和度\n' +
    '  rgb=clamp(rgb*u_gain,0.0,1.0);\n' +
    '  float luma=dot(rgb,vec3(0.2126,0.7152,0.0722));\n' +
    '  rgb=clamp(mix(vec3(luma),rgb,u_sat),0.0,1.0);\n' +
    '  // 玻璃表面染色\n' +
    '  rgb=mix(rgb,u_tint.rgb,u_tint.a);\n' +
    '  // Glisse iOS 26.1 0.5px 外细线 + 双源定向高光（左上主光 + 右下反射）\n' +
    '  float edgeLine=clamp(1.0-d/max(0.65*u_dpr,0.5),0.0,1.0)*u_edgeColor.a;\n' +
    '  rgb=mix(rgb,u_edgeColor.rgb,edgeLine);\n' +
    '  if(u_rimShine>0.001){\n' +
    '    vec2 qR=abs(p)-halfSize+max(u_radius,1.0);\n' +
    '    vec2 rimN=(qR.x>0.0&&qR.y>0.0)?normalize(qR)*sign(p):(qR.x>qR.y?vec2(sign(p.x),0.0):vec2(0.0,sign(p.y)));\n' +
    '    float dir=pow(abs(dot(rimN,vec2(-0.70710678,-0.70710678))),1.65);\n' +
    '    float rw=1.28*u_dpr;\n' +
    '    float band=exp(-pow(d/rw,1.55))*smoothstep(2.6*u_dpr,0.0,d);\n' +
    '    float shine=clamp(u_rimShine*(0.16+0.84*dir)*band,0.0,0.92);\n' +
    '    rgb=mix(rgb,vec3(1.0),shine);\n' +
    '  }\n' +
    '  fragColor=vec4(rgb,alpha);\n' +
    '}';

  /* 共享离屏 WebGL2 Stage */
  var stage = null;
  var webglDisabled = false;

  function getStage() {
    if (webglDisabled) return null;
    if (stage && !stage.gl.isContextLost()) return stage;
    try {
      var canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      var gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        premultipliedAlpha: false,
        powerPreference: 'high-performance'
      });
      if (!gl) { webglDisabled = true; return null; }

      function compile(type, src) {
        var s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          console.warn('[liquid-glass] shader compile failed:', gl.getShaderInfoLog(s));
          gl.deleteShader(s);
          return null;
        }
        return s;
      }
      var vs = compile(gl.VERTEX_SHADER, VS_SRC);
      var fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
      if (!vs || !fs) { webglDisabled = true; return null; }
      var prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[liquid-glass] program link failed:', gl.getProgramInfoLog(prog));
        webglDisabled = true;
        return null;
      }
      gl.useProgram(prog);
      gl.enable(gl.SCISSOR_TEST);

      var vao = gl.createVertexArray();
      gl.bindVertexArray(vao);

      var u = {};
      [
        'u_under', 'u_size', 'u_radius', 'u_turn', 'u_depth', 'u_bend', 'u_split',
        'u_soft', 'u_finest', 'u_origin', 'u_span', 'u_sat', 'u_gain', 'u_bgMask',
        'u_tint', 'u_edgeColor', 'u_rimShine', 'u_dpr'
      ].forEach(function (name) { u[name] = gl.getUniformLocation(prog, name); });
      gl.uniform1i(u.u_under, 0);

      canvas.addEventListener('webglcontextlost', function (ev) {
        ev.preventDefault();
        stage = null;
        bgTex.tex = null;
        bgTex.url = '';
        teardownDrawnAll();
      });

      stage = { canvas: canvas, gl: gl, prog: prog, vao: vao, u: u };
      return stage;
    } catch (e) {
      webglDisabled = true;
      return null;
    }
  }

  /* -------------------------------------------------- 背景纹理上传与缓存 */
  var bgTex = {
    url: '',
    loadingUrl: '',
    tex: null,
    natW: 0,
    natH: 0,
    texW: 0,
    texH: 0,
    version: 0,
    failedUrl: ''
  };

  function uploadImageToTexture(img, url) {
    var st = getStage();
    if (!st) return false;
    var gl = st.gl;
    try {
      var natW = img.naturalWidth || img.width;
      var natH = img.naturalHeight || img.height;
      if (!natW || !natH) return false;

      var maxDim = lowEnd ? 1536 : 2048;
      var src = img;
      var tw = natW, th = natH;
      if (natW > maxDim || natH > maxDim) {
        var r = Math.min(maxDim / natW, maxDim / natH);
        tw = Math.max(1, Math.round(natW * r));
        th = Math.max(1, Math.round(natH * r));
        var tmp = document.createElement('canvas');
        tmp.width = tw;
        tmp.height = th;
        var tctx = tmp.getContext('2d');
        tctx.drawImage(img, 0, 0, tw, th);
        src = tmp;
      }

      if (!bgTex.tex) bgTex.tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, bgTex.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.generateMipmap(gl.TEXTURE_2D);

      bgTex.url = url;
      bgTex.loadingUrl = '';
      bgTex.failedUrl = '';
      bgTex.natW = natW;
      bgTex.natH = natH;
      bgTex.texW = tw;
      bgTex.texH = th;
      bgTex.version += 1;
      forceAllDirty();
      wake(400);
      syncTip();
      return true;
    } catch (e) {
      return false;
    }
  }

  function loadViaGmBlob(url) {
    if (typeof GM_xmlhttpRequest !== 'function') {
      bgTex.loadingUrl = '';
      bgTex.failedUrl = url;
      return;
    }
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        responseType: 'blob',
        timeout: 12000,
        onload: function (res) {
          if (bgTex.loadingUrl !== url) return;
          if (res.status < 200 || res.status >= 300 || !res.response) {
            bgTex.loadingUrl = '';
            bgTex.failedUrl = url;
            return;
          }
          var objUrl = URL.createObjectURL(res.response);
          var img = new Image();
          img.onload = function () {
            if (bgTex.loadingUrl === url) uploadImageToTexture(img, url);
            URL.revokeObjectURL(objUrl);
          };
          img.onerror = function () {
            if (bgTex.loadingUrl === url) { bgTex.loadingUrl = ''; bgTex.failedUrl = url; }
            URL.revokeObjectURL(objUrl);
          };
          img.src = objUrl;
        },
        onerror: function () { if (bgTex.loadingUrl === url) { bgTex.loadingUrl = ''; bgTex.failedUrl = url; } },
        ontimeout: function () { if (bgTex.loadingUrl === url) { bgTex.loadingUrl = ''; bgTex.failedUrl = url; } }
      });
    } catch (e) {
      bgTex.loadingUrl = '';
      bgTex.failedUrl = url;
    }
  }

  function ensureBgTexture() {
    if (!hasCustomBg()) {
      if (bgTex.url) {
        bgTex.url = '';
        bgTex.loadingUrl = '';
        bgTex.failedUrl = '';
        teardownDrawnAll();
      }
      return false;
    }
    var url = extractBgUrl();
    if (!url) return false;
    if (bgTex.url === url && bgTex.tex) return true;
    if (bgTex.loadingUrl === url || bgTex.failedUrl === url) return false;
    if (!getStage()) return false;

    bgTex.loadingUrl = url;
    var img = new Image();
    if (!/^data:/i.test(url)) img.crossOrigin = 'anonymous';
    img.onload = function () {
      if (bgTex.loadingUrl !== url) return;
      if (!uploadImageToTexture(img, url)) {
        if (!/^data:/i.test(url)) loadViaGmBlob(url);
        else { bgTex.loadingUrl = ''; bgTex.failedUrl = url; }
      }
    };
    img.onerror = function () {
      if (bgTex.loadingUrl !== url) return;
      if (!/^data:/i.test(url)) loadViaGmBlob(url);
      else { bgTex.loadingUrl = ''; bgTex.failedUrl = url; }
    };
    img.src = url;
    return false;
  }

  /* ---------------------------- 合成器原生折射：像素对齐 SVG 折射/色散（零 canvas 高光） */
  var svgBackdropOk = supportsBackdropSvg();
  var svgFilterCache = new Map();
  var svgApplied = new Map();
  var activeOverlayCount = 0;
  var svgSeq = 0;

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

  // 像素对齐 RG 位移贴图（A=255 避免 Chromium 预乘偏移，中心 R=G=B=128 零偏移，边缘精确 Apple 斜面曲率）
  // 卡片贴图 <=128px、大卡 <=112px、浮层 <=200px 控制纹理带宽；移动端静止小浮层压至 <=96px
  function buildDisplacementMap(w, h, radius, depth, bend, isOverlay, compact) {
    var ratio = compact ? 0.18 : (isOverlay ? 0.30 : 0.22);
    var maxSide = compact ? 96 : (isOverlay ? 200 : 128);
    var cols = clamp(Math.round(w * ratio), 36, maxSide);
    var rows = clamp(Math.round(h * ratio), 36, maxSide);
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
    // 按 8px 分桶量化尺寸，减少缩放或内容展开时重复生成位移贴图
    var qw = Math.max(24, Math.ceil(w / 8) * 8);
    var qh = Math.max(24, Math.ceil(h / 8) * 8);
    var qr = Math.round(radius / 2) * 2;
    var qb = Math.round(bend * 10);
    var qd = Math.round((dispersion || 0) * 10);
    var dm = dispMode || 0; // 0=1-pass RG, 2=2-pass R/GB, 3=3-pass RGB
    var key = (compact ? 'M_' : (isOverlay ? 'O_' : 'C_')) + dm + '_' + qw + 'x' + qh + '_' + qr + '_' + qb + '_' + qd;
    if (svgFilterCache.has(key)) return svgFilterCache.get(key);

    var depth = isOverlay
      ? clamp(Math.min(qw, qh) * 0.12, 14, 26)
      : clamp(Math.min(qw, qh) * 0.11, 12, 22);
    var map = buildDisplacementMap(qw, qh, qr, depth, bend, isOverlay, compact);
    var ns = 'http://www.w3.org/2000/svg';
    var fid = 'urppp-lg-f' + (++svgSeq);
    var f = document.createElementNS(ns, 'filter');
    f.id = fid;
    f.setAttribute('filterUnits', 'userSpaceOnUse');
    f.setAttribute('primitiveUnits', 'userSpaceOnUse');
    f.setAttribute('x', '0');
    f.setAttribute('y', '0');
    f.setAttribute('width', String(qw));
    f.setAttribute('height', String(qh));
    f.setAttribute('color-interpolation-filters', 'sRGB');

    function el(tag, attrs) {
      var n = document.createElementNS(ns, tag);
      Object.keys(attrs).forEach(function (k) { n.setAttribute(k, String(attrs[k])); });
      return n;
    }

    f.appendChild(el('feImage', {
      href: map.href,
      preserveAspectRatio: 'none',
      x: 0,
      y: 0,
      width: qw,
      height: qh,
      result: 'map'
    }));

    var split = clamp((dispersion || 0) * 0.14, 0, 0.28);
    if (dm === 3 && split > 0.015) {
      // 对称三通道 RGB 色散（红远绿中蓝近，arithmetic 加法合成，用于紧凑弹窗与晶透卡）
      var sR3 = (map.scale * (1 + split)).toFixed(1);
      var sG3 = map.scale.toFixed(1);
      var sB3 = (map.scale * (1 - split)).toFixed(1);
      f.appendChild(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: sR3, xChannelSelector: 'R', yChannelSelector: 'G', result: 'rd' }));
      f.appendChild(el('feColorMatrix', { in: 'rd', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'r' }));
      f.appendChild(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: sG3, xChannelSelector: 'R', yChannelSelector: 'G', result: 'gd' }));
      f.appendChild(el('feColorMatrix', { in: 'gd', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'g' }));
      f.appendChild(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: sB3, xChannelSelector: 'R', yChannelSelector: 'G', result: 'bd' }));
      f.appendChild(el('feColorMatrix', { in: 'bd', type: 'matrix', values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'b' }));
      f.appendChild(el('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0, result: 'rg' }));
      f.appendChild(el('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0 }));
    } else if (dm === 2 && split > 0.015) {
      // 轻量双通道红/青色散（用于大尺寸可滚动设置面板，兼顾边缘色散细节与内部滚动流畅）
      var sR = (map.scale * (1 + split)).toFixed(1);
      var sGB = (map.scale * (1 - split * 0.45)).toFixed(1);
      f.appendChild(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: sR, xChannelSelector: 'R', yChannelSelector: 'G', result: 'rd' }));
      f.appendChild(el('feColorMatrix', { in: 'rd', type: 'matrix', values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0', result: 'r' }));
      f.appendChild(el('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: sGB, xChannelSelector: 'R', yChannelSelector: 'G', result: 'gbd' }));
      f.appendChild(el('feColorMatrix', { in: 'gbd', type: 'matrix', values: '0 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0', result: 'gb' }));
      f.appendChild(el('feComposite', { in: 'r', in2: 'gb', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: 0 }));
    } else {
      f.appendChild(el('feDisplacementMap', {
        in: 'SourceGraphic',
        in2: 'map',
        scale: map.scale.toFixed(1),
        xChannelSelector: 'R',
        yChannelSelector: 'G'
      }));
    }

    var defs = ensureSvgDefs();
    if (svgFilterCache.size > 48) {
      var oldestKey = svgFilterCache.keys().next().value;
      var oldestId = svgFilterCache.get(oldestKey);
      var oldEl = document.getElementById(oldestId);
      if (oldEl) oldEl.remove();
      svgFilterCache.delete(oldestKey);
    }
    defs.appendChild(f);
    svgFilterCache.set(key, fid);
    return fid;
  }

  function removeOverlayFor(el) {
    if (svgApplied.has(el)) {
      el.style.removeProperty('backdrop-filter');
      el.style.removeProperty('-webkit-backdrop-filter');
      svgApplied.delete(el);
    }
    if (el.getAttribute('data-lg-native') === '1') {
      el.removeAttribute('data-lg-native');
    }
  }

  function clearSvgAll() {
    svgApplied.forEach(function (_, el) {
      el.style.removeProperty('backdrop-filter');
      el.style.removeProperty('-webkit-backdrop-filter');
      if (el.getAttribute('data-lg-native') === '1') el.removeAttribute('data-lg-native');
    });
    svgApplied.clear();
    activeOverlayCount = 0;
  }

  /* -------------------------------------------------- 目标玻璃表面管理 */
  var TARGET_GROUPS = [
    { role: 'modal',  sel: '#urppp-clean-root .uc-modal, #urppp-cal-modal .cal-dialog, .modal.in .modal-content, .modal.show .modal-content, #urppp-confirm, #urppp-dl-progress, #urppp-toast' },
    { role: 'panel',  sel: '#urppp-settings-panel, html > #urpppp-subpanel' },
    { role: 'drawer', sel: '#sidebar.urppp-clean-sidebar.display' },
    { role: 'chrome', sel: '#urppp-clean-root.open .uc-top, #urppp-clean-root.open .uc-tabbar, #navbar, #sidebar:not(.urppp-clean-sidebar)' },
    { role: 'card',   sel: '#urppp-clean-root.open .uc-card, .widget-box, .panel, .well, .infobox, .profile-user-info, .urppp-card, .urppp-stat-card, .urppp-db-card, .urppp-db-panel' }
  ];

  var drawnEntries = new Map(); // el -> { el, role, layer, canvas, ctx, sig, origPos, forcedPos, insetKey, drawnAttr }
  var activeDrawnCount = 0;
  var scanDirty = true;
  var styleDirty = true;
  var cachedCandidates = [];
  var cachedRoot = null;
  var MAX_CARD_PIXELS = lowEnd ? 220000 : 380000;
  var resizeObs = null;
  var intersectObs = null;
  var offscreenCards = new Set(); // 仅记录明确离开视口+160px 的卡片，未观测卡片默认保留折射防止失效

  function ensureResizeObserver() {
    if (resizeObs || typeof ResizeObserver === 'undefined') return resizeObs;
    resizeObs = new ResizeObserver(function () {
      if (isSkinActive()) wake(140);
    });
    return resizeObs;
  }

  function ensureIntersectObserver() {
    if (intersectObs || typeof IntersectionObserver === 'undefined') return intersectObs;
    intersectObs = new IntersectionObserver(function (entries) {
      var changed = false;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        var wasOff = offscreenCards.has(e.target);
        if (e.isIntersecting) {
          if (wasOff) { offscreenCards.delete(e.target); changed = true; }
        } else {
          if (!wasOff) { offscreenCards.add(e.target); changed = true; }
        }
      }
      if (changed && isSkinActive()) wake();
    }, { rootMargin: '160px 0px' });
    return intersectObs;
  }

  function isCleanModeOpen() {
    var cr = document.getElementById('urppp-clean-root');
    return !!(cr && cr.classList.contains('open'));
  }

  function hasTrackedAncestor(el, set) {
    for (var p = el.parentElement; p; p = p.parentElement) {
      if (set.has(p)) return true;
      if (p.id === 'urppp-clean-root' || p.id === 'urppp-settings-panel' || p.id === 'urppp-cal-modal') return false;
    }
    return false;
  }

  function refreshRootSnapshot() {
    var rootStyle = getComputedStyle(document.documentElement);
    var bgInfo = readBgMaskAndBlur();
    var tintCss = {
      card: rootStyle.getPropertyValue('--lg-glass').trim() || 'rgba(255,255,255,0.52)',
      modal: rootStyle.getPropertyValue('--lg-glass-modal').trim() || 'rgba(255,255,255,0.58)',
      panel: rootStyle.getPropertyValue('--lg-glass-panel').trim() || 'rgba(250,250,252,0.72)',
      chrome: rootStyle.getPropertyValue('--lg-glass-soft').trim() || 'rgba(255,255,255,0.42)'
    };
    var edgeCss = rootStyle.getPropertyValue('--lg-edge').trim() || 'rgba(0,0,0,0.08)';
    cachedRoot = {
      bgInfo: bgInfo,
      maskKey: bgInfo.mask.join(','),
      sat: parseFloat(rootStyle.getPropertyValue('--lg-sat')) || 1.6,
      gain: parseFloat(rootStyle.getPropertyValue('--lg-gain')) || 1.02,
      edgeCss: edgeCss,
      edge: parseColor(edgeCss),
      tintCss: tintCss,
      tints: {
        card: parseColor(tintCss.card),
        modal: parseColor(tintCss.modal),
        panel: parseColor(tintCss.panel),
        chrome: parseColor(tintCss.chrome)
      },
      dark: isDarkMode()
    };
    styleDirty = false;
    return cachedRoot;
  }

  // 仅在 DOM 变动/缩放/主题切换时扫描候选元素并缓存静态样式，滚动帧 0 次 querySelectorAll 与 getComputedStyle
  function refreshCandidates() {
    var cleanOpen = isCleanModeOpen();
    var list = [];
    var seen = new Set();

    for (var g = 0; g < TARGET_GROUPS.length; g++) {
      var group = TARGET_GROUPS[g];
      var nodes = document.querySelectorAll(group.sel);
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (seen.has(el)) continue;

        if (cleanOpen) {
          var inClean = !!(el.closest('#urppp-clean-root') || el.id === 'urppp-settings-panel' ||
            el.closest('#urppp-cal-modal') || el.classList.contains('urppp-clean-sidebar') ||
            el.id === 'urppp-confirm' || el.id === 'urppp-dl-progress' || el.id === 'urppp-toast');
          if (!inClean) continue;
        }
        if (hasTrackedAncestor(el, seen)) continue;
        // 含 FullCalendar（#main-calendar）的首页日程卡不能施加 backdrop-filter / position:relative，
        // 否则会为内部悬停课程详情框建立新的包含块，导致提示框偏离鼠标并被 overflow:hidden 裁切
        if (group.role === 'card' && el.querySelector('#main-calendar')) continue;

        var cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        var isOverlay = group.role === 'modal' || group.role === 'panel' || group.role === 'drawer';
        if (!isOverlay && parseFloat(cs.opacity) < 0.04) continue;

        seen.add(el);
        list.push({
          el: el,
          role: group.role,
          isOverlay: isOverlay,
          bt: parseFloat(cs.borderTopWidth) || 0,
          br: parseFloat(cs.borderRightWidth) || 0,
          bb: parseFloat(cs.borderBottomWidth) || 0,
          bl: parseFloat(cs.borderLeftWidth) || 0,
          rawRadius: (group.role === 'chrome' || group.role === 'drawer') ? 0 : (parseFloat(cs.borderTopLeftRadius) || 0)
        });
      }
    }
    cachedCandidates = list;
    scanDirty = false;
    var ro = ensureResizeObserver();
    if (ro) {
      ro.disconnect();
      for (var ri = 0; ri < list.length; ri++) {
        ro.observe(list[ri].el);
      }
    }
    var io = svgBackdropOk ? ensureIntersectObserver() : null;
    if (io) {
      io.disconnect();
      offscreenCards.clear();
      for (var ii = 0; ii < list.length; ii++) {
        if (list[ii].role === 'card') io.observe(list[ii].el);
      }
    }
  }

  function isOverlayExplicitlyOpen(el, role) {
    if (role === 'drawer') return el.classList.contains('display');
    if (el.classList.contains('open') || el.classList.contains('in') || el.classList.contains('show')) return true;
    var cal = el.closest && el.closest('#urppp-cal-modal');
    if (cal && cal.classList.contains('open')) return true;
    return false;
  }

  function collectTargets(forCompositor) {
    if (scanDirty) refreshCandidates();
    var found = [];
    var vw = window.innerWidth;
    var vh = window.innerHeight;

    for (var i = 0; i < cachedCandidates.length; i++) {
      var c = cachedCandidates[i];
      var el = c.el;
      if (!el.isConnected) { scanDirty = true; continue; }

      var ow = el.offsetWidth;
      var oh = el.offsetHeight;
      if (ow < 20 || oh < 20) continue;

      if (c.isOverlay) {
        // 已带 .open/.in/.show/.display 的浮层在第 0 帧即接管折射（哪怕透明度动画还在 0→1 起步），彻底避免首帧漏挂失效
        if (!isOverlayExplicitlyOpen(el, c.role)) {
          if (c.role === 'drawer') continue;
          if (parseFloat(getComputedStyle(el).opacity) < 0.04) continue;
        }
      }

      var rect = null;
      if (!forCompositor) {
        rect = el.getBoundingClientRect();
        if (rect.width < 16 || rect.height < 16) continue;
        if (rect.bottom <= -48 || rect.top >= vh + 48 || rect.right <= -48 || rect.left >= vw + 48) continue;
      }

      found.push({ el: el, role: c.role, rect: rect, ow: ow, oh: oh, meta: c });
    }
    return found;
  }

  function createLayerFor(el, role) {
    var cs = getComputedStyle(el);
    var origPos = '';
    if (cs.position === 'static') {
      origPos = el.style.position;
      el.style.position = 'relative';
    }
    var layer = document.createElement('i');
    layer.className = 'urppp-lg-drawn';
    layer.setAttribute('aria-hidden', 'true');
    var canvas = document.createElement('canvas');
    layer.appendChild(canvas);
    el.appendChild(layer);
    var ctx = canvas.getContext('2d');
    var entry = {
      el: el,
      role: role,
      layer: layer,
      canvas: canvas,
      ctx: ctx,
      sig: '',
      insetKey: '',
      drawnAttr: false,
      origPos: origPos,
      forcedPos: cs.position === 'static'
    };
    drawnEntries.set(el, entry);
    return entry;
  }

  function removeLayerFor(el) {
    var entry = drawnEntries.get(el);
    if (!entry) return;
    if (entry.layer && entry.layer.parentNode) entry.layer.remove();
    el.removeAttribute('data-lg-drawn');
    if (entry.forcedPos) {
      if (entry.origPos) el.style.position = entry.origPos;
      else el.style.removeProperty('position');
    }
    drawnEntries.delete(el);
  }

  function teardownDrawnAll() {
    Array.from(drawnEntries.keys()).forEach(removeLayerFor);
    activeDrawnCount = 0;
  }

  function forceAllDirty() {
    scanDirty = true;
    styleDirty = true;
    drawnEntries.forEach(function (entry) { entry.sig = ''; });
  }

  function drawSurfaceWebGL(st, entry, rect, ow, oh, meta, snap, bgGeom) {
    var gl = st.gl;
    var u = st.u;
    var el = entry.el;

    // 1.0x CSS 像素密度 + 大卡片像素预算上限：Retina 屏像素量降为 1/4~1/6，磨砂折射观感一致但帧率提升 4-6 倍
    var area = Math.max(ow * oh, 1);
    var scaleDpr = Math.min(1.0, Math.sqrt(MAX_CARD_PIXELS / area));
    var w = Math.max(2, Math.round(ow * scaleDpr));
    var h = Math.max(2, Math.round(oh * scaleDpr));

    var isChromeBar = entry.role === 'chrome';
    var radius = clamp(meta.rawRadius, 0, Math.min(ow, oh) * 0.5);

    var tintCss = snap.tintCss[entry.role] || snap.tintCss.card;
    var tint = snap.tints[entry.role] || snap.tints.card;
    var blurPx = entry.role === 'modal' ? state.modalBlur
      : (entry.role === 'chrome' ? Math.min(state.uiBlur, 12) : state.uiBlur);
    var totalBlur = Math.hypot(blurPx, snap.bgInfo.blur);
    var rimShine = snap.dark ? state.rim * 0.65 : state.rim;
    if (state.clear) rimShine = Math.min(1, rimShine * 1.25);

    var scrollT = el.scrollTop || 0;
    var scrollL = el.scrollLeft || 0;

    var sig =
      Math.round(rect.left * 2) + '|' + Math.round(rect.top * 2) + '|' +
      Math.round(rect.width * 2) + '|' + Math.round(rect.height * 2) + '|' +
      ow + '|' + oh + '|' + Math.round(radius) + '|' + scrollT + '|' + scrollL + '|' +
      bgGeom.vw + '|' + bgGeom.vh + '|' + bgTex.version + '|' +
      tintCss + '|' + snap.edgeCss + '|' + totalBlur.toFixed(1) + '|' + state.bend.toFixed(2) + '|' +
      state.dispersion.toFixed(2) + '|' + rimShine.toFixed(2) + '|' + snap.maskKey;

    if (scrollT || scrollL) {
      entry.layer.style.transform = 'translate3d(' + scrollL + 'px,' + scrollT + 'px,0)';
    } else if (entry.layer.style.transform) {
      entry.layer.style.transform = '';
    }

    if (sig === entry.sig && entry.drawnAttr) return false;
    entry.sig = sig;

    var insetKey = meta.bt + ',' + meta.br + ',' + meta.bb + ',' + meta.bl;
    if (entry.insetKey !== insetKey) {
      entry.insetKey = insetKey;
      entry.layer.style.top = (-meta.bt) + 'px';
      entry.layer.style.right = (-meta.br) + 'px';
      entry.layer.style.bottom = (-meta.bb) + 'px';
      entry.layer.style.left = (-meta.bl) + 'px';
    }

    var roomy = function (s) { return Math.ceil((s * 1.2) / 64) * 64; };
    if (st.canvas.width < w) st.canvas.width = roomy(w);
    if (st.canvas.height < h) st.canvas.height = roomy(h);

    var scaleX = rect.width / ow || 1;
    var scaleY = rect.height / oh || 1;
    var depthCss = clamp(Math.min(ow, oh) * 0.14, 8, isChromeBar ? 18 : 34);
    var depth = depthCss * scaleDpr;
    var bendPx = state.bend * depth;
    var rPx = radius * scaleDpr;
    var turnPx = Math.min(Math.max(rPx, depth), Math.min(w, h) * 0.5);

    var originX = ((rect.left - bgGeom.drawX) * scaleDpr) / scaleX;
    var originY = ((rect.top - bgGeom.drawY) * scaleDpr) / scaleY;
    var spanX = (bgGeom.drawW * scaleDpr) / scaleX;
    var spanY = (bgGeom.drawH * scaleDpr) / scaleY;

    var texels = Math.max(bgTex.texW / Math.max(spanX, 1), bgTex.texH / Math.max(spanY, 1));

    gl.viewport(0, 0, w, h);
    gl.scissor(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.uniform2f(u.u_size, w, h);
    gl.uniform1f(u.u_radius, rPx);
    gl.uniform1f(u.u_turn, turnPx);
    gl.uniform1f(u.u_depth, depth);
    gl.uniform1f(u.u_bend, bendPx);
    gl.uniform1f(u.u_split, 0.2 * state.dispersion);
    gl.uniform1f(u.u_soft, Math.log2(Math.max(1, 2.5 * totalBlur * scaleDpr)));
    gl.uniform1f(u.u_finest, Math.log2(Math.max(texels, 1e-3)));
    gl.uniform2f(u.u_origin, originX, originY);
    gl.uniform2f(u.u_span, spanX, spanY);
    gl.uniform1f(u.u_sat, snap.sat);
    gl.uniform1f(u.u_gain, snap.gain);
    gl.uniform4f(u.u_bgMask, snap.bgInfo.mask[0], snap.bgInfo.mask[1], snap.bgInfo.mask[2], snap.bgInfo.mask[3]);
    gl.uniform4f(u.u_tint, tint[0], tint[1], tint[2], tint[3]);
    gl.uniform4f(u.u_edgeColor, snap.edge[0], snap.edge[1], snap.edge[2], snap.edge[3]);
    gl.uniform1f(u.u_rimShine, rimShine);
    gl.uniform1f(u.u_dpr, scaleDpr);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (entry.canvas.width !== w || entry.canvas.height !== h) {
      entry.canvas.width = w;
      entry.canvas.height = h;
    }
    entry.ctx.globalCompositeOperation = 'copy';
    entry.ctx.drawImage(st.canvas, 0, st.canvas.height - h, w, h, 0, 0, w, h);

    if (!entry.drawnAttr) {
      entry.drawnAttr = true;
      el.setAttribute('data-lg-drawn', 'whole');
    }
    return true;
  }

  /* -------------------------------------------------- 主渲染调度（按需唤醒） */
  var rafId = 0;
  var wakeUntil = 0;
  var engineMode = 'frost'; // 'compositor' | 'webgl2' | 'frost'
  var rootObs = null;
  var isTornDown = false;
  var inRender = false;
  var lastRenderMs = 0;

  function setWebglRootFlag(on) {
    var root = document.documentElement;
    if (root.classList.contains('urppp-lg-webgl') !== !!on) {
      root.classList.toggle('urppp-lg-webgl', !!on);
      if (rootObs) rootObs.takeRecords();
    }
  }

  function applyRootVars() {
    var root = document.documentElement;
    if (!isSkinActive()) {
      if (root.classList.contains('urppp-lg-clear')) root.classList.remove('urppp-lg-clear');
      if (root.classList.contains('urppp-lg-webgl')) root.classList.remove('urppp-lg-webgl');
      if (root.classList.contains('urppp-lg-mobile-lite')) root.classList.remove('urppp-lg-mobile-lite');
      ['--lg-blur', '--lg-blur-modal', '--lg-glass-bend', '--lg-glass-dispersion', '--lg-rim-shine'].forEach(function (p) {
        if (root.style.getPropertyValue(p)) root.style.removeProperty(p);
      });
      if (rootObs) rootObs.takeRecords();
      return;
    }
    isTornDown = false;
    var wantClear = !!state.clear;
    if (root.classList.contains('urppp-lg-clear') !== wantClear) root.classList.toggle('urppp-lg-clear', wantClear);
    var wantMobileLite = isMobileLiteActive();
    if (root.classList.contains('urppp-lg-mobile-lite') !== wantMobileLite) root.classList.toggle('urppp-lg-mobile-lite', wantMobileLite);
    var pairs = [
      ['--lg-blur', state.uiBlur + 'px'],
      ['--lg-blur-modal', state.modalBlur + 'px'],
      ['--lg-glass-bend', state.bend.toFixed(2)],
      ['--lg-glass-dispersion', state.dispersion.toFixed(2)],
      ['--lg-rim-shine', state.rim.toFixed(2)]
    ];
    for (var i = 0; i < pairs.length; i++) {
      if (root.style.getPropertyValue(pairs[i][0]).trim() !== pairs[i][1]) {
        root.style.setProperty(pairs[i][0], pairs[i][1]);
      }
    }
    if (rootObs) rootObs.takeRecords();
  }

  function renderFrame(fromScroll) {
    if (inRender) return;
    inRender = true;
    if (!fromScroll) rafId = 0;
    lastRenderMs = performance.now();

    try {
      if (!isSkinActive()) {
        teardownAll();
        return;
      }

      if (!fromScroll) ensureSection();

      if (!state.on || reducedTransparency()) {
        setWebglRootFlag(false);
        teardownDrawnAll();
        clearSvgAll();
        engineMode = 'frost';
        if (!fromScroll) syncTip();
        return;
      }

      var mobileLite = isMobileLiteActive();
      // 移动端性能护航：100% 交由 CSS 变量硬件轻磨砂与双源高光渲染，彻底免除全页 DOM 扫描、getComputedStyle 回流与内联样式写入
      if (mobileLite) {
        setWebglRootFlag(false);
        if (drawnEntries.size) teardownDrawnAll();
        if (svgApplied.size) clearSvgAll();
        if (resizeObs) resizeObs.disconnect();
        if (intersectObs) intersectObs.disconnect();
        offscreenCards.clear();
        engineMode = 'compositor-lite';
        activeOverlayCount = 0;
        activeDrawnCount = 0;
        if (!fromScroll) syncTip();
        return;
      }

      var snap = (styleDirty || !cachedRoot) ? refreshRootSnapshot() : cachedRoot;
      var satStr = snap.sat.toFixed(2);
      var drewAny = false;

      // 主引擎（Chromium）：全量 GPU 合成器原生 backdrop-filter + 像素对齐 SVG 折射 + 定向高光边（零 canvas / 零 mask-composite）
      // 滚动与悬停期间 0 次 JS 重绘、0 帧相位割裂，原生边界弹性拉长与弹窗实景透出底层卡片天然共存
      if (svgBackdropOk) {
        setWebglRootFlag(false);
        if (drawnEntries.size) teardownDrawnAll();
        engineMode = mobileLite ? 'compositor-lite' : 'compositor';

        var targets = collectTargets(true);
        var keepNative = new Set();

        for (var ci = 0; ci < targets.length; ci++) {
          var item = targets[ci];
          keepNative.add(item.el);

          var isOv = item.meta.isOverlay;
          var isPanel = item.role === 'panel';
          var isFlush = item.role === 'chrome';
          var area = item.ow * item.oh;
          var isLargeCard = !isOv && area > 200000;
          var rawBlur = isOv ? state.modalBlur : (isFlush ? Math.min(state.uiBlur, 8) : state.uiBlur);
          var blurPx = mobileLite ? Math.min(rawBlur, isOv ? 6 : 8) : rawBlur;
          var radius = clamp(item.meta.rawRadius, 0, Math.min(item.ow, item.oh) * 0.5);
          var filterVal = '';

          // 性能分级：
          // 1. 移动端护航开启时：滚动卡片、导航栏与全屏设置面板走纯硬件轻磨砂，仅小面积静止弹窗/Toast 保留极轻 1-pass 折射；
          // 2. 桌面端清爽模式巨型滚动卡（>20万逻辑像素，如课表卡）：常规高模糊态走纯硬件磨砂避免全卡扩边回读，
          //    仅在低模糊晶透态（clear 或 uiBlur<=4）启用轻量化 1-pass 折射；中小卡片、设置面板与弹窗保持完整折射。
          var allowSvg = false;
          if (!isFlush && state.bend > 0.05) {
            if (mobileLite) {
              allowSvg = item.role === 'modal' && area <= 140000;
            } else if (isOv) {
              allowSvg = true;
            } else if (!offscreenCards.has(item.el)) {
              allowSvg = !isLargeCard || state.clear || state.uiBlur <= 4;
            }
          }

          if (allowSvg) {
            var dispMode = 0;
            if (!mobileLite && state.dispersion > 0.05) {
              if (isPanel) dispMode = state.dispersion >= 0.45 ? 2 : 0;
              else if (isOv || (!isLargeCard && state.uiBlur <= 6)) dispMode = 3;
            }
            var compactMap = mobileLite || isLargeCard;
            var fid = getSvgFilterId(item.ow, item.oh, radius, state.bend, dispMode ? state.dispersion : 0, isOv, dispMode, compactMap);
            // 先磨砂再位移（高模糊时避免对扩边后的超大缓冲区做二次全屏卷积，显著压低峰值掉帧）；低模糊晶透态保留先折射后微模糊的锐利斜面
            if (blurPx > 4) {
              filterVal = 'blur(' + blurPx + 'px) url(#' + fid + ') saturate(' + satStr + ')';
            } else {
              filterVal = 'url(#' + fid + ') blur(' + blurPx + 'px) saturate(' + satStr + ')';
            }
          } else {
            filterVal = 'blur(' + blurPx + 'px) saturate(' + satStr + ')';
          }

          if (svgApplied.get(item.el) !== filterVal) {
            item.el.style.setProperty('backdrop-filter', filterVal, 'important');
            item.el.style.setProperty('-webkit-backdrop-filter', filterVal, 'important');
            svgApplied.set(item.el, filterVal);
          }
          if (item.el.getAttribute('data-lg-native') !== '1') {
            item.el.setAttribute('data-lg-native', '1');
          }
        }

        svgApplied.forEach(function (_, el) {
          if (!keepNative.has(el)) removeOverlayFor(el);
        });
        activeOverlayCount = keepNative.size;
        activeDrawnCount = 0;
      } else {
        // 非 Chromium 回退（Safari / Firefox）：
        // 移动端（如 iOS Safari）严禁启动 WebGL2 -> 2D Canvas 逐帧拷贝引擎，直接走系统原生硬件磨砂以保证流畅度
        var useWebGL = !mobileLite && hasCustomBg() && ensureBgTexture();
        setWebglRootFlag(useWebGL);
        var fbTargets = collectTargets(mobileLite);
        var baseTargets = [];
        var overlayTargets = [];
        for (var ti = 0; ti < fbTargets.length; ti++) {
          if (mobileLite || fbTargets[ti].meta.isOverlay) overlayTargets.push(fbTargets[ti]);
          else baseTargets.push(fbTargets[ti]);
        }

        var keepOverlay = new Set();
        for (var oi = 0; oi < overlayTargets.length; oi++) {
          var o = overlayTargets[oi];
          keepOverlay.add(o.el);
          if (drawnEntries.has(o.el)) removeLayerFor(o.el);

          var oBlur = o.meta.isOverlay
            ? (mobileLite ? Math.min(state.modalBlur, 6) : state.modalBlur)
            : Math.min(state.uiBlur, 8);
          var fbFilter = 'blur(' + oBlur + 'px) saturate(' + satStr + ')';
          if (svgApplied.get(o.el) !== fbFilter) {
            o.el.style.setProperty('backdrop-filter', fbFilter, 'important');
            o.el.style.setProperty('-webkit-backdrop-filter', fbFilter, 'important');
            svgApplied.set(o.el, fbFilter);
          }
          if (o.el.getAttribute('data-lg-native') !== '1') {
            o.el.setAttribute('data-lg-native', '1');
          }
        }
        svgApplied.forEach(function (_, el) {
          if (!keepOverlay.has(el)) removeOverlayFor(el);
        });
        activeOverlayCount = keepOverlay.size;

        if (useWebGL) {
          engineMode = 'webgl2';
          var st = getStage();
          if (st && bgTex.tex) {
            var targetSet = new Set();
            var vw = window.innerWidth;
            var vh = window.innerHeight;
            var bgBoxW = vw + 64;
            var bgBoxH = vh + 64;
            var coverScale = Math.max(bgBoxW / bgTex.natW, bgBoxH / bgTex.natH);
            var drawW = bgTex.natW * coverScale;
            var drawH = bgTex.natH * coverScale;
            var bgGeom = {
              vw: vw,
              vh: vh,
              drawW: drawW,
              drawH: drawH,
              drawX: -32 + (bgBoxW - drawW) * 0.5,
              drawY: -32 + (bgBoxH - drawH) * 0.5
            };

            var gl = st.gl;
            gl.useProgram(st.prog);
            gl.bindVertexArray(st.vao);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, bgTex.tex);

            for (var i = 0; i < baseTargets.length; i++) {
              var t = baseTargets[i];
              targetSet.add(t.el);
              var entry = drawnEntries.get(t.el) || createLayerFor(t.el, t.role);
              entry.role = t.role;
              if (drawSurfaceWebGL(st, entry, t.rect, t.ow, t.oh, t.meta, snap, bgGeom)) drewAny = true;
            }
            drawnEntries.forEach(function (_, el) {
              if (!targetSet.has(el)) removeLayerFor(el);
            });
            activeDrawnCount = drawnEntries.size;
          }
        } else {
          if (drawnEntries.size) teardownDrawnAll();
          engineMode = 'frost';
          activeDrawnCount = 0;
        }
      }

      if (!fromScroll) syncTip();

      if (!fromScroll && !svgBackdropOk && engineMode === 'webgl2' && (drewAny || performance.now() < wakeUntil)) {
        rafId = requestAnimationFrame(function () { renderFrame(false); });
      }
    } finally {
      inRender = false;
    }
  }

  function wake(durationMs) {
    if (!isSkinActive()) return;
    // Chromium 合成器模式仅合并为单帧同步，禁止多帧 rAF 空转触发布局回流
    if (!svgBackdropOk) {
      var until = performance.now() + (durationMs || 220);
      if (until > wakeUntil) wakeUntil = until;
    }
    if (!rafId) rafId = requestAnimationFrame(function () { renderFrame(false); });
  }

  function teardownAll() {
    if (isTornDown) return;
    isTornDown = true;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    wakeUntil = 0;
    if (resizeObs) resizeObs.disconnect();
    if (intersectObs) intersectObs.disconnect();
    offscreenCards.clear();
    clearTimeout(settleTimer);
    teardownDrawnAll();
    clearSvgAll();
    applyRootVars();
    removeSection();
    engineMode = 'frost';
  }

  /* -------------------------------------------------- 设置面板注入（主题独占） */
  function injectPluginStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var css = [
      '#' + SEC_ID + ' .urppp-lg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 8px}',
      '#' + SEC_ID + ' .urppp-lg-head h3{margin:0!important}',
      '#' + SEC_ID + ' .urppp-lg-ver{font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--text-muted,#8E8E93)}',
      '#' + SEC_ID + ' .urppp-lg-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px}',
      '#' + SEC_ID + ' .urppp-lg-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;border:1px solid var(--border,rgba(0,0,0,.1));background:var(--lg-within,rgba(0,0,0,.05));color:var(--text,#1D1D1F);font-size:12.5px;font-weight:500;cursor:pointer;transition:background .15s,border-color .15s,color .15s}',
      '#' + SEC_ID + ' .urppp-lg-toggle:hover{background:var(--lg-within-hover,rgba(0,0,0,.09))}',
      '#' + SEC_ID + ' .urppp-lg-toggle.ac{background:var(--primary,#0071E3);border-color:transparent;color:#FFFFFF}',
      '#' + SEC_ID + ' .urppp-lg-toggle em{font-style:normal;font-size:11px;opacity:.85}',
      '#' + SEC_ID + ' .urppp-lg-presets{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}',
      '#' + SEC_ID + ' .urppp-lg-preset{padding:5px 10px;border-radius:999px;border:1px solid var(--border,rgba(0,0,0,.1));background:transparent;color:var(--text-secondary,#6E6E73);font-size:11.5px;font-weight:500;cursor:pointer;transition:background .15s,color .15s,border-color .15s}',
      '#' + SEC_ID + ' .urppp-lg-preset:hover{background:var(--lg-within,rgba(0,0,0,.05));color:var(--text,#1D1D1F)}',
      '#' + SEC_ID + ' .urppp-lg-sliders{display:grid;gap:8px}',
      '#' + SEC_ID + ' .urppp-lg-row{display:grid;grid-template-columns:86px 1fr 44px;align-items:center;gap:8px;margin:0;font-size:12px;color:var(--text-secondary,#6E6E73)}',
      '#' + SEC_ID + ' .urppp-lg-row input[type="range"]{width:100%;margin:0;cursor:pointer}',
      '#' + SEC_ID + ' .urppp-lg-val{text-align:right;font-variant-numeric:tabular-nums;color:var(--text,#1D1D1F);font-size:11.5px;font-weight:600}',
      '#' + SEC_ID + ' .urppp-lg-tip{margin:10px 0 0;font-size:11.5px;line-height:1.5;color:var(--text-muted,#8E8E93)}'
    ].join('\n');
    if (host && typeof host.addStyle === 'function') {
      try { host.addStyle(css); return; } catch (e) { /* fallback */ }
    }
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  function setRangeFill(input) {
    if (!input) return;
    var min = Number(input.min || 0);
    var max = Number(input.max || 100);
    var val = Number(input.value || 0);
    var pct = max > min ? clamp(((val - min) / (max - min)) * 100, 0, 100) : 0;
    input.style.setProperty('--urppp-range-pct', pct.toFixed(1) + '%');
  }

  function removeSection() {
    var sec = document.getElementById(SEC_ID);
    if (sec) sec.remove();
  }

  function ensureSection() {
    if (!isSkinActive()) {
      removeSection();
      return null;
    }
    var pane = document.querySelector('#urppp-settings-panel [data-pane="theme"]');
    if (!pane) return null;
    var existed = document.getElementById(SEC_ID);
    if (existed) return existed;

    injectPluginStyles();
    var sec = document.createElement('section');
    sec.id = SEC_ID;
    sec.className = 'urppp-set-sec';
    sec.innerHTML =
      '<div class="urppp-lg-head"><h3>液态玻璃光学引擎</h3><span class="urppp-lg-ver">v' + VERSION + '</span></div>' +
      '<div class="urppp-lg-grid">' +
        '<button type="button" class="urppp-lg-toggle" data-lg-toggle="on"><span>光学折射</span><em>开</em></button>' +
        '<button type="button" class="urppp-lg-toggle" data-lg-toggle="clear"><span>晶透不染色</span><em>关</em></button>' +
        (isMobileDevice()
          ? '<button type="button" class="urppp-lg-toggle" style="grid-column:1/-1" data-lg-toggle="mobileLite"><span>移动端性能护航</span><em>已开</em></button>'
          : '') +
      '</div>' +
      '<div class="urppp-lg-presets">' +
        Object.keys(PRESETS).map(function (k) {
          return '<button type="button" class="urppp-lg-preset" data-lg-preset="' + k + '">' + PRESETS[k].label + '</button>';
        }).join('') +
      '</div>' +
      '<div class="urppp-lg-sliders">' +
        '<label class="urppp-lg-row"><span>折射弯折</span><input type="range" min="0" max="3" step="0.05" data-lg-range="bend"><span class="urppp-lg-val" data-lg-val="bend"></span></label>' +
        '<label class="urppp-lg-row"><span>光谱色散</span><input type="range" min="0" max="2" step="0.05" data-lg-range="dispersion"><span class="urppp-lg-val" data-lg-val="dispersion"></span></label>' +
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
    var msg = '';
    if (!state.on) {
      msg = '提示：当前已关闭光学折射并改用轻磨砂，滑动更省资源；重新开启「光学折射」可恢复边缘弯折与高光。';
    } else if (isMobileLiteActive()) {
      msg = '提示：已自动开启移动端性能护航（滚动卡片改用硬件轻磨砂，避免手机高分屏掉帧）；如使用旗舰机型可关闭护航以体验全量折射。';
    } else {
      msg = '提示：开启光学折射会增加图形渲染负担。清爽模式巨型课表卡在常规模糊下会自动降载；若仍觉掉帧可调低「折射弯折」或「光谱色散」，或关闭「光学折射」。';
    }
    if (tip.textContent !== msg) tip.textContent = msg;
  }

  function syncControls() {
    var sec = document.getElementById(SEC_ID);
    if (!sec) return;
    sec.querySelectorAll('[data-lg-toggle]').forEach(function (btn) {
      var k = btn.getAttribute('data-lg-toggle');
      var on = !!state[k];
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

  /* 事件委托：设置面板重渲染也不丢交互 */
  document.addEventListener('click', function (ev) {
    var target = ev.target;
    if (!target || !target.closest) return;
    var toggle = target.closest('#' + SEC_ID + ' [data-lg-toggle]');
    if (toggle) {
      var k = toggle.getAttribute('data-lg-toggle');
      state[k] = !state[k];
      applyRootVars();
      forceAllDirty();
      syncControls();
      persistSoon();
      wake(300);
      return;
    }
    var presetBtn = target.closest('#' + SEC_ID + ' [data-lg-preset]');
    if (presetBtn) {
      var p = PRESETS[presetBtn.getAttribute('data-lg-preset')];
      if (!p) return;
      state.on = true;
      state.clear = p.clear;
      state.bend = p.bend;
      state.dispersion = p.dispersion;
      state.uiBlur = p.uiBlur;
      state.modalBlur = p.modalBlur;
      state.rim = p.rim;
      applyRootVars();
      forceAllDirty();
      syncControls();
      persistSoon();
      wake(300);
      return;
    }
    // 仅非 Chromium 回退模式需要点击触发短时跟踪；Chromium 由 MutationObserver / ResizeObserver 精确单帧响应
    if (!svgBackdropOk && isSkinActive()) { scanDirty = true; wake(420); }
  }, true);

  document.addEventListener('input', function (ev) {
    var input = ev.target;
    if (!input || !input.matches || !input.matches('#' + SEC_ID + ' [data-lg-range]')) return;
    var k = input.getAttribute('data-lg-range');
    state[k] = Number(input.value);
    setRangeFill(input);
    var valEl = document.querySelector('#' + SEC_ID + ' [data-lg-val="' + k + '"]');
    if (valEl) valEl.textContent = formatVal(k, state[k]);
    applyRootVars();
    forceAllDirty();
    persistSoon();
    wake(160);
  }, true);

  var settleTimer = 0;
  function scheduleSettle() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(function () {
      if (!isSkinActive()) return;
      scanDirty = true;
      wake();
    }, 240);
  }

  /* -------------------------------------------------------------- 生命周期观察 */
  function startObservers() {
    // 监听 <html> 皮肤/暗色/自定义背景变化
    rootObs = new MutationObserver(function () {
      if (!isSkinActive()) {
        teardownAll();
        return;
      }
      isTornDown = false;
      applyRootVars();
      if (!svgBackdropOk) ensureBgTexture();
      forceAllDirty();
      wake(320);
    });
    rootObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-urppp-skin', 'class', 'style']
    });

    // 监听节点增删与关键弹窗/抽屉的 class 变化（不监听全局 style，避免抖动）
    // 移动端性能护航开启时直接早退，点击按钮与切换 Tab 零 DOM 扫描开销
    var bodyObs = new MutationObserver(function (mutations) {
      if (!isSkinActive() || isMobileLiteActive()) return;
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'childList') {
          // 忽略我们自己插入的节点以及主脚本动态背景迁转层
          var own = false;
          for (var a = 0; a < m.addedNodes.length; a++) {
            var n = m.addedNodes[a];
            if (n.nodeType === 1 && (
              n.classList.contains('urppp-lg-drawn') || n.classList.contains('urppp-lg-rim') ||
              n.id === SEC_ID || n.id === SVG_ID ||
              n.id === 'urppp-bg-svg-layer' || n.id === 'urppp-bg-video-layer' ||
              n.classList.contains('urppp-bg-video-layer')
            )) {
              own = true; break;
            }
          }
          if (!own) { scanDirty = true; wake(420); scheduleSettle(); return; }
        } else if (m.type === 'attributes') {
          var t = m.target;
          if (t && t.nodeType === 1 && (
            t.id === 'urppp-clean-root' || t.id === 'urppp-settings-panel' ||
            t.id === 'urppp-cal-modal' || t.id === 'sidebar' ||
            t.classList.contains('uc-modal') || t.classList.contains('modal')
          )) {
            scanDirty = true;
            wake(480);
            scheduleSettle();
            return;
          }
        }
      }
    });
    if (document.body) {
      bodyObs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    }
    // #urppp-clean-root 挂在 <html> 下而非 <body> 下，需单独挂接观察以捕获清爽模式内部渲染与弹窗变化
    var observedCleanRoot = null;
    function bindCleanRootObserver() {
      var cr = document.getElementById('urppp-clean-root');
      if (cr && cr !== observedCleanRoot) {
        observedCleanRoot = cr;
        bodyObs.observe(cr, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      }
    }
    bindCleanRootObserver();
    var docChildObs = new MutationObserver(function () {
      bindCleanRootObserver();
    });
    docChildObs.observe(document.documentElement, { childList: true });

    // 仅非 Chromium 回退到 WebGL2 时监听 scroll / transition / animation；
    // Chromium 走 GPU 合成器原生折射，滚动与悬停动画期间 0 次 JS 回调与布局读取
    if (!svgBackdropOk) {
      window.addEventListener('scroll', function () {
        if (!isSkinActive() || engineMode !== 'webgl2') return;
        if (performance.now() - lastRenderMs >= 4) renderFrame(true);
        wake(180);
      }, { capture: true, passive: true });
      document.addEventListener('transitionstart', function () { if (isSkinActive()) wake(300); }, { capture: true, passive: true });
      document.addEventListener('animationstart', function () { if (isSkinActive()) wake(320); }, { capture: true, passive: true });
    }
    window.addEventListener('resize', function () { if (isSkinActive()) { forceAllDirty(); wake(260); } }, { passive: true });
  }

  /* ------------------------------------------------------------------ 注册 */
  function enable() {
    state.on = true;
    applyRootVars();
    syncControls();
    persistSoon();
    wake(300);
  }
  function disable() {
    state.on = false;
    applyRootVars();
    syncControls();
    persistSoon();
    wake(100);
  }

  if (host) {
    try {
      host.register({
        id: ID,
        type: 'plugin',
        name: '液态玻璃光学引擎',
        description: 'GPU 合成器原生折射、边缘色散与双源高光引擎（滚动零 JS 重绘，非 Chromium 自动回退 WebGL2）',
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
    } catch (e) { /* ignore */ }
  }

  try {
    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('URP++ 液态玻璃：开启光学折射', enable);
      GM_registerMenuCommand('URP++ 液态玻璃：关闭光学折射', disable);
    }
  } catch (e) { /* ignore */ }

  window.__urpppLiquidGlass = {
    version: VERSION,
    refresh: function () { forceAllDirty(); wake(260); },
    enable: enable,
    disable: disable,
    state: function () {
      return Object.assign({}, state, {
        engine: engineMode,
        skinActive: isSkinActive(),
        customBg: hasCustomBg(),
        applied: engineMode === 'compositor' ? activeOverlayCount : (activeDrawnCount + activeOverlayCount),
        webgl: !webglDisabled
      });
    }
  };

  /* ------------------------------------------------------------------ 启动 */
  function boot() {
    applyRootVars();
    startObservers();
    if (isSkinActive()) {
      if (!svgBackdropOk && !isMobileLiteActive()) ensureBgTexture();
      wake(360);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
