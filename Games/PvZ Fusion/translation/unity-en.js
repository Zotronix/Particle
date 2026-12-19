/*
 * runtime English localization layer for the Plants vs. Zombies Fusion WebGL port.
 *
 * Translation data (translation/en-strings.json, translation/en-regexs.json)
 * is derived from the community "PVZF Translation" project by Teyliu and
 * contributors (https://github.com/Teyliu/PVZF-Translation, CC BY-NC 4.0).
 *
 * How it works:
 *  - build.wasm is patched so a few TextMeshPro methods (TMP_Text.set_text,
 *    TextMeshProUGUI/TextMeshPro Awake/OnEnable, TMP_Text.SetTextInternal)
 *    call the imported env.invoke_ii function with a magic function index
 *    before running their original body.
 *  - This script wraps WebAssembly.instantiate / instantiateStreaming so it
 *    can intercept those magic calls (and keep the real invoke_ii working).
 *  - When called, the original IL2CPP string (UTF-16, Il2CppString layout) is
 *    read from the wasm linear memory, translated with the string/regex maps
 *    and replaced by a new Il2CppString allocated in wasm memory (system
 *    malloc heap; the header/klass pointer is copied from the source string).
 */
(function () {
  'use strict';

  var MAGIC_STR = 0x0ABC0001;
  var MAGIC_THIS = 0x0ABC0002;
  var MAGIC_THIS_TEXT = 0x0ABC0003;
  var MAGIC_STR_TEXT = 0x0ABC0004;
  var TMP_TEXT_FIELD_OFFSET = 0x80; // TMP_Text.m_text (from Il2CppDumper dump.cs)
  var LEGACY_TEXT_FIELD_OFFSET = 0x84; // UnityEngine.UI.Text.m_Text

  var api = {
    ready: null,
    loaded: false,
    errors: [],
    stats: { stringCalls: 0, plainStringCalls: 0, thisCalls: 0, translated: 0, allocated: 0, unmatched: 0 },
    seen: [], // unique {from,to} pairs translated (capped)
    seenSet: null,
    observed: [], // unique strings seen by the hooks, matched or not (capped)
    observedSet: null,
    strings: null,
    regexs: null,
    memory: null,
    exports: null
  };
  window.__pvzfEn = api;

  api.ready = new Promise(function (resolve) {
    var pending = 3;
    function done() {
      pending -= 1;
      if (pending <= 0) {
        api.loaded = true;
        resolve(api);
      }
    }
    function fail(kind) {
      return function (err) {
        api.errors.push(kind + ': ' + (err && err.message ? err.message : String(err)));
        done();
      };
    }
    fetch('translation/en-strings.json', { cache: 'force-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { api.strings = d; done(); })
      .catch(fail('strings'));
    fetch('translation/en-regexs.json', { cache: 'force-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        api.regexRaw = d;
        // compile .NET regex patterns for JS
        var list = [];
        var keys = Object.keys(d);
        for (var i = 0; i < keys.length; i++) {
          var pat = keys[i];
          var rep = d[pat];
          if (typeof rep !== 'string' || pat.indexOf('---') === 0) continue;
          var jsPat = pat;
          var flags = 's';
          var m = /^\(\?([imnsx-]+)\)/.exec(jsPat);
          if (m) {
            if (m[1].indexOf('i') !== -1) flags += 'i';
            jsPat = jsPat.slice(m[0].length);
          }
          jsPat = jsPat.replace(/\\A/g, '^').replace(/\\z/g, '$');
          try {
            list.push([new RegExp(jsPat, flags), rep]);
          } catch (e) {
            api.errors.push('regex: ' + pat + ' :: ' + e.message);
          }
        }
        api.regexs = list;
        api.regexKeys = keys;
        done();
      })
      .catch(fail('regexs'));
    loadTextures().then(done, fail('textures'));
  });

  // ---- texture replacement -------------------------------------------------
  // Menu art with baked-in Chinese text is replaced at texImage2D upload time.
  // The manifest hashes come from the original Texture2D data, so only the
  // exact textures listed are touched.
  var texManifest = new Map(); // RGBA key -> {w,h,pixels,name}
  var compManifest = new Map(); // compressed key -> {w,h,pixels,name}
  var texRedirect = new Map(); // original WebGLTexture -> replacement WebGLTexture
  var compDims = new Set();
  api.textureStats = { uploads: 0, matched: 0, replaced: 0, names: [], compressed: [] };

  function fnv1a32(u8) {
    var h = 0x811c9dc5;
    for (var i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return h >>> 0;
  }

  function sampleHash(u8) {
    var len = u8.length;
    var h = 0x811c9dc5;
    var n = Math.min(len, 65536);
    for (var i = 0; i < n; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    for (var j = Math.max(0, len - 65536); j < len; j++) { h ^= u8[j]; h = Math.imul(h, 0x01000193) >>> 0; }
    h ^= len;
    return h >>> 0;
  }

  function loadImagePixels(url, w, h, flipY) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      return r.blob();
    }).then(function (blob) {
      return createImageBitmap(blob);
    }).then(function (bmp) {
      var c = document.createElement('canvas');
      c.width = w; c.height = h;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, w, h);
      if (bmp.close) bmp.close();
      var img = ctx.getImageData(0, 0, w, h);
      var src = new Uint8Array(img.data.buffer);
      if (!flipY) return src;
      var out = new Uint8Array(src.length);
      var row = w * 4;
      for (var y = 0; y < h; y++) {
        out.set(src.subarray(y * row, (y + 1) * row), (h - 1 - y) * row);
      }
      return out;
    });
  }

  function loadTextures() {
    return fetch('translation/en-textures.json', { cache: 'force-cache' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (man) {
        var list = (man && man.textures) || [];
        return Promise.all(list.map(function (e) {
          return loadImagePixels('translation/' + e.file, e.w, e.h, e.flipY !== false).then(function (pixels) {
            var rec = { w: e.w, h: e.h, pixels: pixels, name: e.name };
            if (e.format === 10 || e.format === 12) {
              compManifest.set(e.w + 'x' + e.h + ':' + e.fnv1a, rec);
              compDims.add(e.w + 'x' + e.h);
            } else {
              texManifest.set(e.w + 'x' + e.h + ':' + e.sample, rec);
            }
            api.texCount = texManifest.size + compManifest.size;
          }).catch(function (err) {
            api.errors.push('texture ' + e.name + ': ' + (err && err.message ? err.message : String(err)));
          });
        }));
      });
  }

  function maybeReplaceTexture(args, dataIndex, fmtIndex, width, height) {
    if (!texManifest.size) return args;
    // Emscripten WebGL2 uploads: (target, level, ..., w, h, ..., format, type, HEAP_VIEW, srcOffset)
    if (args[fmtIndex] !== 0x1908 || args[fmtIndex + 1] !== 0x1401) return args; // RGBA8 / UNSIGNED_BYTE
    var pix = args[dataIndex];
    if (!pix || pix.buffer === undefined) return args;
    var srcOff = (args.length > dataIndex + 1 && typeof args[dataIndex + 1] === 'number') ? args[dataIndex + 1] : 0;
    var expected = width * height * 4;
    var base = pix.byteOffset + srcOff;
    if (base + expected > pix.buffer.byteLength) return args;
    var u8;
    try { u8 = new Uint8Array(pix.buffer, base, expected); } catch (e) { return args; }
    var key = width + 'x' + height + ':' + sampleHash(u8);
    var rep = texManifest.get(key);
    if (!rep) return args;
    api.textureStats.matched++;
    api.textureStats.names.push(rep.name);
    var out = Array.prototype.slice.call(args);
    out[dataIndex] = rep.pixels;
    if (out.length > dataIndex + 1) out[dataIndex + 1] = 0;
    api.textureStats.replaced++;
    return out;
  }

  function installTextureHook() {
    if (typeof WebGL2RenderingContext === 'undefined') return;
    var proto = WebGL2RenderingContext.prototype;
    if (proto.__pvzfTexWrapped) return;
    proto.__pvzfTexWrapped = true;
    var origTex = proto.texImage2D;
    proto.texImage2D = function () {
      var a = arguments;
      try {
        if ((a.length === 9 || a.length === 10) && a[0] === 0x0DE1 && typeof a[2] === 'number') { // TEXTURE_2D pixel upload
          api.textureStats.uploads++;
          a = maybeReplaceTexture(a, 8, 6, a[3], a[4]);
        }
      } catch (e) { api.errors.push('texImage2D: ' + e.message); }
      return origTex.apply(this, a);
    };
    var origSub = proto.texSubImage2D;
    proto.texSubImage2D = function () {
      var a = arguments;
      try {
        if ((a.length === 9 || a.length === 10) && a[0] === 0x0DE1 && typeof a[6] === 'number') {
          api.textureStats.uploads++;
          a = maybeReplaceTexture(a, 8, 6, a[4], a[5]);
        }
      } catch (e) { api.errors.push('texSubImage2D: ' + e.message); }
      return origSub.apply(this, a);
    };

    // Compressed (DXT) textures such as the main-menu logo cannot be re-encoded
    // in the browser, so we upload the English RGBA art into a private texture
    // and transparently redirect bindTexture() to it.
    var origBind = proto.bindTexture;
    var origDelete = proto.deleteTexture;
    var origComp = proto.compressedTexImage2D;
    proto.compressedTexImage2D = function () {
      var a = arguments;
      try {
        if (a.length === 9 && a[0] === 0x0DE1 && a[6] && a[6].buffer !== undefined) {
          api.textureStats.uploads++;
          var w = a[3], h = a[4];
          if (!compDims.has(w + 'x' + h)) { return origComp.apply(this, a); }
          var off = (typeof a[7] === 'number') ? a[7] : 0;
          var size = (typeof a[8] === 'number') ? a[8] : a[6].byteLength;
          var base = a[6].byteOffset + off;
          if (base + size <= a[6].buffer.byteLength) {
            var u8 = new Uint8Array(a[6].buffer, base, size);
            var rep = compManifest.get(w + 'x' + h + ':' + fnv1a32(u8));
            if (rep) {
              var prev = this.getParameter(0x8069); // TEXTURE_BINDING_2D
              var repTex = this.createTexture();
              origBind.call(this, 0x0DE1, repTex);
              origTex.call(this, 0x0DE1, 0, 0x1908, w, h, 0, 0x1908, 0x1401, rep.pixels);
              this.texParameteri(0x0DE1, 0x2801, 0x2601); // MIN_FILTER LINEAR
              this.texParameteri(0x0DE1, 0x2800, 0x2601); // MAG_FILTER LINEAR
              this.texParameteri(0x0DE1, 0x2802, 0x33071); // WRAP_S CLAMP
              this.texParameteri(0x0DE1, 0x2803, 0x33071); // WRAP_T CLAMP
              origBind.call(this, 0x0DE1, prev);
              if (prev) texRedirect.set(prev, repTex);
              api.textureStats.matched++;
              api.textureStats.replaced++;
              api.textureStats.names.push(rep.name);
              api.textureStats.compressed.push(rep.name);
            }
          }
        }
      } catch (e) { api.errors.push('compressedTexImage2D: ' + e.message); }
      return origComp.apply(this, a);
    };
    proto.bindTexture = function (target, texture) {
      if (target === 0x0DE1 && texture && texRedirect.has(texture)) {
        texture = texRedirect.get(texture);
      }
      return origBind.call(this, target, texture);
    };
    proto.deleteTexture = function (texture) {
      if (texture && texRedirect.has(texture)) {
        var rep = texRedirect.get(texture);
        texRedirect.delete(texture);
        try { origDelete.call(this, rep); } catch (e) {}
      }
      return origDelete.call(this, texture);
    };
  }
  installTextureHook();

  var decoder = new TextDecoder('utf-16le');
  var seenSet = new Set();
  api.seenSet = seenSet;
  var observedSet = new Set();
  api.observedSet = observedSet;

  function rememberObserved(from, to, matched) {
    if (api.observed.length >= 600 || observedSet.has(from)) return;
    observedSet.add(from);
    api.observed.push({ from: from, to: to, matched: matched });
  }

  function remember(from, to) {
    if (api.seen.length >= 4000) return;
    var key = from + '\u0000' + to;
    if (seenSet.has(key)) return;
    seenSet.add(key);
    api.seen.push({ from: from, to: to });
  }

  function fmt(template, groups) {
    var out = '';
    for (var i = 0; i < template.length; i++) {
      var ch = template[i];
      if (ch === '{') {
        if (template[i + 1] === '{') { out += '{'; i++; continue; }
        var end = template.indexOf('}', i + 1);
        if (end !== -1) {
          var idx = template.slice(i + 1, end);
          if (/^\d+$/.test(idx)) {
            var gi = parseInt(idx, 10);
            out += (gi >= 0 && gi < groups.length) ? groups[gi] : '';
            i = end;
            continue;
          }
        }
      } else if (ch === '}') {
        if (template[i + 1] === '}') { out += '}'; i++; continue; }
      }
      out += ch;
    }
    return out;
  }

  function exactLookup(text) {
    if (api.strings && Object.prototype.hasOwnProperty.call(api.strings, text)) {
      return api.strings[text];
    }
    return null;
  }

  function stripRichText(s) {
    if (!s || s.indexOf('<') === -1) return s;
    return s.replace(/<\/?(?:size|color|b|i|u|s|sub|sup|font|material|mark|gradient)(?:=[^>]*)?>/gi, '');
  }

  function translateTextCore(text) {
    if (!text) return text;
    if (!api.loaded) return text;
    var hasCJK = /[\u4e00-\u9fff]/.test(text);
    if (!hasCJK && text.indexOf('_') === -1) return text;
    var exact = exactLookup(text);
    if (exact !== null) return exact;
    if (api.regexs) {
      for (var i = 0; i < api.regexs.length; i++) {
        var re = api.regexs[i][0];
        var m;
        try { m = re.exec(text); } catch (e) { continue; }
        if (!m) continue;
        var groups = [];
        for (var g = 1; g < m.length; g++) {
          var val = m[g] === undefined ? '' : m[g];
          var sub = exactLookup(val);
          groups.push(sub !== null ? sub : val);
        }
        try {
          return fmt(api.regexs[i][1], groups);
        } catch (e) {
          api.errors.push('format: ' + e.message);
          return text;
        }
      }
    }
    return text;
  }

  function translateText(text, plain) {
    var tr = translateTextCore(text);
    if (plain) tr = stripRichText(tr);
    return tr;
  }
  api.translateText = translateText;

  function getViews() {
    var buf = api.memory.buffer;
    return {
      u8: new Uint8Array(buf),
      i32: new Int32Array(buf),
      u16: new Uint16Array(buf)
    };
  }

  function readStringPtr(ptr) {
    if (!ptr) return null;
    try {
      var v = getViews();
      var byteOff = ptr >>> 0;
      if (byteOff + 12 > v.u8.length) return null;
      var len = v.i32[(byteOff + 8) >> 2];
      if (len < 0 || len > 2000000) return null;
      var start = byteOff + 12;
      var end = start + len * 2;
      if (end > v.u8.length) return null;
      var text = decoder.decode(v.u8.subarray(start, end));
      return { text: text, klass: v.i32[byteOff >> 2] };
    } catch (e) {
      api.errors.push('readString: ' + e.message);
      return null;
    }
  }

  var allocCache = new Map();

  function allocString(jsText, klass) {
    var key = jsText;
    var cached = allocCache.get(key);
    if (cached) return cached;
    try {
      var len = jsText.length;
      var bytes = 12 + (len + 1) * 2;
      var ptr = api.exports.malloc(bytes) >>> 0;
      if (!ptr) return 0;
      var v = getViews();
      v.i32[ptr >> 2] = klass;
      v.i32[(ptr + 4) >> 2] = 0;
      v.i32[(ptr + 8) >> 2] = len;
      var charBase = (ptr + 12) >> 1;
      for (var i = 0; i < len; i++) {
        v.u16[charBase + i] = jsText.charCodeAt(i);
      }
      v.u16[charBase + len] = 0;
      api.stats.allocated++;
      allocCache.set(key, ptr);
      return ptr;
    } catch (e) {
      api.errors.push('allocString: ' + e.message);
      return 0;
    }
  }

  function translatePtr(ptr, plain) {
    var info = readStringPtr(ptr);
    if (!info) return ptr;
    var tr = translateText(info.text, plain);
    rememberObserved(info.text, tr, tr !== info.text);
    if (tr === info.text) {
      api.stats.unmatched++;
      return ptr;
    }
    var np = allocString(tr, info.klass);
    if (!np) return ptr;
    api.stats.translated++;
    remember(info.text, tr);
    return np;
  }

  function translateThis(that, fieldOffset, plain) {
    if (!that) return;
    try {
      var v0 = getViews();
      var off = (that + (fieldOffset || TMP_TEXT_FIELD_OFFSET)) >>> 0;
      if (off + 4 > v0.u8.length) return;
      var oldPtr = v0.i32[off >> 2];
      if (!oldPtr) return;
      var info = readStringPtr(oldPtr);
      if (!info) return;
      var tr = translateText(info.text, plain);
      rememberObserved(info.text, tr, tr !== info.text);
      if (tr === info.text) { api.stats.unmatched++; return; }
      var np = allocString(tr, info.klass);
      if (!np) return;
      var v1 = getViews();
      v1.i32[off >> 2] = np;
      api.stats.translated++;
      remember(info.text, tr);
    } catch (e) {
      api.errors.push('translateThis: ' + e.message);
    }
  }

  function wrapImports(imports) {
    if (!imports) return;
    var containers = [imports.env, imports.wasi_snapshot_preview1];
    for (var i = 0; i < containers.length; i++) {
      var env = containers[i];
      if (!env || env.__pvzfWrapped) continue;
      var orig = env.invoke_ii;
      if (typeof orig !== 'function') continue;
      env.invoke_ii = function (funcIndex, arg) {
        if (funcIndex === MAGIC_STR) {
          api.stats.stringCalls++;
          return translatePtr(arg, false);
        }
        if (funcIndex === MAGIC_STR_TEXT) {
          api.stats.plainStringCalls++;
          return translatePtr(arg, true);
        }
        if (funcIndex === MAGIC_THIS) {
          api.stats.thisCalls++;
          translateThis(arg, TMP_TEXT_FIELD_OFFSET, false);
          return 0;
        }
        if (funcIndex === MAGIC_THIS_TEXT) {
          api.stats.thisCalls++;
          translateThis(arg, LEGACY_TEXT_FIELD_OFFSET, true);
          return 0;
        }
        return orig(funcIndex, arg);
      };
      env.__pvzfWrapped = true;
    }
  }

  function attachInstance(instance) {
    if (!instance || !instance.exports) return instance;
    api.exports = instance.exports;
    api.memory = instance.exports.memory;
    return instance;
  }

  if (typeof WebAssembly !== 'undefined') {
    var origInstantiate = WebAssembly.instantiate;
    WebAssembly.instantiate = function (source, imports) {
      wrapImports(imports);
      var res = origInstantiate.apply(this, arguments);
      if (res && typeof res.then === 'function') {
        return res.then(function (r) {
          if (r && r.instance) { attachInstance(r.instance); return r; }
          return attachInstance(r);
        });
      }
      return res;
    };
    if (typeof WebAssembly.instantiateStreaming === 'function') {
      var origStreaming = WebAssembly.instantiateStreaming;
      WebAssembly.instantiateStreaming = function (source, imports) {
        wrapImports(imports);
        var res = origStreaming.apply(this, arguments);
        if (res && typeof res.then === 'function') {
          return res.then(function (r) {
            if (r && r.instance) { attachInstance(r.instance); return r; }
            return attachInstance(r);
          });
        }
        return res;
      };
    }
  }
})();
