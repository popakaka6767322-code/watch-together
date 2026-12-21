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
    wtSync.postMessage(JSON.stringify({ ev, t: v.currentTime, paused: v.paused, dur: isFinite(v.duration) ? v.duration : 0, w: v.videoWidth, h: v.videoHeight }));
  };
  const hook = (el) => {
    v = el;
    for (const e of ['play', 'pause', 'seeked']) el.addEventListener(e, () => { if (el === v) send(e); });
    el.addEventListener('loadedmetadata', () => { if (el === v) send('status'); });
  };
  // "Video only": the player's frame (and every frame around it) is stretched over the whole page.
  // The video's own frame asks its parents, since only a parent can resize the <iframe> it lives in.
  const css = () => {
    if (document.getElementById('wt-fit')) return;
    const st = document.createElement('style');
    st.id = 'wt-fit';
    st.textContent = '[data-wt-fit]{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;'
      + 'min-width:0!important;min-height:0!important;margin:0!important;padding:0!important;border:0!important;transform:none!important;z-index:2147483647!important;background:#000!important;object-fit:contain!important}'
      + 'html[data-wt-fit-root]{overflow:hidden!important}';
    (document.head || document.documentElement).append(st);
  };
  const fit = (el, on) => {
    css();
    el.toggleAttribute('data-wt-fit', on);
    document.documentElement.toggleAttribute('data-wt-fit-root', on);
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
  setInterval(() => { const el = pick(); if (el && el !== v) hook(el); send('status'); }, 1000);
  wtSync.onmessage = (e) => {
    if (!v) return;
    const c = JSON.parse(e.data);
    if (typeof c.seek === 'number') v.currentTime = c.seek;
    if (c.play) v.play().catch(() => {});
    if (c.pause) v.pause();
    if (typeof c.fit === 'boolean') {
      if (window.parent !== window) return up(c.fit, c.key);
      // the video is in the page itself: stretch it, and give it its own controls since the site's are covered
      if (c.fit && !v.hasAttribute('data-wt-fit')) v.wtControls = v.controls;
      fit(v, c.fit);
      v.controls = c.fit || !!v.wtControls;
    }
  };
})();
