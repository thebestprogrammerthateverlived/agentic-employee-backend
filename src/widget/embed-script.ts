/**
 * The loader script — the half of the widget that runs INSIDE the merchant's page.
 *
 * Everything here is deliberately plain ES5-ish, dependency-free and small. It
 * runs on someone else's website, next to their analytics, their theme's jQuery
 * and whatever else: it must not throw, must not touch globals it doesn't own,
 * and must not need a build step.
 *
 * Why a script at all, when the chat is an iframe? Because a cross-origin iframe
 * is forbidden by the same-origin policy from reading or changing the page it
 * sits in. Anything that touches the merchant's page — the launcher bubble now,
 * scrolling to a product and adding to a cart later — can only happen out here.
 * Shipping both halves from day one means a seller pastes the snippet once and
 * never has to touch their site again as the widget gains abilities.
 *
 * Trust boundary: this script is in the merchant's origin, so it can see their
 * DOM and cookies. The iframe holds the conversation and is sealed off. They
 * speak only through `postMessage`, and BOTH sides check `event.origin` on every
 * message — that check is the entire boundary.
 *
 * ⚠️ **The session is opened HERE, not in the frame, and that is load-bearing.**
 * A request from this script carries the merchant's origin, which the browser
 * sets and page JavaScript cannot forge — so the seller's website allowlist
 * actually means something. A request from the frame would carry *our* domain
 * instead, and the allowlist would check our own address against the seller's
 * list. So: open the session out here, hand the token in.
 *
 * A knock-on benefit: if the seller hasn't allowlisted this site, the session is
 * refused and we mount nothing at all. No broken bubble, no error on someone's
 * shop front — the widget is simply absent.
 */

export function buildEmbedScript(params: { apiBase: string; frameUrl: string }): string {
  const { apiBase, frameUrl } = params;
  // Only our own config is interpolated — never anything from a request.
  const config = JSON.stringify({ apiBase, frameUrl });

  return `(function () {
  'use strict';

  var CONFIG = ${config};
  var FRAME_ORIGIN = (function () {
    try { return new URL(CONFIG.frameUrl).origin; } catch (e) { return null; }
  })();
  if (!FRAME_ORIGIN) return;

  // The <script> tag that loaded us carries the seller's public embed key.
  // document.currentScript is undefined in async callbacks, so read it now.
  var self = document.currentScript;
  if (!self) {
    var all = document.getElementsByTagName('script');
    for (var i = all.length - 1; i >= 0; i--) {
      if (all[i].src && all[i].src.indexOf('/widget/embed.js') !== -1) { self = all[i]; break; }
    }
  }
  var embedKey = self && self.getAttribute('data-agent-key');
  if (!embedKey) return;

  // Guard against the snippet being pasted twice (header + footer template).
  if (window.__agentEmployeeWidget) return;
  window.__agentEmployeeWidget = true;

  var launcher, frame, wrap, open = false, ready = false, session = null;

  var VISITOR_KEY = 'agentemployee.visitorId';

  // Stored on the MERCHANT's origin, deliberately: one visitor identity per
  // website, and it survives even though the frame is sandboxed. Wrapped
  // because storage throws outright in some privacy modes.
  function storedVisitor() {
    try {
      var v = window.localStorage.getItem(VISITOR_KEY);
      return /^vis_[a-f0-9]{24}$/.test(v || '') ? v : null;
    } catch (e) { return null; }
  }
  function rememberVisitor(id) {
    try { window.localStorage.setItem(VISITOR_KEY, id); } catch (e) {}
  }

  function openSession(done) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', CONFIG.apiBase + '/widget/session', true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status !== 200) { done(null); return; }
      try { done(JSON.parse(xhr.responseText)); } catch (e) { done(null); }
    };
    xhr.onerror = function () { done(null); };
    xhr.send(JSON.stringify({ embedKey: embedKey, visitorId: storedVisitor() || undefined }));
  }

  function el(tag, style) {
    var node = document.createElement(tag);
    node.style.cssText = style;
    return node;
  }

  function mount() {
    wrap = el('div',
      'position:fixed;bottom:20px;right:20px;z-index:2147483000;' +
      'display:flex;flex-direction:column;align-items:flex-end;gap:12px;');

    frame = document.createElement('iframe');
    frame.src = CONFIG.frameUrl;
    frame.title = 'Chat with us';
    frame.setAttribute('allow', 'clipboard-write');
    // allow-same-origin keeps the frame on OUR origin — it does NOT give it the
    // merchant's origin, so it still cannot read this page, its DOM or its
    // cookies. Without it the frame would be dropped into an opaque origin,
    // where localStorage throws and requests carry "Origin: null". The usual
    // warning about combining allow-scripts with allow-same-origin applies only
    // when the frame is same-origin with its embedder, which this never is.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    frame.style.cssText =
      'width:min(400px,calc(100vw - 32px));height:min(640px,calc(100vh - 120px));' +
      'border:0;border-radius:16px;box-shadow:0 12px 40px rgba(0,0,0,.18);' +
      'background:#fff;display:none;';

    launcher = el('button',
      'width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;' +
      'background:#5b2a86;color:#fff;font-size:24px;line-height:1;' +
      'box-shadow:0 6px 20px rgba(0,0,0,.22);');
    launcher.type = 'button';
    launcher.setAttribute('aria-label', 'Chat with us');
    launcher.textContent = '\\u{1F4AC}';
    launcher.addEventListener('click', function () { toggle(!open); });

    wrap.appendChild(frame);
    wrap.appendChild(launcher);
    document.body.appendChild(wrap);
  }

  function toggle(next) {
    open = next;
    frame.style.display = open ? 'block' : 'none';
    launcher.textContent = open ? '\\u2715' : '\\u{1F4AC}';
    launcher.setAttribute('aria-label', open ? 'Close chat' : 'Chat with us');
    if (open && ready) post({ type: 'agent:focus' });
  }

  function post(message) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage(message, FRAME_ORIGIN);
  }

  // Only ever act on messages from OUR frame. Without this check any page — or
  // any other iframe on it — could drive the widget.
  window.addEventListener('message', function (event) {
    if (event.origin !== FRAME_ORIGIN) return;
    var data = event.data;
    if (!data || typeof data.type !== 'string') return;

    switch (data.type) {
      case 'agent:ready':
        ready = true;
        // Hand over the session we opened from the merchant's origin. The frame
        // cannot obtain this itself — see the note at the top of this file.
        post({
          type: 'agent:session',
          sessionToken: session.sessionToken,
          business: session.business,
        });
        // Tell the frame where the visitor is. Unused today; this is the channel
        // the cart/guide work will travel on, and shipping it now means the
        // snippet never has to change.
        post({ type: 'agent:context', pageUrl: location.href, title: document.title });
        break;
      case 'agent:close':
        toggle(false);
        break;
      case 'agent:open':
        toggle(true);
        break;
      default:
        break;
    }
  });

  // Open the session first; only mount if the seller has allowlisted this site.
  function start() {
    openSession(function (opened) {
      if (!opened || !opened.sessionToken) return; // not allowed here — stay invisible
      session = opened;
      rememberVisitor(opened.visitorId);
      mount();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
`;
}
