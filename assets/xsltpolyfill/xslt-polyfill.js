/*!
 * xslt-polyfill-saxonjs 0.1.0
 *
 * XSLT polyfill for browsers that have removed native XSLT (Chromium 158+),
 * built on SaxonJS 3 (beta), which compiles XSLT 1.0/2.0/3.0 in the browser.
 *
 *   1. In an XML document, applies the <?xml-stylesheet type="text/xsl"?>
 *      processing instruction and replaces the document with the result.
 *   2. Provides window.XSLTProcessor when the browser lacks it.
 *
 * Usage in an XML document (keep the PI so native browsers keep working):
 *
 *   <?xml-stylesheet href="style.xsl" type="text/xsl"?>
 *   <root>
 *     <script xmlns="http://www.w3.org/1999/xhtml" src="xslt-polyfill.js"></script>
 *     ...
 *
 * SaxonJS3.js (the full build with the compiler) is loaded from next to this
 * script unless window.SaxonJS already exists or data-saxonjs="..." is set.
 *
 * Options: data-* attributes on the <script> element, or window.xsltPolyfillOptions:
 *   saxonjs    URL of SaxonJS3.js                                   (default: ./SaxonJS3.js)
 *   auto       apply the xml-stylesheet PI automatically            (default: true)
 *   source     "dom" = transform the parsed document,
 *              "fetch" = re-fetch the original XML bytes             (default: "dom")
 *   processor  install XSLTProcessor: "if-needed" | "always" | "never" (default: "if-needed")
 *   compat     patch createElement/innerHTML/insertAdjacentHTML so legacy
 *              scripts work in the (still XML) document             (default: true)
 *   hide       hide the raw XML while transforming                  (default: true)
 *   quiet      suppress console logging                             (default: false)
 *
 * This file: MIT License. SaxonJS is licensed separately by Saxonica (LICENSE-SaxonJS.txt).
 */
