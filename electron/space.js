/* global orbit, OrbitVideo, getWindowsVk */
const canvas = document.querySelector('canvas');
const message = document.getElementById('message');
const stats = document.getElementById('stats');
const number = Number(new URLSearchParams(location.search).get('monitor'));
document.getElementById('number').textContent = `Monitor ${number}`;
const supported = codec => VideoDecoder.isConfigSupported({
  codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true
}).then(result => result.supported).catch(() => false);
window.supportedVideoCodecs = Promise.all([supported('hev1.1.6.L153.B0'), supported('avc1.640033')])
  .then(([hevc, h264]) => ({ hevc, h264 }));

let video, remoteEdits, live = false, firstFrame = false;
let moveTimer, pendingMove, noticeTimer, sentAt = 0;
const buttons = ['left', 'middle', 'right'];
const held = new Set();
orbit.onInit(settings => {
  remoteEdits = settings.remoteEdits;
  video = new OrbitVideo(canvas, {
    frame() {
      if (!firstFrame) { firstFrame = true; orbit.drawn(); }
    },
    error(text) { message.textContent = text; },
    stats(data) {
      stats.textContent = [
        `Monitor ${number}`, `${data.renderedFps} fps`, `${data.networkMs} ms RTT`,
        `${data.jitterMs} ms jitter`, data.hostMs && `${data.hostMs} ms host`, `${data.decodeMs} ms decode`
      ].filter(Boolean).join('  ·  ');
    }
  }, settings.codec);
  video.setVisible(false);
  message.textContent = 'Waiting for video…';
});
orbit.onCodec(codec => { video.selectedCodec = codec; });
orbit.onState(active => {
  live = firstFrame = false;
  document.body.classList.remove('live', 'mouse-notice');
  resetMouse();
  if (gameMouse()) document.exitPointerLock();
  held.clear();
  message.textContent = active ? 'Switching…' : video.hasFrame ? 'Last frame' : 'Waiting for video…';
  video.setVisible(active);
});
orbit.onLive(() => {
  live = true;
  document.body.classList.add('live');
});
document.addEventListener('visibilitychange', () => orbit.visibility(!document.hidden));
window.addEventListener('pagehide', () => video?.close());

// Keep absolute pointing for editing. With pointer lock, only send deltas,
// including when the locked pointer was over a letterbox bar.
function gameMouse() { return document.pointerLockElement === canvas; }
function resetMouse() {
  clearTimeout(moveTimer);
  pendingMove = moveTimer = null;
  // The session filters releases for buttons that were not held.
  if (live) for (const button of buttons) orbit.input({ type: 'mouse', action: 'release', button });
}
function mouseNotice(text) {
  if (!live) return;
  message.textContent = text;
  document.body.classList.add('mouse-notice');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => document.body.classList.remove('mouse-notice'), 2200);
}
document.addEventListener('pointerlockchange', () => {
  resetMouse();
  if (gameMouse() && (!live || !document.hasFocus())) return document.exitPointerLock();
  mouseNotice(gameMouse() ? 'Game mouse · Esc to release' : 'Desktop mouse');
});
document.addEventListener('pointerlockerror', () => mouseNotice('Mouse capture failed. Click the stream and try again.'));
window.addEventListener('blur', () => {
  if (gameMouse()) document.exitPointerLock();
});
canvas.addEventListener('mousemove', event => {
  if (!live || !gameMouse() || !(event.movementX || event.movementY)) return;
  orbit.input({ type: 'mouse', action: 'relative', dx: event.movementX, dy: event.movementY });
});
// Mouse events report each button even while another is held (e.g. aim + fire).
function gameButton(event) {
  if (!live || !gameMouse() || !buttons[event.button]) return;
  event.preventDefault();
  orbit.input({ type: 'mouse', action: event.type === 'mousedown' ? 'down' : 'up', button: buttons[event.button] });
}
canvas.addEventListener('mousedown', gameButton);
canvas.addEventListener('mouseup', gameButton);

