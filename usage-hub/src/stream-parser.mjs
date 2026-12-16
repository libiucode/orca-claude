// Zero-dependency, low-memory streaming JSONL scanner.
//
// Lines are split on raw bytes (LF, CR or CRLF — any mix), and only complete lines are
// decoded to UTF-8 strings. Line terminators are ASCII and can never occur inside a
// multi-byte UTF-8 sequence, so a character split across 64 KiB chunk boundaries is never torn:
// its bytes are kept in the pending buffer until the terminator arrives.
//
// Semantics, shared exactly with the whole-file reference `splitJsonlText()`:
//   * every CR and every LF ends a line; empty lines are dropped (so CRLF == LF == CR);
//   * a UTF-8 BOM at absolute byte offset 0 is removed;
//   * lines longer than `maxLineBytes` (raw bytes, terminator excluded) are skipped, never
//     buffered beyond the limit, and counted in `oversizeLines`.
// Byte offsets reported here are exact raw-file offsets, safe to persist as resume cursors.
import fs from "node:fs";

import {
  createAntigravityParserState,
  createCodexParserState,
  parseAntigravityTranscriptLine,
  parseClaudeJsonlLine,
  parseCodexJsonlLine,
  parseMagpieUsageLine,
} from "./parser.mjs";

export const DEFAULT_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;

const LF = 0x0a;
const CR = 0x0d;

export function isLineTerminatorByte(b) {
  return b === LF || b === CR;
}

/**
 * Incremental byte splitter. Feed it Buffers in any sizes with `push()`; complete lines are
 * delivered to `onLine(text, startOffset, endOffset)` where offsets are absolute raw-byte
 * positions (end excludes the terminator).
 */
export class JsonlByteSplitter {
  constructor({ startOffset = 0, maxLineBytes = DEFAULT_MAX_LINE_BYTES, skipFirstPartial = false } = {}) {
    this.maxLineBytes = Math.max(1, Math.floor(Number(maxLineBytes) || DEFAULT_MAX_LINE_BYTES));
    /** absolute offset of the next byte to be pushed */
    this.offset = Math.max(0, Math.floor(Number(startOffset) || 0));
    /** absolute offset just past the last consumed terminator */
    this.committedOffset = this.offset;
    this.lineStart = this.offset;
    this.pending = [];
    this.pendingBytes = 0;
    // When resuming in the middle of a line (or after an oversize line), drop bytes up to the next terminator
    this.skipping = Boolean(skipFirstPartial);
    this.skippingOversize = false;
    this.stats = { lines: 0, emptyLines: 0, oversizeLines: 0, skippedPartialBytes: 0 };
  }

  /** Offset a later scan may safely resume from (mid-line offsets are detected and skipped). */
  get resumeOffset() {
    return this.skipping ? this.offset : this.committedOffset;
  }

  get hasPartialLine() {
    return this.pendingBytes > 0;
  }

  push(chunk, onLine) {
    const len = chunk.length;
    let i = 0;
    // Cached next-terminator positions keep the scan linear for LF-only or CR-only files
    let nextLf = chunk.indexOf(LF, 0);
    let nextCr = chunk.indexOf(CR, 0);
    while (i < len) {
      if (nextLf !== -1 && nextLf < i) nextLf = chunk.indexOf(LF, i);
      if (nextCr !== -1 && nextCr < i) nextCr = chunk.indexOf(CR, i);
      let j;
      if (nextLf === -1) j = nextCr;
      else if (nextCr === -1) j = nextLf;
      else j = nextLf < nextCr ? nextLf : nextCr;

      if (j === -1) {
        this._appendPartial(chunk, i, len);
        this.offset += len - i;
        return;
      }
      this._completeLine(chunk, i, j, onLine);
      this.offset += j - i + 1;
      this.committedOffset = this.offset;
      this.lineStart = this.offset;
      i = j + 1;
    }
  }

