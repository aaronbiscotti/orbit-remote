const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function setup() {
  const ack = [], events = {}, decoded = [], drawn = [];
  class Decoder {
    constructor(callbacks) { this.callbacks = callbacks; this.decodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    decode(chunk) { this.decodeQueueSize++; decoded.push(chunk.timestamp); }
    close() { this.state = 'closed'; }
    present(timestamp) {
      this.decodeQueueSize--;
      this.callbacks.output({ timestamp, displayWidth: 16, displayHeight: 16, close() {} });
    }
  }
  const context = {
    window: {}, performance: { now: () => 1000 }, setInterval() {}, clearInterval() {},
    VideoDecoder: Decoder, EncodedVideoChunk: class { constructor(v) { this.timestamp = v.timestamp; } },
    orbit: {
      onVideoPacket: fn => { events.packet = fn; return () => {}; }, onVideoStatus: () => () => {},
      ackVideo: id => ack.push(id), requestVideoKeyframe: () => ack.push('IDR')
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../electron/video-renderer.js'), 'utf8'), context);
  const canvas = { getContext: () => ({ drawImage: frame => drawn.push(frame.timestamp) }) };
  const video = new context.window.OrbitVideo(canvas, { frame() {}, error: assert.fail }, 'hevc');
  const send = (id, key = false) => events.packet({ kind: 1, id, key, timestamp: id }, new Uint8Array([1]));
  return { video, send, ack, drawn, decoded };
}

test('hidden desktops return credits and ignore deltas until a fresh keyframe on return', () => {
  const { video, send, ack, decoded } = setup();
  video.setVisible(true);
  send(1, true);
  const decoder = video.decoder;
  video.setVisible(false);
  assert.equal(decoder.state, 'closed');
  send(2, true);
  video.setVisible(true);
  send(3);
  send(4, true);
  assert.deepEqual(decoded, [1, 4]);
  video.close();
  assert.deepEqual(ack, [1, 2, 3, 4]);
});

test('a five-frame Wi-Fi burst keeps its references and presents without a new keyframe', () => {
  const { video, send, drawn, ack } = setup();
  video.setVisible(true);
  send(1, true);
  const decoder = video.decoder;
  decoder.present(1);
  for (let id = 2; id <= 6; id++) send(id);
  assert.equal(decoder.state, 'configured');
  for (let id = 2; id <= 6; id++) decoder.present(id);
  assert.deepEqual(drawn, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(ack, drawn);
  video.close();
});