function point(event) {
  const scale = Math.min(innerWidth / canvas.width, innerHeight / canvas.height);
  const x = (event.clientX - innerWidth / 2) / (canvas.width * scale) + 0.5;
  const y = (event.clientY - innerHeight / 2) / (canvas.height * scale) + 0.5;
  if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y };
}
function flushMove() {
  clearTimeout(moveTimer);
  moveTimer = null;
  if (live && !gameMouse() && pendingMove) {
    orbit.input(pendingMove);
    sentAt = performance.now();
  }
  pendingMove = null;
}
canvas.addEventListener('onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove', event => {
  if (!live || gameMouse()) return;
  const pos = point(event);
  if (!pos) return;
  pendingMove = { type: 'mouse', action: 'move', ...pos };
  const remaining = 4 - (performance.now() - sentAt);
  if (remaining <= 0) flushMove();
  else if (!moveTimer) moveTimer = setTimeout(flushMove, remaining);
});
canvas.addEventListener('pointerdown', event => {
  if (gameMouse()) return;
  const pos = point(event);
  if (!live || !pos || !buttons[event.button]) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  flushMove();
  orbit.input({ type: 'mouse', action: 'down', button: buttons[event.button], ...pos });
});
window.addEventListener('pointerup', event => {
  if (!live || gameMouse() || !buttons[event.button]) return;
  const pos = point(event);
  flushMove();
  orbit.input({ type: 'mouse', action: pos ? 'up' : 'release', button: buttons[event.button], ...pos });
});
canvas.addEventListener('pointercancel', resetMouse);
canvas.addEventListener('contextmenu', event => event.preventDefault());
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (!live || (!gameMouse() && !point(event))) return;
  flushMove();
  const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 120 : 1.2;
  const clamp = value => Math.max(-120, Math.min(120, Math.round(value * unit)));
  orbit.input({ type: 'mouse', action: 'wheel', deltaY: clamp(-event.deltaY), deltaX: clamp(event.deltaX) });
}, { passive: false });

function key(vk, down, modifiers = 0) {
  if (down) held.add(vk);
  else if (!held.delete(vk)) return;
  orbit.input({ type: 'key', action: down ? 'down' : 'up', vk, modifiers });
}
function keyboard(event) {
  const { code, metaKey, shiftKey, altKey, ctrlKey } = event;
  const down = event.type === 'keydown';
  const chord = ctrlKey && altKey && shiftKey;
  const switchKey = (altKey && !ctrlKey && !shiftKey && !metaKey && /^Digit[12]$/.test(code)) ||
    (chord && /^F[12]$/.test(code));
  if (switchKey || (chord && code === 'KeyS')) {
    event.preventDefault();
    if (down && !event.repeat) {
      if (switchKey) orbit.monitor(Number(code.slice(-1)) - 1);
      else stats.hidden = !stats.hidden;
    }
    return;
  }
  if (!live) return;
  if ((chord && code === 'KeyM') || (gameMouse() && code === 'Escape')) {
    event.preventDefault();
    if (down && !event.repeat) {
      if (gameMouse()) document.exitPointerLock();
      else canvas.requestPointerLock()?.catch(() => {}); // pointerlockerror reports the failure.
    }
    return;
  }
  // Preserve macOS space navigation, app switching and window controls.
  // Only forward standard editing commands when the user opts into them.
  if (code.startsWith('Meta')) {
    if (!down) for (const vk of [...held]) if (vk > 0x12) key(vk, false);
    return;
  }
  if (metaKey && !(remoteEdits && /^Key[ACVXYZ]$/.test(code))) return;
  if (ctrlKey && code.startsWith('Arrow')) return;
  if (chord && /^F\d+$/.test(code)) { event.preventDefault(); return; }
  const vk = getWindowsVk(event);
  if (!vk) return;
  event.preventDefault();
  if (vk === 0x14) { key(vk, true); key(vk, false); return; }
  if (metaKey) {
    if (!down) return;
    // macOS may omit keyup for a Command chord.
    const control = held.has(0x11);
    if (!control) key(0x11, true, 2);
    key(vk, true, shiftKey ? 3 : 2);
    key(vk, false, shiftKey ? 3 : 2);
    if (!control) key(0x11, false);
    return;
  }
  key(vk, down, (shiftKey ? 1 : 0) | (ctrlKey ? 2 : 0) | (altKey ? 4 : 0));
}
window.addEventListener('keydown', keyboard);
window.addEventListener('keyup', keyboard);