  /** Flush a trailing unterminated line (whole-file semantics: EOF ends the last line). */
  finish(onLine) {
    if (this.skipping) {
      this.skipping = false;
      this.skippingOversize = false;
    } else if (this.pendingBytes > 0) {
      const buf = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending, this.pendingBytes);
      this._emit(buf, 0, buf.length, this.lineStart, onLine);
    }
    this.pending = [];
    this.pendingBytes = 0;
    this.committedOffset = this.offset;
    this.lineStart = this.offset;
  }

  _appendPartial(chunk, from, to) {
    if (this.skipping) {
      this.stats.skippedPartialBytes += to - from;
      return;
    }
    const n = to - from;
    if (this.pendingBytes + n > this.maxLineBytes) {
      this._startOversizeSkip(n);
      return;
    }
    // Copy: callers typically reuse the chunk buffer for the next read
    this.pending.push(Buffer.from(chunk.subarray(from, to)));
    this.pendingBytes += n;
  }

  _startOversizeSkip(extraBytes) {
    this.stats.oversizeLines += 1;
    this.stats.skippedPartialBytes += this.pendingBytes + extraBytes;
    this.pending = [];
    this.pendingBytes = 0;
    this.skipping = true;
    this.skippingOversize = true;
  }

  _completeLine(chunk, from, to, onLine) {
    if (this.skipping) {
      this.stats.skippedPartialBytes += to - from;
      this.skipping = false;
      this.skippingOversize = false;
      return;
    }
    if (this.pendingBytes === 0) {
      if (to - from > this.maxLineBytes) {
        this.stats.oversizeLines += 1;
        this.stats.skippedPartialBytes += to - from;
        return;
      }
      this._emit(chunk, from, to, this.lineStart, onLine);
      return;
    }
    const total = this.pendingBytes + (to - from);
    if (total > this.maxLineBytes) {
      this.stats.oversizeLines += 1;
      this.stats.skippedPartialBytes += total;
    } else {
      this.pending.push(chunk.subarray(from, to));
      const buf = Buffer.concat(this.pending, total);
      this._emit(buf, 0, buf.length, this.lineStart, onLine);
    }
    this.pending = [];
    this.pendingBytes = 0;
  }

  _emit(buf, from, to, startOffset, onLine) {
    if (to === from) {
      this.stats.emptyLines += 1;
      return;
    }
    let text = buf.toString("utf8", from, to);
    if (startOffset === 0 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (!text) {
      this.stats.emptyLines += 1;
      return;
    }
    this.stats.lines += 1;
    onLine(text, startOffset, startOffset + (to - from));
  }
}

/**
 * Whole-text reference splitter with identical semantics to JsonlByteSplitter
 * (used by tests and by callers that already hold a small file in memory).
 */
export function splitJsonlText(text, { maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {}) {
  let s = String(text ?? "");
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const out = [];
  for (const line of s.split(/[\r\n]/)) {
    if (!line) continue;
    if (Buffer.byteLength(line, "utf8") > maxLineBytes) continue;
    out.push(line);
  }
  return out;
}

function readByteAt(fd, pos) {
  const b = Buffer.alloc(1);
  return fs.readSync(fd, b, 0, 1, pos) === 1 ? b[0] : -1;
}

/**
 * Synchronously stream-scan a JSONL file (path or open fd) from `start`, reading at most
 * `maxBytes` bytes in `chunkBytes` chunks with a single reused buffer.
 *
 * `final: false` (incremental tailing): a trailing unterminated line is NOT emitted and
 * `resumeOffset` stops before it, so a half-written JSON line is re-read next time.
 * `final: true` (whole-file semantics): EOF terminates the last line.
 *
 * Resuming at an offset that is not at a line start (byte before it is not CR/LF) skips the
 * partial first line instead of parsing a torn fragment.
 */
export function scanJsonlFileSync(fileOrFd, {
  start = 0,
  maxBytes = Infinity,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
  final = false,
  onLine,
} = {}) {
  const ownFd = typeof fileOrFd !== "number";
  const fd = ownFd ? fs.openSync(fileOrFd, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)) : fileOrFd;
  try {
    const size = fs.fstatSync(fd).size;
    let pos = Math.max(0, Math.floor(Number(start) || 0));
    if (pos > size) pos = size;
    const skipFirstPartial = pos > 0 && !isLineTerminatorByte(readByteAt(fd, pos - 1));
    const splitter = new JsonlByteSplitter({ startOffset: pos, maxLineBytes, skipFirstPartial });
    const limit = Math.min(size, pos + (Number.isFinite(maxBytes) ? Math.max(0, maxBytes) : size));
    const buf = Buffer.allocUnsafe(Math.max(1, Math.min(Math.floor(chunkBytes) || DEFAULT_CHUNK_BYTES, 16 * 1024 * 1024)));
    const emit = typeof onLine === "function" ? onLine : () => {};
    let bytesRead = 0;
    while (pos < limit) {
      const want = Math.min(buf.length, limit - pos);
      const got = fs.readSync(fd, buf, 0, want, pos);
      if (got <= 0) break;
      splitter.push(got === buf.length ? buf : buf.subarray(0, got), emit);
      pos += got;
      bytesRead += got;
    }
    const eof = pos >= size;
    if (final && eof) splitter.finish(emit);
    return {
      startOffset: Math.max(0, Math.floor(Number(start) || 0)),
      committedOffset: splitter.committedOffset,
      resumeOffset: splitter.resumeOffset,
      bytesRead,
      size,
      eof,
      skippedFirstPartial: skipFirstPartial,
      partialTailBytes: splitter.pendingBytes,
      ...splitter.stats,
    };
  } finally {
    if (ownFd) fs.closeSync(fd);
  }
}

