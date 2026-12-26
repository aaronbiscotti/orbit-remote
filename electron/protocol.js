// Orbit's wire format: [int32 BE jsonLen][int32 BE binLen][JSON][binary].

// Match the Windows host's TakeoverFraming limits for incoming requests.
const MAX_BINARY_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_JSON_BYTES = 2 * 1024 * 1024;

function writeProtocolFrame(socket, jsonObj, binaryBuffer = null) {
  if (!socket || socket.destroyed) return;
  const json = JSON.stringify(jsonObj);
  const jsonLen = Buffer.byteLength(json);
  const bin = binaryBuffer ? (Buffer.isBuffer(binaryBuffer) ? binaryBuffer : Buffer.from(binaryBuffer)) : null;
  if (jsonLen > MAX_REQUEST_JSON_BYTES || bin?.length > MAX_BINARY_BYTES) {
    throw new Error('The transfer exceeds the Windows host message limit.');
  }
  // Header and JSON in one write: avoid splitting small control messages across TLS records.
  const head = Buffer.allocUnsafe(8 + jsonLen);
  head.writeInt32BE(jsonLen, 0);
  head.writeInt32BE(bin ? bin.length : 0, 4);
  head.write(json, 8, 'utf8');
  socket.write(head);
  if (bin && bin.length > 0) socket.write(bin);
}

class FrameAccumulator {
  constructor(onFrame) {
    this.chunks = [];
    this.totalLength = 0;
    this.need = 8; // bytes needed before the next parse step
    this.onFrame = onFrame;
  }

  push(chunk) {
    this.chunks.push(chunk);
    this.totalLength += chunk.length;
    this.drain();
  }

  // Join the buffered pieces only once a whole message is here, not again on every 16 KB piece.
  drain() {
    while (this.totalLength >= this.need) {
      const combined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalLength);
      this.chunks = [combined];

      const jsonLen = combined.readInt32BE(0);
      const binLen = combined.readInt32BE(4);
      if (jsonLen <= 0 || jsonLen > 4 * 1024 * 1024 || binLen < 0 || binLen > MAX_BINARY_BYTES) {
        this.chunks = [];
        this.totalLength = 0;
        this.need = 8;
        return;
      }

      const frameTotal = 8 + jsonLen + binLen;
      if (this.totalLength < frameTotal) {
        this.need = frameTotal;
        return;
      }

      const jsonSlice = combined.subarray(8, 8 + jsonLen);
      // File bytes stay in the main process. The view retains its input until the write completes.
      const binSlice = combined.subarray(8 + jsonLen, frameTotal);

      const remainder = combined.subarray(frameTotal);
      this.chunks = remainder.length > 0 ? [remainder] : [];
      this.totalLength = remainder.length;
      this.need = 8;

      this.onFrame(JSON.parse(jsonSlice.toString('utf8')), binSlice);
    }
  }
}

function receiveFrames(socket, onFrame) {
  const frames = new FrameAccumulator(onFrame);
  socket.on('data', chunk => {
    // Surface parsing and persistence failures to the pending pairing or connection.
    try { frames.push(chunk); }
    catch (error) { socket.destroy(error); }
  });
}

module.exports = { writeProtocolFrame, receiveFrames, FrameAccumulator, MAX_BINARY_BYTES };
