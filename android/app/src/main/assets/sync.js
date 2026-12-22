// Runs at the start of every page and frame of the built-in browser ("any site" mode).
// It finds the frame's video, reports play/pause/seek to the app, and obeys the app's commands.
// The app keeps only the frame with the longest video, so ads in other frames are ignored.
(() => {
  if (!window.wtSync) return; // only where the app listens
  let v = null;
  const pick = () => {
    let best = null;
    for (const el of document.querySelectorAll('video')) if (!best || (el.duration || 0) > (best.duration || 0)) best = el;
    return best;
  };
  const send = (ev) => {
    if (!v || v.readyState < 1) return;
    wtSync.postMessage(JSON.stringify({ ev, t: v.currentTime, paused: v.paused, dur: isFinite(v.duration) ? v.duration : 0, w: v.videoWidth, h: v.videoHeight, ready: v.ended || v.readyState >= 3 }));
  };
  const hook = (el) => {
    v = el;
    for (const e of ['play', 'pause', 'seeked']) el.addEventListener(e, () => { if (el === v) send(e); });
    el.addEventListener('loadedmetadata', () => { if (el === v) send('status'); });
  };
  // "Video only": the player's frame (and every frame around it) is stretched over the whole page.
  // The video's own frame asks its parents, since only a parent can resize the <iframe> it lives in.
  // Everything but the player is hidden (not just covered): a site's fixed header, transformed containers
  // or scroll position would otherwise show above it or shift it.
  const css = () => {
    if (document.getElementById('wt-fit')) return;
    const st = document.createElement('style');
    st.id = 'wt-fit';
    // players often hide the browser's own buttons; in "video only" they are the only ones, so bring them back
    st.textContent = '[data-wt-fit-hide]{display:none!important}'
      + '[data-wt-fit]::-webkit-media-controls,[data-wt-fit]::-webkit-media-controls-enclosure,[data-wt-fit]::-webkit-media-controls-panel{display:flex!important}'
      + '[data-wt-fit-path],html[data-wt-fit-root]>body{position:static!important;transform:none!important;filter:none!important;perspective:none!important;'
      + 'contain:none!important;will-change:auto!important;z-index:auto!important;overflow:visible!important}'
      + 'html[data-wt-fit-root],html[data-wt-fit-root]>body{overflow:hidden!important;background:#000!important;margin:0!important}'
      + '[data-wt-fit]{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;'
      + 'min-width:0!important;min-height:0!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;z-index:2147483647!important;background:#000!important;object-fit:contain!important}';
    (document.head || document.documentElement).append(st);
  };
  const fit = (el, on) => {
    css();
    for (const a of ['data-wt-fit', 'data-wt-fit-path', 'data-wt-fit-hide']) for (const x of document.querySelectorAll(`[${a}]`)) x.removeAttribute(a);
    document.documentElement.toggleAttribute('data-wt-fit-root', on);
    if (!on) return;
    el.setAttribute('data-wt-fit', '');
    for (let n = el; n !== document.body && n.parentElement; n = n.parentElement) {
      if (n !== el) n.setAttribute('data-wt-fit-path', '');
      for (const sib of n.parentElement.children) if (sib !== n && !/^(SCRIPT|STYLE|LINK)$/.test(sib.tagName)) sib.setAttribute('data-wt-fit-hide', '');
    }
    scrollTo(0, 0);
  };
  const up = (on, key) => { if (window.parent !== window) window.parent.postMessage({ wtFit: on, key }, '*'); };
  addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d.wtFit !== 'boolean') return;
    const f = [...document.querySelectorAll('iframe')].find((x) => x.contentWindow === e.source);
    // shortcut: only the top page checks the app's key, so a hostile frame between the page and the player
    // could still stretch itself; a key passed down every frame is the upgrade if that is ever seen.
    if (!f || (window.parent === window && (typeof d.key !== 'string' || d.key !== window.wtFitKey))) return;
    fit(f, d.wtFit);
    up(d.wtFit, d.key);
  });
  // In "video only" a tap is for the browser's buttons (they show and hide); the site's player would take it as pause.
  // Runs first: this script is added before the site's own.
  for (const t of ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend']) {
    addEventListener(t, (e) => { if (v && e.target === v && v.hasAttribute('data-wt-fit')) e.stopImmediatePropagation(); }, true);
  }
  setInterval(() => { const el = pick(); if (el && el !== v) hook(el); send('status'); }, 1000);
  wtSync.onmessage = (e) => {
    if (!v) return;
    const c = JSON.parse(e.data);
    if (typeof c.seek === 'number') v.currentTime = c.seek;
    if (c.play) v.play().catch(() => {});
    if (c.pause) v.pause();
    if (typeof c.fit === 'boolean') {
      // in the video's own page keep only the video: the player's bar and pickers (dubbing, quality) never hide,
      // so the browser's own buttons, which do, take their place; then the pages around stretch this frame
      if (c.fit && !v.hasAttribute('data-wt-fit')) v.wtControls = v.controls;
      fit(v, c.fit);
      v.controls = c.fit || !!v.wtControls;
      up(c.fit, c.key);
    }
  };
})();