/**
 * Async variant built on FileHandle reads (does not block the event loop on huge files).
 */
export async function scanJsonlFile(filePath, opts = {}) {
  const { start = 0, chunkBytes = DEFAULT_CHUNK_BYTES, maxLineBytes = DEFAULT_MAX_LINE_BYTES, final = false, onLine } = opts;
  const fh = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const { size } = await fh.stat();
    let pos = Math.min(Math.max(0, Math.floor(Number(start) || 0)), size);
    let skipFirstPartial = false;
    if (pos > 0) {
      const one = Buffer.alloc(1);
      const { bytesRead } = await fh.read(one, 0, 1, pos - 1);
      skipFirstPartial = !(bytesRead === 1 && isLineTerminatorByte(one[0]));
    }
    const splitter = new JsonlByteSplitter({ startOffset: pos, maxLineBytes, skipFirstPartial });
    const buf = Buffer.allocUnsafe(Math.max(1, Math.floor(chunkBytes) || DEFAULT_CHUNK_BYTES));
    const emit = typeof onLine === "function" ? onLine : () => {};
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (bytesRead <= 0) break;
      splitter.push(buf.subarray(0, bytesRead), emit);
      pos += bytesRead;
    }
    if (final) splitter.finish(emit);
    return { committedOffset: splitter.committedOffset, resumeOffset: splitter.resumeOffset, size, ...splitter.stats };
  } finally {
    await fh.close();
  }
}

export const STREAM_VENDORS = ["claude", "codex", "antigravity", "magpie"];

/**
 * Bind a vendor line parser (with its own per-file state) to a context.
 * Returns `(line) => event | null`.
 */
export function createVendorLineParser(vendor, context = {}) {
  switch (vendor) {
    case "claude":
      return (line) => parseClaudeJsonlLine(line, context);
    case "codex": {
      const st = createCodexParserState(context.codexState);
      const fn = (line) => parseCodexJsonlLine(line, st, context);
      fn.state = st;
      return fn;
    }
    case "antigravity": {
      const st = createAntigravityParserState(context.antigravityState);
      const fn = (line) => parseAntigravityTranscriptLine(line, st, context);
      fn.state = st;
      return fn;
    }
    case "magpie":
      return (line) => parseMagpieUsageLine(line, context);
    default:
      throw new Error(`unknown vendor: ${vendor}`);
  }
}

/** Stream-parse a whole JSONL file into usage events with constant memory per chunk. */
export function parseJsonlFileStream(filePath, vendor, context = {}, opts = {}) {
  const parse = createVendorLineParser(vendor, context);
  const events = [];
  const scan = scanJsonlFileSync(filePath, {
    ...opts,
    final: opts.final !== false,
    onLine: (line) => {
      const ev = parse(line);
      if (ev) events.push(ev);
    },
  });
  return { events, scan };
}

/** Whole-file reference: read everything, decode once, split, parse. */
export function parseJsonlWhole(textOrBuffer, vendor, context = {}, { maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {}) {
  const text = Buffer.isBuffer(textOrBuffer) ? textOrBuffer.toString("utf8") : String(textOrBuffer ?? "");
  const parse = createVendorLineParser(vendor, context);
  const events = [];
  for (const line of splitJsonlText(text, { maxLineBytes })) {
    const ev = parse(line);
    if (ev) events.push(ev);
  }
  return events;
}