(function (global) {
  'use strict';

  if (typeof document === 'undefined' || typeof global === 'undefined') { return; }
  if (global.xsltPolyfill && global.xsltPolyfill.installed) { return; }

  var VERSION = '0.1.0';
  var XHTML_NS = 'http://www.w3.org/1999/xhtml';
  var XSL_NS = 'http://www.w3.org/1999/XSL/Transform';
  var TRANSFORMIIX_NS = 'http://www.mozilla.org/TransforMiix';
  // Types Blink accepted on <?xml-stylesheet?> as XSLT, plus the IANA one.
  var XSLT_PI_TYPES = ['text/xsl', 'text/xslt', 'application/xslt+xml', 'text/xml', 'application/xml',
    'application/xhtml+xml', 'application/rss+xml', 'application/atom+xml'];

  var currentScript = document.currentScript || null;
  var scriptURL = currentScript && currentScript.src ? currentScript.src : null;

  // ---------------------------------------------------------------- options

  function readDataOptions(el) {
    var o = {};
    if (!el || !el.getAttribute) { return o; }
    var map = { saxonjs: 'data-saxonjs', auto: 'data-auto', source: 'data-source', processor: 'data-processor',
      compat: 'data-compat', hide: 'data-hide', quiet: 'data-quiet' };
    Object.keys(map).forEach(function (k) {
      if (el.hasAttribute(map[k])) { o[k] = el.getAttribute(map[k]); }
    });
    return o;
  }

  function bool(v, dflt) {
    if (v === undefined || v === null) { return dflt; }
    if (typeof v === 'boolean') { return v; }
    v = String(v).trim().toLowerCase();
    if (v === '' || v === 'true' || v === 'yes' || v === '1') { return true; }
    if (v === 'false' || v === 'no' || v === '0') { return false; }
    return dflt;
  }

  var raw = Object.assign({}, global.xsltPolyfillOptions || {}, readDataOptions(currentScript));
  var options = {
    saxonjs: raw.saxonjs || null,
    auto: bool(raw.auto, true),
    source: (raw.source || 'dom').toLowerCase() === 'fetch' ? 'fetch' : 'dom',
    processor: (raw.processor || 'if-needed').toLowerCase(),
    compat: bool(raw.compat, true),
    hide: bool(raw.hide, true),
    quiet: bool(raw.quiet, false)
  };

  function log() { if (!options.quiet && global.console) { console.log.apply(console, ['[xslt-polyfill]'].concat(toArray(arguments))); } }
  function warn() { if (!options.quiet && global.console) { console.warn.apply(console, ['[xslt-polyfill]'].concat(toArray(arguments))); } }
  function error() { if (global.console) { console.error.apply(console, ['[xslt-polyfill]'].concat(toArray(arguments))); } }

  function toArray(list) { return Array.prototype.slice.call(list || []); }

  // ---------------------------------------------------------------- SaxonJS loading

  var saxonURL = null;
  var saxonPromise = null;

  function haveSaxon() { return !!(global.SaxonJS && global.SaxonJS.XPath && global.SaxonJS.XPath.evaluate); }

  function ready() {
    if (saxonPromise) { return saxonPromise; }
    if (haveSaxon()) { saxonPromise = Promise.resolve(global.SaxonJS); return saxonPromise; }
    saxonURL = options.saxonjs
      ? new URL(options.saxonjs, document.baseURI).href
      : (scriptURL ? new URL('SaxonJS3.js', scriptURL).href : new URL('SaxonJS3.js', document.baseURI).href);
    saxonPromise = new Promise(function (resolve, reject) {
      var s = document.createElementNS(XHTML_NS, 'script');
      s.setAttribute('src', saxonURL);
      s.setAttribute('data-xslt-polyfill', 'saxonjs');
      s.async = true;
      s.addEventListener('load', function () {
        if (s.parentNode) { s.parentNode.removeChild(s); } // keep the source tree clean
        if (haveSaxon()) {
          log('SaxonJS ' + global.SaxonJS.getProcessorInfo().productVersion + ' loaded');
          resolve(global.SaxonJS);
        } else {
          reject(new Error('SaxonJS global not defined after loading ' + saxonURL));
        }
      });
      s.addEventListener('error', function () {
        if (s.parentNode) { s.parentNode.removeChild(s); }
        reject(new Error('Could not load SaxonJS from ' + saxonURL));
      });
      (document.head || document.documentElement || document).appendChild(s);
    });
    return saxonPromise;
  }

  function requireSaxon() {
    if (!haveSaxon()) { throw new Error('SaxonJS is not loaded yet; await xsltPolyfill.ready() first'); }
    return global.SaxonJS;
  }

  // ---------------------------------------------------------------- XML helpers

  function parseError(doc) {
    if (!doc || doc.nodeType !== 9) { return null; }
    var el = doc.getElementsByTagNameNS(XHTML_NS, 'parsererror')[0] ||
      doc.getElementsByTagNameNS('http://www.mozilla.org/newlayout/xml/parsererror.xml', 'parsererror')[0];
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : null;
  }

  function parseString(text, mime) { return new DOMParser().parseFromString(text, mime); }

  // XHR with responseType "document" lets the browser honour the XML encoding declaration.
  function fetchXML(url) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.responseType = 'document';
      xhr.overrideMimeType('application/xml');
      xhr.onload = function () {
        var ok = (xhr.status >= 200 && xhr.status < 300) || (xhr.status === 0 && xhr.response);
        if (!ok) { reject(new Error('HTTP ' + xhr.status + ' fetching ' + url)); return; }
        var doc = xhr.response;
        if (!doc) { reject(new Error('Not well-formed XML: ' + url)); return; }
        var pe = parseError(doc);
        if (pe) { reject(new Error('XML parse error in ' + url + ': ' + pe)); return; }
        resolve(doc);
      };
      xhr.onerror = function () { reject(new Error('Network error fetching ' + url)); };
      xhr.send();
    });
  }

  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#[0-9]+|lt|gt|amp|quot|apos);/gi, function (m, e) {
      if (e[0] === '#') { return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)); }
      return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()];
    });
  }

  function parsePseudoAttributes(data) {
    var out = {}, m, re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    while ((m = re.exec(data))) { out[m[1]] = decodeEntities(m[2] !== undefined ? m[2] : m[3]); }
    return out;
  }

  // First applicable xml-stylesheet PI in the prolog, like the native implementation.
  function findStylesheetPI(doc) {
    for (var n = doc.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1) { break; }
      if (n.nodeType !== 7 || n.target !== 'xml-stylesheet') { continue; }
      var pa = parsePseudoAttributes(n.data);
      if (!pa.href) { continue; }
      var type = (pa.type || '').trim().toLowerCase();
      if (XSLT_PI_TYPES.indexOf(type) === -1) { continue; }
      if ((pa.alternate || '').trim().toLowerCase() === 'yes') { continue; }
      return pa;
    }
    return null;
  }

  // ---------------------------------------------------------------- output method

  function stylesheetRoot(node) {
    var root = node.nodeType === 9 ? node.documentElement : node;
    return root && root.namespaceURI === XSL_NS ? root : null;
  }

  function declaredOutputMethod(node) {
    var root = stylesheetRoot(node), method = null;
    if (!root) { return null; }
    for (var c = root.firstElementChild; c; c = c.nextElementSibling) {
      if (c.namespaceURI === XSL_NS && c.localName === 'output' && c.hasAttribute('method')) {
        method = c.getAttribute('method').trim();
      }
    }
    return method || null;
  }

  function moduleHrefs(node, baseURI) {
    var root = stylesheetRoot(node), hrefs = [];
    if (!root) { return hrefs; }
    for (var c = root.firstElementChild; c; c = c.nextElementSibling) {
      if (c.namespaceURI === XSL_NS && (c.localName === 'import' || c.localName === 'include') && c.hasAttribute('href')) {
        try { hrefs.push(new URL(c.getAttribute('href'), baseURI).href); } catch (e) { /* Saxon will report it */ }
      }
    }
    return hrefs;
  }

  // Looks in the principal stylesheet, then (asynchronously) in included/imported modules.
  function resolveOutputMethod(node, baseURI, seen, depth) {
    var m = declaredOutputMethod(node);
    if (m) { return Promise.resolve(m); }
    if (depth > 8) { return Promise.resolve(null); }
    var hrefs = moduleHrefs(node, baseURI).filter(function (h) { return !seen.has(h); });
    return hrefs.reduce(function (p, href) {
      return p.then(function (found) {
        if (found) { return found; }
        seen.add(href);
        return fetchXML(href).then(function (d) { return resolveOutputMethod(d, href, seen, depth + 1); }, function () { return null; });
      });
    }, Promise.resolve(null));
  }

  // The XSLT default: html when the result starts with an <html> element, else xml.
  function sniffMethod(serialized) {
    return /^\s*(?:<!DOCTYPE\s+html[\s>]|<html[\s>])/i.test(serialized) ? 'html' : 'xml';
  }

  function normalizeMethod(m) {
    m = (m || 'xml').toLowerCase();
    if (m.indexOf(':') !== -1) { return 'xml'; } // extension methods: treat as xml
    return m === 'html' || m === 'xhtml' || m === 'text' || m === 'json' || m === 'adaptive' ? m : 'xml';
  }

  // ---------------------------------------------------------------- the transform

  function paramValue(v) {
    if (v === undefined || v === null) { return ''; }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { return v; }
    if (typeof v.nodeType === 'number') { return v; }
    if (Array.isArray(v)) { return v; }
    return String(v);
  }

  // Synchronous: SaxonJS fn:transform() compiles the stylesheet and runs it; imports,
  // includes and document() are fetched with synchronous XHR by SaxonJS itself.
  function runTransform(o) {
    var SaxonJS = requireSaxon();
    var xp = { ss: o.stylesheetNode, src: o.sourceNode };
    var expr = "transform(map{'stylesheet-node': $ss, 'source-node': $src, 'delivery-format': 'serialized'";
    if (o.stylesheetBaseURI) { xp.ssbase = o.stylesheetBaseURI; expr += ", 'stylesheet-base-uri': $ssbase"; }
    if (o.initialMode) { xp.mode = o.initialMode; expr += ", 'initial-mode': QName('', $mode)"; }
    var params = o.params || [];
    if (params.length) {
      var parts = params.map(function (p, i) {
        xp['pn' + i] = p.namespaceURI || '';
        xp['pl' + i] = p.localName;
        xp['pv' + i] = paramValue(p.value);
        return 'QName($pn' + i + ', $pl' + i + '): $pv' + i;
      });
      expr += ", 'stylesheet-params': map{" + parts.join(', ') + '}';
    }
    // The principal result is normally under 'output'; fall back to the first entry otherwise.
    expr = 'let $r := ' + expr + "}) return if (map:contains($r, 'output')) then $r?output else (for $k in map:keys($r) return $r($k))[1]";
    var out = SaxonJS.XPath.evaluate(expr, null, { params: xp });
    return out === null || out === undefined ? '' : String(out);
  }

  // Parse serialized output into a Document using the browser's own parsers, so that
  // HTML output lands in the XHTML namespace and renders.
  function parseOutput(serialized, method) {
    method = normalizeMethod(method);
    if (method === 'text' || method === 'json' || method === 'adaptive') {
      var hd = document.implementation.createHTMLDocument('');
      var pre = hd.createElement('pre');
      pre.textContent = serialized;
      hd.body.appendChild(pre);
      return { doc: hd, method: 'text' };
    }
    if (method === 'html') { return { doc: parseString(serialized, 'text/html'), method: method }; }
    var xd = parseString(serialized, 'application/xml');
    var pe = parseError(xd);
    if (pe || !xd.documentElement) {
      warn('Result is not well-formed XML (' + (pe || 'empty') + '); parsing it as HTML instead');
      return { doc: parseString(serialized, 'text/html'), method: 'html' };
    }
    return { doc: xd, method: method };
  }

  // ---------------------------------------------------------------- document replacement

  var scriptTypeRE = /^(?:text\/(?:javascript|ecmascript|jscript|livescript|x-javascript|x-ecmascript|javascript1\.[0-5])|application\/(?:javascript|ecmascript|x-javascript|x-ecmascript))$/;

  function isOwnScript(src) {
    if (!src) { return false; }
    var abs;
    try { abs = new URL(src, document.baseURI).href; } catch (e) { return false; }
    return abs === scriptURL || abs === saxonURL;
  }

  function cloneScript(old) {
    var s = document.createElementNS(XHTML_NS, 'script');
    toArray(old.attributes).forEach(function (a) { s.setAttributeNS(a.namespaceURI, a.name, a.value); });
    s.textContent = old.textContent;
    return s;
  }

  function insertScript(old, wait) {
    var s = cloneScript(old);
    var done = wait ? new Promise(function (resolve) {
      s.addEventListener('load', function () { resolve(); });
      s.addEventListener('error', function () { resolve(); });
    }) : Promise.resolve();
    if (old.hasAttribute('src')) { s.async = false; }
    old.parentNode.replaceChild(s, old);
    return done;
  }

  // Scripts parsed by DOMParser are inert ("already started"); recreate them in document
  // order, blocking on external classic scripts like a parser would. defer/module scripts
  // run after the others, async ones whenever they load.
  function activateScripts(root) {
    var scripts = toArray(root.getElementsByTagNameNS(XHTML_NS, 'script'));
    var deferred = [];
    return scripts.reduce(function (p, old) {
      return p.then(function () {
        if (!old.parentNode) { return; }
        var src = old.getAttribute('src');
        if (isOwnScript(src)) { return; } // the polyfill and SaxonJS are already running
        var type = (old.getAttribute('type') || '').trim().toLowerCase();
        var isModule = type === 'module';
        if (type && !isModule && type !== 'importmap' && !scriptTypeRE.test(type)) { return; } // data block
        var external = !!src;
        var isAsync = old.hasAttribute('async');
        var isDefer = old.hasAttribute('defer') || isModule;
        if (external && !isAsync && isDefer) { deferred.push(old); return; }
        return insertScript(old, external && !isAsync);
      });
    }, Promise.resolve()).then(function () {
      return deferred.reduce(function (p, old) { return p.then(function () { return insertScript(old, true); }); }, Promise.resolve());
    });
  }

  function stripNoscript(root) {
    // With scripting on, noscript content is never rendered; DOMParser parsed it as real elements.
    toArray(root.getElementsByTagNameNS(XHTML_NS, 'noscript')).forEach(function (n) { if (n.parentNode) { n.parentNode.removeChild(n); } });
  }

  var realDCL = document.readyState !== 'loading';
  var realLoad = document.readyState === 'complete';
  document.addEventListener('DOMContentLoaded', function () { realDCL = true; }, { once: true });
  global.addEventListener('load', function () { realLoad = true; }, { once: true });

  function fireLifecycleEvents() {
    // Scripts in the result registered their listeners after the real events fired.
    if (realDCL) { document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true })); }
    if (realLoad) { global.dispatchEvent(new Event('load')); }
  }

  var compatInstalled = false;
  function installCompat() {
    if (compatInstalled || !options.compat) { return; }
    compatInstalled = true;
    // The document stays an XML document. Make the usual HTML DOM idioms work in it.
    var inert = document.implementation.createHTMLDocument('');
    var nativeCreateElement = document.createElement;
    document.createElement = function (name, opts) {
      if (typeof name !== 'string') { return nativeCreateElement.apply(document, arguments); }
      return document.createElementNS(XHTML_NS, name.toLowerCase(), opts);
    };
    function htmlFragment(ctxEl, html) {
      var ctx = inert.createElement(ctxEl.namespaceURI === XHTML_NS ? ctxEl.localName : 'div');
      ctx.innerHTML = String(html);
      var frag = document.createDocumentFragment();
      while (ctx.firstChild) { frag.appendChild(document.importNode(ctx.firstChild, true)); ctx.removeChild(ctx.firstChild); }
      return frag;
    }
    var innerDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (innerDesc && innerDesc.set) {
      Object.defineProperty(Element.prototype, 'innerHTML', {
        configurable: true, enumerable: innerDesc.enumerable,
        get: innerDesc.get,
        set: function (v) {
          if (this.ownerDocument !== document) { return innerDesc.set.call(this, v); }
          try { return innerDesc.set.call(this, v); } catch (e) {
            var frag = htmlFragment(this, v);
            while (this.firstChild) { this.removeChild(this.firstChild); }
            this.appendChild(frag);
          }
        }
      });
    }
    var nativeIAH = Element.prototype.insertAdjacentHTML;
    if (nativeIAH) {
      Element.prototype.insertAdjacentHTML = function (position, html) {
        if (this.ownerDocument !== document) { return nativeIAH.call(this, position, html); }
        try { return nativeIAH.call(this, position, html); } catch (e) {
          var frag = htmlFragment(this, html), p = String(position).toLowerCase();
          if (p === 'beforebegin') { this.parentNode.insertBefore(frag, this); }
          else if (p === 'afterbegin') { this.insertBefore(frag, this.firstChild); }
          else if (p === 'beforeend') { this.appendChild(frag); }
          else if (p === 'afterend') { this.parentNode.insertBefore(frag, this.nextSibling); }
          else { throw e; }
        }
      };
    }
  }

  function replaceDocument(serialized, method) {
    var parsed = parseOutput(serialized, method);
    var newDoc = parsed.doc;
    if (!newDoc.documentElement) { throw new Error('Transformation produced no document element'); }
    toArray(document.childNodes).forEach(function (n) { document.removeChild(n); });
    if (newDoc.doctype) {
      var dt = newDoc.doctype;
      try { document.appendChild(document.importNode(dt, true)); }
      catch (e) { try { document.appendChild(document.implementation.createDocumentType(dt.name, dt.publicId, dt.systemId)); } catch (e2) { /* ignore */ } }
    }
    var root = document.importNode(newDoc.documentElement, true);
    stripNoscript(root);
    document.appendChild(root);
    installCompat();
    return activateScripts(root).then(fireLifecycleEvents);
  }

  // ---------------------------------------------------------------- auto transform of the PI

  function nativeXSLT() {
    try {
      var P = global.XSLTProcessor;
      return typeof P === 'function' && !P.polyfilled && !!new P();
    } catch (e) { return false; }
  }

  function hideDocument() {
    if (!options.hide || !document.documentElement) { return null; }
    var st = document.createElementNS(XHTML_NS, 'style');
    st.setAttribute('data-xslt-polyfill', 'hide');
    st.textContent = ':root{visibility:hidden}';
    document.documentElement.appendChild(st);
    return st;
  }

  function whenParsed() {
    if (document.readyState !== 'loading') { return Promise.resolve(); }
    return new Promise(function (resolve) { document.addEventListener('DOMContentLoaded', function () { resolve(); }, { once: true }); });
  }

  function showError(e) {
    error(e);
    global.xsltPolyfillLastError = e;
    try { document.dispatchEvent(new CustomEvent('xsltpolyfillerror', { detail: e })); } catch (x) { /* ignore */ }
    var root = document.documentElement;
    if (!root) { return; }
    var div = document.createElementNS(XHTML_NS, 'div');
    div.setAttribute('style', 'display:block;font:14px/1.4 system-ui,sans-serif;color:#7a1b1b;background:#fde8e8;border:1px solid #e0a5a5;padding:.75em 1em;margin:0 0 1em 0;white-space:pre-wrap');
    div.textContent = 'XSLT polyfill: the stylesheet could not be applied.\n' + (e && e.message ? e.message : String(e));
    root.insertBefore(div, root.firstChild);
  }

  var autoPromise = null;

  function transformDocument() {
    if (autoPromise) { return autoPromise; }
    autoPromise = (function () {
      if (!(global.XMLDocument && document instanceof global.XMLDocument)) { return Promise.resolve(false); }
      if (nativeXSLT()) { return Promise.resolve(false); } // the browser applies PIs itself
      var pi = findStylesheetPI(document);
      if (!pi) { return Promise.resolve(false); }
      var hideEl = hideDocument();
      var t0 = Date.now();
      return Promise.all([ready(), whenParsed()]).then(function () {
        var pe = parseError(document);
        if (pe) { throw new Error('The XML document is not well-formed: ' + pe); }
        var stylesheetP, ssBase;
        if (pi.href.charAt(0) === '#') {
          ssBase = document.URL;
          stylesheetP = Promise.resolve().then(function () {
            var id = decodeURIComponent(pi.href.slice(1));
            var el = document.getElementById(id) || document.querySelector('[id="' + id.replace(/"/g, '\\"') + '"]');
            if (!el) { throw new Error('Embedded stylesheet "' + pi.href + '" not found'); }
            return el;
          });
        } else {
          ssBase = new URL(pi.href, document.baseURI).href;
          stylesheetP = fetchXML(ssBase);
        }
        var sourceP = options.source === 'fetch' ? fetchXML(document.URL) : Promise.resolve(document);
        return Promise.all([stylesheetP, sourceP]).then(function (r) {
          var stylesheet = r[0], source = r[1];
          return resolveOutputMethod(stylesheet, ssBase, new Set([ssBase]), 0).then(function (method) {
            if (hideEl && hideEl.parentNode) { hideEl.parentNode.removeChild(hideEl); }
            var out = runTransform({ stylesheetNode: stylesheet, stylesheetBaseURI: ssBase, sourceNode: source });
            return replaceDocument(out, method || sniffMethod(out));
          });
        });
      }).then(function () {
        log('Applied ' + pi.href + ' in ' + (Date.now() - t0) + ' ms');
        return true;
      }, function (e) {
        if (hideEl && hideEl.parentNode) { hideEl.parentNode.removeChild(hideEl); }
        showError(e);
        return false;
      });
    })();
    return autoPromise;
  }

  // ---------------------------------------------------------------- XSLTProcessor

  function paramKey(ns, name) { return (ns || '') + '\u0000' + name; }

  function normalizeSource(source) {
    if (!source || typeof source.nodeType !== 'number') { throw new TypeError('source must be a Node'); }
    if (source.nodeType === 9) { return source; }
    // Like the native implementation: a non-document node becomes the root of a new document.
    var d = document.implementation.createDocument(null, null, null);
    if (source.nodeType === 11) {
      var els = toArray(source.childNodes).filter(function (n) { return n.nodeType === 1; });
      if (els.length !== 1) { throw new Error('A DocumentFragment source must contain exactly one element'); }
      d.appendChild(d.importNode(els[0], true));
    } else {
      d.appendChild(d.importNode(source, true));
    }
    return d;
  }

  function XSLTProcessorPolyfill() {
    if (!(this instanceof XSLTProcessorPolyfill)) { throw new TypeError("Constructor requires 'new'"); }
    this._stylesheet = null;
    this._params = new Map();
  }
  XSLTProcessorPolyfill.polyfilled = true;
  XSLTProcessorPolyfill.prototype = {
    constructor: XSLTProcessorPolyfill,
    importStylesheet: function (style) {
      if (!style || typeof style.nodeType !== 'number') { throw new TypeError('importStylesheet: parameter 1 is not a Node'); }
      this._stylesheet = style;
    },
    setParameter: function (namespaceURI, localName, value) {
      this._params.set(paramKey(namespaceURI, localName), { namespaceURI: namespaceURI || '', localName: String(localName), value: value });
    },
    getParameter: function (namespaceURI, localName) {
      var p = this._params.get(paramKey(namespaceURI, localName));
      return p ? p.value : null;
    },
    removeParameter: function (namespaceURI, localName) { this._params.delete(paramKey(namespaceURI, localName)); },
    clearParameters: function () { this._params.clear(); },
    reset: function () { this._stylesheet = null; this._params.clear(); },
    _run: function (source) {
      if (!this._stylesheet) { error('XSLTProcessor: no stylesheet imported'); return null; }
      try {
        var src = normalizeSource(source);
        var text = runTransform({
          stylesheetNode: this._stylesheet,
          stylesheetBaseURI: this._stylesheet.baseURI || document.baseURI,
          sourceNode: src,
          params: Array.from(this._params.values())
        });
        return { text: text, method: normalizeMethod(declaredOutputMethod(this._stylesheet) || sniffMethod(text)) };
      } catch (e) {
        error('XSLTProcessor transformation failed:', e);
        return null; // native implementations return null on failure
      }
    },
    transformToDocument: function (source) {
      var r = this._run(source);
      if (!r) { return null; }
      if (r.method === 'text') {
        var d = document.implementation.createDocument(TRANSFORMIIX_NS, 'transformiix:result', null);
        d.documentElement.textContent = r.text;
        return d;
      }
      return parseOutput(r.text, r.method).doc;
    },
    transformToFragment: function (source, output) {
      var r = this._run(source);
      if (!r) { return null; }
      output = output || document;
      var frag = output.createDocumentFragment();
      function importAll(nodes) { nodes.forEach(function (n) { frag.appendChild(output.importNode(n, true)); }); }
      function asHTML() {
        var hd = parseString(r.text, 'text/html');
        if (/^\s*(?:<!DOCTYPE[\s>]|<html[\s>])/i.test(r.text)) { importAll([hd.documentElement]); }
        else { importAll(toArray(hd.head.childNodes).concat(toArray(hd.body.childNodes))); }
      }
      if (r.method === 'text') { frag.appendChild(output.createTextNode(r.text)); return frag; }
      if (r.method === 'html') { asHTML(); return frag; }
      var body = r.text.replace(/^\s*<\?xml[^>]*\?>/, '').replace(/^\s*<!DOCTYPE[^\[>]*(\[[\s\S]*?\])?\s*>/i, '');
      var xd = parseString('<x>' + body + '</x>', 'application/xml');
      if (parseError(xd)) { asHTML(); } else { importAll(toArray(xd.documentElement.childNodes)); }
      return frag;
    }
  };

  function installProcessor() {
    if (options.processor === 'never') { return false; }
    if (options.processor !== 'always' && nativeXSLT()) { return false; }
    try {
      Object.defineProperty(global, 'XSLTProcessor', { value: XSLTProcessorPolyfill, writable: true, configurable: true });
    } catch (e) { global.XSLTProcessor = XSLTProcessorPolyfill; }
    return true;
  }

  // ---------------------------------------------------------------- public API

  // Promise-based convenience: transform({stylesheet, source, params, method}) -> serialized string | Document
  function transform(o) {
    o = o || {};
    return ready().then(function () {
      var ssP = typeof o.stylesheet === 'string' ? fetchXML(new URL(o.stylesheet, document.baseURI).href) : Promise.resolve(o.stylesheet);
      var srcP = typeof o.source === 'string' ? fetchXML(new URL(o.source, document.baseURI).href) : Promise.resolve(o.source);
      return Promise.all([ssP, srcP]);
    }).then(function (r) {
      var stylesheet = r[0], source = r[1];
      var params = Object.keys(o.params || {}).map(function (k) {
        var m = /^\{(.*)\}(.+)$/.exec(k); // Clark notation {ns}local, or plain local names
        return { namespaceURI: m ? m[1] : '', localName: m ? m[2] : k, value: o.params[k] };
      });
      var base = o.stylesheetBaseURI || (typeof o.stylesheet === 'string' ? new URL(o.stylesheet, document.baseURI).href : stylesheet.baseURI);
      var text = runTransform({ stylesheetNode: stylesheet, stylesheetBaseURI: base, sourceNode: normalizeSource(source), params: params, initialMode: o.initialMode });
      if (o.result === 'document') { return parseOutput(text, o.method || declaredOutputMethod(stylesheet) || sniffMethod(text)).doc; }
      return text;
    });
  }

  global.xsltPolyfill = {
    version: VERSION,
    installed: true,
    options: options,
    ready: ready,
    transform: transform,
    transformDocument: transformDocument,
    XSLTProcessor: XSLTProcessorPolyfill,
    processorInstalled: installProcessor()
  };

  if (options.auto) { transformDocument(); }

})(typeof window !== 'undefined' ? window : this);
