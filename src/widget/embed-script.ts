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
 * DOM and cookies. The iframe holds the conversation and the session token and
 * is sealed off. They speak only through `postMessage`, and BOTH sides check
 * `event.origin` on every message — that check is the entire boundary.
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

  var launcher, frame, wrap, open = false, ready = false;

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
    frame.src = CONFIG.frameUrl + '?k=' + encodeURIComponent(embedKey);
    frame.title = 'Chat with us';
    frame.setAttribute('allow', 'clipboard-write');
    // No allow-same-origin: the frame stays in its own opaque origin relative to
    // this page, so nothing in it can reach the merchant's cookies or DOM.
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups');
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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
`;
}
