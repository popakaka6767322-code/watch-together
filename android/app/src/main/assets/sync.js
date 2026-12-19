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
    wtSync.postMessage(JSON.stringify({ ev, t: v.currentTime, paused: v.paused, dur: isFinite(v.duration) ? v.duration : 0 }));
  };
  const hook = (el) => {
    v = el;
    for (const e of ['play', 'pause', 'seeked']) el.addEventListener(e, () => { if (el === v) send(e); });
    el.addEventListener('loadedmetadata', () => { if (el === v) send('status'); });
  };
  setInterval(() => { const el = pick(); if (el && el !== v) hook(el); send('status'); }, 1000);
  wtSync.onmessage = (e) => {
    if (!v) return;
    const c = JSON.parse(e.data);
    if (typeof c.seek === 'number') v.currentTime = c.seek;
    if (c.play) v.play().catch(() => {});
    if (c.pause) v.pause();
  };
})();
