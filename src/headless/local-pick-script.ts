// ─── The element picker the local preview proxy adds to HTML pages (protocol v1.3) ───
//
// ONOSOO's Preview tab frames http://localhost:<port>/ and talks to the page only through
// window.postMessage:
//
//   parent → page   { type: "moag-pick", on: true|false }
//   page → parent   { type: "moag-picked", path, selector, tag, text (≤ 200), html (≤ 500) }
//
// While on, the element under the pointer is outlined and a click is swallowed (no navigation, no
// submit) and reported. The script listens ONLY to its parent window (event.source === window.parent)
// and answers ONLY to it, and only to the origin that switched picking on — another frame, an opener
// or the page itself can never turn it on or read a pick. A page that is not framed does nothing.
//
// Plain ES5 in one string, served by the proxy at /__moag/pick.js. It uses nothing but `window`
// (and what hangs off it), so a unit test can run it in a vm against a fake window.

export const PICK_SCRIPT_PATH = '/__moag/pick.js';
export const PICK_SCRIPT_TAG = `<script src="${PICK_SCRIPT_PATH}"></script>`;
export const MAX_PICK_TEXT = 200;
export const MAX_PICK_HTML = 500;

export const PICK_SCRIPT = `(function () {
  'use strict';
  var w = window;
  if (w.__moagPick) { return; }
  w.__moagPick = true;
  var doc = w.document;
  var parentWin = w.parent;
  if (!parentWin || parentWin === w) { return; }
  var on = false;
  var askOrigin = null;
  var box = null;

  function ensureBox() {
    if (box) { return box; }
    box = doc.createElement('div');
    box.setAttribute('data-moag-pick', '');
    var s = box.style;
    s.position = 'fixed'; s.pointerEvents = 'none'; s.zIndex = '2147483647'; s.display = 'none';
    s.border = '2px solid #2563eb'; s.background = 'rgba(37, 99, 235, 0.12)'; s.borderRadius = '3px'; s.boxSizing = 'border-box';
    (doc.body || doc.documentElement).appendChild(box);
    return box;
  }
  function outline(el) {
    var b = ensureBox();
    if (!el || !el.getBoundingClientRect) { b.style.display = 'none'; return; }
    var r = el.getBoundingClientRect();
    b.style.left = r.left + 'px'; b.style.top = r.top + 'px';
    b.style.width = r.width + 'px'; b.style.height = r.height + 'px';
    b.style.display = 'block';
  }
  function esc(v) {
    if (w.CSS && typeof w.CSS.escape === 'function') { return w.CSS.escape(v); }
    return String(v).replace(/[^a-zA-Z0-9_-]/g, function (c) { return '\\\\' + c; });
  }
  function part(el) {
    var tag = String(el.tagName || '').toLowerCase();
    if (el.id) { return tag + '#' + esc(el.id); }
    var cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : [];
    var s = tag;
    for (var i = 0; i < cls.length; i++) { s += '.' + esc(cls[i]); }
    var p = el.parentElement;
    if (p && p.children) {
      var same = 0, idx = 0;
      for (var j = 0; j < p.children.length; j++) {
        var c = p.children[j];
        if (c.tagName === el.tagName) { same++; if (c === el) { idx = same; } }
      }
      if (same > 1) { s += ':nth-of-type(' + idx + ')'; }
    }
    return s;
  }
  function selector(el) {
    var parts = [];
    var n = el;
    for (var depth = 0; n && n.nodeType === 1 && depth < 6; depth++) {
      var tag = String(n.tagName || '').toLowerCase();
      if (tag === 'html' || tag === 'body') { break; }
      parts.unshift(part(n));
      if (n.id) { break; }
      n = n.parentElement;
    }
    return parts.length ? parts.join(' > ') : String(el.tagName || '').toLowerCase();
  }
  function isOurs(el) { return el === box; }
  function setOn(v) {
    on = v;
    if (!on && box) { box.style.display = 'none'; }
  }
  function send(msg) {
    if (!askOrigin) { return; }
    try { parentWin.postMessage(msg, askOrigin); } catch (e) { /* the parent went away */ }
  }

  w.addEventListener('message', function (ev) {
    if (!ev || ev.source !== w.parent) { return; }
    var d = ev.data;
    if (!d || typeof d !== 'object' || d.type !== 'moag-pick') { return; }
    if (typeof ev.origin !== 'string' || ev.origin === 'null' || ev.origin === '') { return; }
    askOrigin = ev.origin;
    setOn(d.on === true);
  });
  w.addEventListener('mouseover', function (ev) {
    if (!on || !ev.target || isOurs(ev.target) || ev.target.nodeType !== 1) { return; }
    outline(ev.target);
  }, true);
  w.addEventListener('click', function (ev) {
    if (!on) { return; }
    var el = ev.target;
    if (!el || el.nodeType !== 1) { return; }
    ev.preventDefault();
    if (ev.stopImmediatePropagation) { ev.stopImmediatePropagation(); }
    if (ev.stopPropagation) { ev.stopPropagation(); }
    var text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, ${MAX_PICK_TEXT});
    var html = String(el.outerHTML || '').slice(0, ${MAX_PICK_HTML});
    send({ type: 'moag-picked', path: String(w.location && w.location.pathname || '/'), selector: selector(el), tag: String(el.tagName || '').toLowerCase(), text: text, html: html });
    setOn(false);
  }, true);
})();
`;

/**
 * Put the picker's script tag into an HTML page: once, just before the last `</body>`, else at the
 * end. A page that already carries it is returned unchanged.
 */
export function injectPickScript(html: string): string {
  if (html.includes(PICK_SCRIPT_TAG)) { return html; }
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at < 0 ? `${html}${PICK_SCRIPT_TAG}` : `${html.slice(0, at)}${PICK_SCRIPT_TAG}${html.slice(at)}`;
}
