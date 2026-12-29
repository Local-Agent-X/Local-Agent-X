// ── A page as it stands, as one file that can be edited by hand ──
// Runs INSIDE the page being copied: an app in the Preview (injected with the
// frame bridge, src/server/ide-frame-bridge.ts) or the page a Browser pane view
// shows (run there by the desktop, desktop/src/browser-freeze-page.ts). The
// app's own page is never changed: what comes back is a copy of the document
// as it looks now, which the server saves as a mockup (src/routes/apps-hand-copy.ts).
//
// What the copy holds:
//   - every element as the page's scripts left it, with what a user typed or
//     ticked written into it;
//   - the rules of every stylesheet the page may read, in their order, as one
//     style tag, so the copy still answers to a narrower or wider window;
//   - pictures and other files those need, from the page's own origin only, as
//     data: addresses, until the room for them is used up.
// What it leaves out: scripts and what would run one, frames and players
// (each becomes an empty box of the same size), and files from another origin,
// which the copy could not load from where it is served anyway.
//
// The server does not trust any of this and cleans the copy again.
//
// Keep this file to comments + the single top-level function, with no
// closing-script-tag sequence: it is injected inside a script tag.

function __laxFreezePage() {
  // Room for the files taken in, so the copy stays under what a mockup may weigh
  // (MOCKUP_BYTES_MAX, src/app-runtime/mockup-document.ts).
  var limits = { bytes: 3 * 1024 * 1024, file: 1024 * 1024 };
  var left = limits.bytes;
  var asked = {};
  var skipped = { files: 0, frames: 0 };
  var REMOVED = 'script,noscript,style,link,base,template,meta[http-equiv]';
  var BOXED = /^(IFRAME|FRAME|OBJECT|EMBED|VIDEO|AUDIO)$/;
  var ADDRESS = /^(href|src|action|formaction|xlink:href|poster|data)$/i;
  var CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")]*))\s*\)/g;

  function absolute(address, base) {
    try { return new URL(address, base).href; } catch (e) { return ''; }
  }

  function asData(blob) {
    return new Promise(function(done) {
      var reader = new FileReader();
      reader.onload = function() { done(String(reader.result)); };
      reader.onerror = function() { done(''); };
      reader.readAsDataURL(blob);
    });
  }

  // One file of this page's own origin as a data: address; '' when it is from
  // elsewhere, too big, or there is no room left.
  function fileAt(address) {
    if (address.slice(0, 5) === 'data:') return Promise.resolve(address);
    if (Object.prototype.hasOwnProperty.call(asked, address)) return asked[address];
    var mine = false;
    try { mine = new URL(address).origin === location.origin; } catch (e) {}
    asked[address] = !mine ? Promise.resolve('') : fetch(address, { credentials: 'same-origin' })
      .then(function(r) { return r.ok ? r.blob() : null; })
      .then(function(blob) {
        var cost = blob ? Math.ceil(blob.size * 4 / 3) + 64 : 0;
        if (!blob || blob.size > limits.file || cost > left) return '';
        left -= cost;
        return asData(blob);
      })
      .catch(function() { return ''; })
      .then(function(data) { if (!data) skipped.files++; return data; });
    return asked[address];
  }

  // CSS text with each url() it names taken in, or left pointing where it did.
  function withFiles(css, base) {
    var found = [];
    css.replace(CSS_URL, function(all, a, b, c) { found.push(absolute(a || b || c || '', base)); return all; });
    return Promise.all(found.map(function(address) { return address ? fileAt(address) : ''; })).then(function(files) {
      var at = 0;
      return css.replace(CSS_URL, function() {
        var i = at++;
        return 'url("' + (files[i] || found[i]).replace(/["\\\n]/g, '') + '")';
      });
    });
  }

  // A stylesheet's rules as text, the sheets it imports first; '' for one the
  // page may not read (another origin's, sent without permission to).
  function sheetText(sheet) {
    var rules;
    try { rules = sheet.cssRules; } catch (e) { return Promise.resolve(''); }
    var parts = [];
    for (var i = 0; i < rules.length; i++) {
      parts.push(rules[i].styleSheet ? sheetText(rules[i].styleSheet) : rules[i].cssText);
    }
    var media = sheet.media && sheet.media.mediaText;
    return Promise.all(parts)
      .then(function(texts) { return withFiles(texts.join('\n'), sheet.href || document.baseURI); })
      .then(function(css) { return media && media !== 'all' && css ? '@media ' + media + ' {\n' + css + '\n}' : css; });
  }

  function allSheets() {
    var sheets = Array.prototype.slice.call(document.styleSheets);
    var adopted = document.adoptedStyleSheets ? Array.prototype.slice.call(document.adoptedStyleSheets) : [];
    return Promise.all(sheets.concat(adopted).filter(function(s) { return !s.disabled; }).map(sheetText))
      .then(function(texts) { return texts.filter(Boolean).join('\n'); });
  }

  // An empty box where something that cannot be copied stood.
  function boxFor(live) {
    var r = live.getBoundingClientRect();
    var box = document.createElement('div');
    box.setAttribute('data-lax-left-out', live.localName);
    box.setAttribute('style', 'display:inline-block;box-sizing:border-box;border:1px dashed #888;width:' + Math.round(r.width) + 'px;height:' + Math.round(r.height) + 'px');
    skipped.frames++;
    return box;
  }

  function picture(live, copy) {
    var address = absolute(live.currentSrc || live.getAttribute('src') || '', document.baseURI);
    copy.removeAttribute('srcset');
    copy.removeAttribute('loading');
    return (address ? fileAt(address) : Promise.resolve('')).then(function(data) {
      if (data) { copy.setAttribute('src', data); return; }
      var r = live.getBoundingClientRect();
      copy.removeAttribute('src');
      copy.setAttribute('width', String(Math.round(r.width)));
      copy.setAttribute('height', String(Math.round(r.height)));
    });
  }

  function drawing(live, copy) {
    var img = document.createElement('img');
    var r = live.getBoundingClientRect();
    try { img.setAttribute('src', live.toDataURL('image/png')); } catch (e) { skipped.files++; }
    for (var i = 0; i < copy.attributes.length; i++) {
      if (/^(class|id|style)$/.test(copy.attributes[i].name)) img.setAttribute(copy.attributes[i].name, copy.attributes[i].value);
    }
    img.setAttribute('width', String(Math.round(r.width)));
    img.setAttribute('height', String(Math.round(r.height)));
    copy.replaceWith(img);
  }

  // What the user typed, ticked or chose, written where a parser reads it.
  function filled(live, copy) {
    if (live.localName === 'textarea') { copy.textContent = live.value; return; }
    if (live.localName === 'option') { if (live.selected) copy.setAttribute('selected', ''); else copy.removeAttribute('selected'); return; }
    if (live.localName !== 'input') return;
    if (/^(checkbox|radio)$/.test(live.type)) { if (live.checked) copy.setAttribute('checked', ''); else copy.removeAttribute('checked'); return; }
    if (live.type === 'password' || live.type === 'file') { copy.removeAttribute('value'); return; }
    copy.setAttribute('value', live.value);
  }

  // Nothing in the copy runs: no handler attribute, no address that is a script.
  function disarm(copy) {
    for (var i = copy.attributes.length - 1; i >= 0; i--) {
      var a = copy.attributes[i];
      if (/^on/i.test(a.name)) copy.removeAttribute(a.name);
      else if (ADDRESS.test(a.name) && /^\s*(javascript|vbscript):/i.test(a.value.replace(/[\u0000-\u0020]/g, ''))) copy.removeAttribute(a.name);
    }
  }

  /** One element of the copy made to match its live twin; a promise when that takes a file. */
  function settle(live, copy) {
    disarm(copy);
    if (BOXED.test(live.tagName)) { copy.replaceWith(boxFor(live)); return null; }
    if (live.localName === 'canvas') { drawing(live, copy); return null; }
    filled(live, copy);
    var waits = [];
    if (live.localName === 'img') waits.push(picture(live, copy));
    var style = copy.getAttribute('style');
    if (style && style.indexOf('url(') !== -1) {
      waits.push(withFiles(style, document.baseURI).then(function(css) { copy.setAttribute('style', css); }));
    }
    return waits.length ? Promise.all(waits) : null;
  }

  function copyOfDocument() {
    var root = document.documentElement.cloneNode(true);
    // Pairs are taken before anything is removed, while both trees still match.
    var lives = document.documentElement.querySelectorAll('*');
    var copies = root.querySelectorAll('*');
    var waits = [];
    disarm(root);
    for (var i = 0; i < copies.length && i < lives.length; i++) {
      var wait = settle(lives[i], copies[i]);
      if (wait) waits.push(wait);
    }
    var drop = root.querySelectorAll(REMOVED);
    for (var j = 0; j < drop.length; j++) drop[j].remove();
    return Promise.all(waits).then(function() { return root; });
  }

  return Promise.all([copyOfDocument(), allSheets()]).then(function(got) {
    var root = got[0];
    var head = root.querySelector('head') || root.insertBefore(document.createElement('head'), root.firstChild);
    var charset = document.createElement('meta');
    charset.setAttribute('charset', 'utf-8');
    var style = document.createElement('style');
    // The text is written out as it is, so it must not hold the tag's own end.
    style.textContent = got[1].replace(/<(?=\/style)/gi, '\\3c ');
    head.insertBefore(charset, head.firstChild);
    head.appendChild(style);
    return {
      html: '<!DOCTYPE html>\n' + root.outerHTML,
      url: location.href,
      title: String(document.title || '').slice(0, 200),
      width: window.innerWidth,
      skipped: skipped,
    };
  });
}
