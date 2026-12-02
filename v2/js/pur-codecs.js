/* PureRef Web Editor v2 — Codecs, SQLite In-Place Mutator & Exporters
 * Works in both Browser (window.PurCodecs) and Node.js (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PurCodecs = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SQLITE_MAGIC = new Uint8Array([
    83, 81, 76, 105, 116, 101, 32, 102, 111, 114, 109, 97, 116, 32, 51, 0
  ]); // "SQLite format 3\0"

  const utf8Decoder = new TextDecoder('utf-8');
  const utf8Encoder = new TextEncoder();

  // ---------------------------------------------------------------------------
  // Byte & Buffer helpers
  // ---------------------------------------------------------------------------
  function readU16BE(buf, off) {
    return (buf[off] << 8) | buf[off + 1];
  }
  function readU32BE(buf, off) {
    return (
      buf[off] * 0x1000000 +
      ((buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3])
    );
  }
  function readU64BE(buf, off) {
    return readU32BE(buf, off) * 0x100000000 + readU32BE(buf, off + 4);
  }
  function readF64BE(buf, off) {
    return new DataView(buf.buffer, buf.byteOffset + off, 8).getFloat64(0, false);
  }
  function writeU16BE(buf, off, val) {
    buf[off] = (val >>> 8) & 0xff;
    buf[off + 1] = val & 0xff;
  }
  function writeU32BE(buf, off, val) {
    buf[off] = (val >>> 24) & 0xff;
    buf[off + 1] = (val >>> 16) & 0xff;
    buf[off + 2] = (val >>> 8) & 0xff;
    buf[off + 3] = val & 0xff;
  }
  function writeF64BE(buf, off, val) {
    new DataView(buf.buffer, buf.byteOffset + off, 8).setFloat64(0, val, false);
  }

  function toUint8Array(val) {
    if (val == null) return null;
    if (val instanceof Uint8Array) return val;
    if (val instanceof ArrayBuffer) return new Uint8Array(val);
    if (ArrayBuffer.isView(val)) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
    if (typeof val === 'string') {
      const out = new Uint8Array(val.length);
      for (let i = 0; i < val.length; i++) {
        const code = val.charCodeAt(i);
        if (code > 255) return utf8Encoder.encode(val);
        out[i] = code;
      }
      return out;
    }
    return null;
  }

  function bytesToLatin1(bytes) {
    if (!bytes) return '';
    // Build in chunks to avoid call stack limits on large stroke blobs
    let out = '';
    const CHUNK = 8192;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
    }
    return out;
  }

  function writeU64BE(buf, off, val) {
    const hi = Math.floor(val / 0x100000000);
    const lo = val >>> 0;
    writeU32BE(buf, off, hi);
    writeU32BE(buf, off + 4, lo);
  }

  // PureRef 2.x outer container unwrapper & rewrapper:
  // PureRef 2.x stores a Qt QDataStream header + JPEG thumbnail of length H at bytes [0..H-1],
  // SQLite bytes [H..sqliteDbSize-1] in place at [H..sqliteDbSize-1], and moves SQLite bytes
  // [0..H-1] (starting with "SQLite format 3\0") to the end of the file at [sqliteDbSize..fileSize-1].
  function findSqliteMagicOffset(bytes) {
    if (!bytes || bytes.length < 100) return -1;
    if (indexOfBytes(bytes.subarray(0, 16), SQLITE_MAGIC) === 0) return 0;
    const tailStart = Math.max(0, bytes.length - 2 * 1024 * 1024);
    const tailHit = indexOfBytes(bytes, SQLITE_MAGIC, tailStart);
    if (tailHit >= 0) return tailHit;
    return indexOfBytes(bytes, SQLITE_MAGIC, 0);
  }

  function locateHeaderDbSizeOffset(headerBytes, expectedDbSize) {
    if (!headerBytes || headerBytes.length < 22) return null;
    const fmtLen = readU32BE(headerBytes, 0);
    if (fmtLen >= 2 && fmtLen <= 64 && fmtLen % 2 === 0 && 4 + fmtLen + 12 <= headerBytes.length) {
      const candidate = 4 + fmtLen + 4; // QString(formatVer) + u32(0) + u64(sqliteDbSize)
      if (readU64BE(headerBytes, candidate) === expectedDbSize) {
        return candidate;
      }
    }
    // Fallback scan for exact u64 match in first 128 bytes of header
    const limit = Math.min(headerBytes.length - 8, 128);
    for (let off = 0; off <= limit; off += 2) {
      if (readU64BE(headerBytes, off) === expectedDbSize) return off;
    }
    return null;
  }

  function unwrapPur2Container(fileBytes, { inPlace = false } = {}) {
    const sqliteOff = findSqliteMagicOffset(fileBytes);
    if (sqliteOff < 0) {
      throw new Error('No SQLite PureRef 2.x database found in this file.');
    }
    if (sqliteOff === 0) {
      return { dbBytes: fileBytes, container: null };
    }
    const headerLen = fileBytes.length - sqliteOff;
    // Standard PureRef 2.x displaced-prefix layout:
    // header [0..headerLen-1], body [headerLen..sqliteOff-1], displaced SQLite start [sqliteOff..end]
    if (headerLen >= 100 && headerLen < sqliteOff) {
      const headerBytes = fileBytes.slice(0, headerLen);
      let dbBytes;
      if (inPlace) {
        const tailBytes = fileBytes.slice(sqliteOff);
        fileBytes.set(tailBytes, 0);
        dbBytes = fileBytes.subarray(0, sqliteOff);
      } else {
        dbBytes = new Uint8Array(sqliteOff);
        dbBytes.set(fileBytes.subarray(sqliteOff), 0);
        dbBytes.set(fileBytes.subarray(headerLen, sqliteOff), headerLen);
      }
      const dbSizeOffset = locateHeaderDbSizeOffset(headerBytes, sqliteOff);
      return {
        dbBytes,
        container: {
          kind: 'pur2-displaced',
          headerBytes,
          dbSizeOffset
        }
      };
    }
    // Fallback: simple prefixed SQLite DB
    return {
      dbBytes: fileBytes.subarray(sqliteOff),
      container: {
        kind: 'prefix',
        prefixBytes: fileBytes.slice(0, sqliteOff)
      }
    };
  }

  function rewrapPur2Container(dbBytes, container) {
    if (!container) return dbBytes;
    if (container.kind === 'pur2-displaced') {
      const H = container.headerBytes.length;
      if (dbBytes.length < H) {
        throw new Error('Exported SQLite database is smaller than PureRef container header.');
      }
      const header = new Uint8Array(container.headerBytes);
      if (container.dbSizeOffset != null) {
        writeU64BE(header, container.dbSizeOffset, dbBytes.length);
      }
      const out = new Uint8Array(dbBytes.length + H);
      out.set(header, 0);
      out.set(dbBytes.subarray(H), H);
      out.set(dbBytes.subarray(0, H), dbBytes.length);
      return out;
    }
    if (container.kind === 'prefix' && container.prefixBytes?.length) {
      return concatBytes([container.prefixBytes, dbBytes]);
    }
    return dbBytes;
  }

  function indexOfBytes(haystack, needle, start = 0) {
    const end = haystack.length - needle.length;
    outer: for (let i = start; i <= end; i++) {
      if (haystack[i] !== needle[0]) continue;
      for (let j = 1; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  function indexOfAscii(haystack, str, start = 0) {
    const first = str.charCodeAt(0);
    const end = haystack.length - str.length;
    outer: for (let i = start; i <= end; i++) {
      if (haystack[i] !== first) continue;
      for (let j = 1; j < str.length; j++) {
        if (haystack[i + j] !== str.charCodeAt(j)) continue outer;
      }
      return i;
    }
    return -1;
  }

  function concatBytes(chunks) {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.length;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Pure-JS MD5 (RFC 1321) — required for PureRef 2.x images.checksum
  // ---------------------------------------------------------------------------
  const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
  ];
  const MD5_K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  function md5Hex(bytes) {
    const len = bytes.length;
    const bitLen = len * 8;
    const padLen = ((len + 8) >>> 6) * 64 + 64;
    const buf = new Uint8Array(padLen);
    buf.set(bytes, 0);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLen >>> 0, true);
    dv.setUint32(padLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    const M = new Uint32Array(16);

    for (let off = 0; off < padLen; off += 64) {
      for (let j = 0; j < 16; j++) M[j] = dv.getUint32(off + j * 4, true);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) {
          F = (B & C) | (~B & D);
          g = i;
        } else if (i < 32) {
          F = (D & B) | (~D & C);
          g = (5 * i + 1) & 15;
        } else if (i < 48) {
          F = B ^ C ^ D;
          g = (3 * i + 5) & 15;
        } else {
          F = C ^ (B | ~D);
          g = (7 * i) & 15;
        }
        const sum = (A + F + MD5_K[i] + M[g]) >>> 0;
        const s = MD5_S[i];
        const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
        A = D;
        D = C;
        C = B;
        B = (B + rot) >>> 0;
      }
      a0 = (a0 + A) >>> 0;
      b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0;
      d0 = (d0 + D) >>> 0;
    }

    const out = new Uint8Array(16);
    const outDv = new DataView(out.buffer);
    outDv.setUint32(0, a0, true);
    outDv.setUint32(4, b0, true);
    outDv.setUint32(8, c0, true);
    outDv.setUint32(12, d0, true);
    let hex = '';
    for (let i = 0; i < 16; i++) hex += out[i].toString(16).padStart(2, '0');
    return hex;
  }

  // ---------------------------------------------------------------------------
  // 2D Affine Matrix Math (matches PureRef / Qt QTransform)
  // Matrix is [a, b, c, d, e, f] where:
  //   x' = a*x + c*y + e
  //   y' = b*x + d*y + f
  // ---------------------------------------------------------------------------
  const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0];

  function applyMatrix(m, x, y) {
    return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
  }

  // Matches v1 S(e, t): applies m1 first, then m2
  function mulMatrix(m1, m2) {
    const [a1, b1, c1, d1, e1, f1] = m1;
    const [a2, b2, c2, d2, e2, f2] = m2;
    return [
      a1 * a2 + b1 * c2,
      a1 * b2 + b1 * d2,
      c1 * a2 + d1 * c2,
      c1 * b2 + d1 * d2,
      e1 * a2 + f1 * c2 + e2,
      e1 * b2 + f1 * d2 + f2
    ];
  }

  function invertMatrix(m) {
    const det = m[0] * m[3] - m[1] * m[2];
    if (!det || !Number.isFinite(det)) return null;
    const a = m[3] / det;
    const b = -m[1] / det;
    const c = -m[2] / det;
    const d = m[0] / det;
    return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
  }

  function decomposeMatrix(m) {
    const [a, b, c, d, e, f] = m;
    const det = a * d - b * c;
    const sx = Math.hypot(a, b) || 1;
    let sy = Math.hypot(c, d) || 1;
    if (det < 0) sy = -sy;
    const rotRad = Math.atan2(b, a);
    return {
      tx: e,
      ty: f,
      sx,
      sy,
      rotRad,
      rotDeg: (rotRad * 180) / Math.PI,
      flipped: det < 0
    };
  }

  function composeMatrix({ tx = 0, ty = 0, sx = 1, sy = 1, rotRad = 0 }) {
    const cos = Math.cos(rotRad);
    const sin = Math.sin(rotRad);
    return [sx * cos, sx * sin, -sy * sin, sy * cos, tx, ty];
  }

  function matrixScale(m) {
    return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
  }

  // ---------------------------------------------------------------------------
  // Geometry & Bounds helpers
  // ---------------------------------------------------------------------------
  function emptyBounds() {
    return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  }
  function validBounds(b) {
    return [b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite);
  }
  function addPoint(b, x, y) {
    if (x < b.minX) b.minX = x;
    if (y < b.minY) b.minY = y;
    if (x > b.maxX) b.maxX = x;
    if (y > b.maxY) b.maxY = y;
  }
  function rectBounds(r) {
    return { minX: r.x, minY: r.y, maxX: r.x + r.width, maxY: r.y + r.height };
  }
  function toRect(b) {
    return { x: b.minX, y: b.minY, width: b.maxX - b.minX, height: b.maxY - b.minY };
  }
  function includeTransformed(target, b, m) {
    if (!validBounds(b)) return;
    const corners = [
      [b.minX, b.minY],
      [b.maxX, b.minY],
      [b.maxX, b.maxY],
      [b.minX, b.maxY]
    ];
    for (const [x, y] of corners) {
      addPoint(target, x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]);
    }
  }

  let _measureCtx = null;
  function localBounds(item) {
    if (item.kind === 'image') return item.clip;
    if (item.kind === 'drawing' || item.kind === 'group') {
      return item.bounds || { x: -40, y: -40, width: 80, height: 80 };
    }
    const fontSize = item.fontSize || 22;
    const pad = fontSize * 0.25;
    if (typeof document !== 'undefined' && !_measureCtx) {
      const c = document.createElement('canvas');
      _measureCtx = c.getContext('2d');
    }
    const font =
      typeof getComputedStyle === 'function' && typeof document !== 'undefined' && document.body
        ? getComputedStyle(document.body).fontFamily || 'sans-serif'
        : 'sans-serif';
    if (_measureCtx) {
      _measureCtx.font = `${item.italic ? 'italic ' : ''}${item.bold ? 700 : 400} ${fontSize}px ${font}`;
    }
    const textLines = (item.text || ' ').split('\n');
    const widths = textLines.map((line) =>
      _measureCtx ? _measureCtx.measureText(line).width : line.length * fontSize * 0.6
    );
    const width = item.width ?? Math.max(20, ...widths) + pad * 2;
    const lines = widths.reduce(
      (sum, w) => sum + (item.width ? Math.max(1, Math.ceil(w / Math.max(1, width - pad * 2))) : 1),
      0
    );
    const height = Math.max(1, lines) * fontSize * 1.3 + pad * 2;
    return { x: -width / 2, y: -height / 2, width, height };
  }

  function itemWorldBounds(item) {
    const r = localBounds(item);
    const b = emptyBounds();
    includeTransformed(b, rectBounds(r), item.matrix);
    return b;
  }

  // ---------------------------------------------------------------------------
  // Color helpers (#AARRGGBB <-> CSS)
  // ---------------------------------------------------------------------------
  function argbToCss(value) {
    if (typeof value !== 'string') return null;
    const hex = value.trim().replace(/^#/, '');
    if (/^[0-9a-f]{8}$/i.test(hex)) {
      if (parseInt(hex.slice(0, 2), 16) === 0) return null;
      return '#' + hex.slice(2) + hex.slice(0, 2);
    }
    return /^[0-9a-f]{6}$/i.test(hex) ? '#' + hex : null;
  }

  function cssToArgb(cssColor, alphaOverride) {
    if (!cssColor) return '#00000000';
    const trimmed = cssColor.trim();
    const hex = trimmed.replace(/^#/, '');
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      const a = alphaOverride == null ? 255 : Math.round(Math.min(1, Math.max(0, alphaOverride)) * 255);
      return '#' + a.toString(16).padStart(2, '0') + hex.toLowerCase();
    }
    if (/^[0-9a-f]{8}$/i.test(hex)) {
      const rgb = hex.slice(0, 6).toLowerCase();
      const aa =
        alphaOverride == null
          ? hex.slice(6, 8).toLowerCase()
          : Math.round(Math.min(1, Math.max(0, alphaOverride)) * 255)
              .toString(16)
              .padStart(2, '0');
      return '#' + aa + rgb;
    }
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(trimmed);
    if (m) {
      const r = Math.min(255, Math.max(0, Math.round(Number(m[1]))));
      const g = Math.min(255, Math.max(0, Math.round(Number(m[2]))));
      const b = Math.min(255, Math.max(0, Math.round(Number(m[3]))));
      const a =
        alphaOverride != null
          ? Math.round(Math.min(1, Math.max(0, alphaOverride)) * 255)
          : m[4] != null
          ? Math.round(Math.min(1, Math.max(0, Number(m[4]))) * 255)
          : 255;
      return (
        '#' +
        a.toString(16).padStart(2, '0') +
        r.toString(16).padStart(2, '0') +
        g.toString(16).padStart(2, '0') +
        b.toString(16).padStart(2, '0')
      );
    }
    return '#ff000000';
  }

  function parseCssColor(cssColor) {
    if (!cssColor) return { r: 255, g: 255, b: 255, a: 1 };
    const trimmed = cssColor.trim();
    const hex = trimmed.replace(/^#/, '');
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: 1
      };
    }
    if (/^[0-9a-f]{8}$/i.test(hex)) {
      return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16),
        a: parseInt(hex.slice(6, 8), 16) / 255
      };
    }
    const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(trimmed);
    if (m) {
      return {
        r: Math.min(255, Math.max(0, Number(m[1]))),
        g: Math.min(255, Math.max(0, Number(m[2]))),
        b: Math.min(255, Math.max(0, Number(m[3]))),
        a: m[4] != null ? Math.min(1, Math.max(0, Number(m[4]))) : 1
      };
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  }

  // ---------------------------------------------------------------------------
  // Qt Binary Codecs: QTransform, QSizeF, QRectF, QPainterPath, Strokes
  // ---------------------------------------------------------------------------
  function readQTransformAt(buf, off) {
    if (off < 0 || off + 72 > buf.length) return null;
    const n = new Array(9);
    for (let i = 0; i < 9; i++) n[i] = readF64BE(buf, off + i * 8);
    if (
      ![n[0], n[1], n[3], n[4], n[6], n[7]].every((v) => Number.isFinite(v) && Math.abs(v) < 1e9) ||
      Math.abs(n[2]) > 1e-9 ||
      Math.abs(n[5]) > 1e-9 ||
      Math.abs(n[8] - 1) > 1e-9
    ) {
      return null;
    }
    return [n[0], n[1], n[3], n[4], n[6], n[7]];
  }

  function findQTransform(buf) {
    if (!buf || buf.length < 72) return null;
    for (let off = 0; off + 72 <= buf.length; off++) {
      const m = readQTransformAt(buf, off);
      if (m) return { offset: off, matrix: m };
    }
    return null;
  }

  function writeQTransformAt(buf, off, matrix) {
    const vals = [matrix[0], matrix[1], 0, matrix[2], matrix[3], 0, matrix[4], matrix[5], 1];
    for (let i = 0; i < 9; i++) writeF64BE(buf, off + i * 8, vals[i]);
  }

  function encodeQTransform(matrix, templateBlob, knownOffset) {
    if (templateBlob && templateBlob.length >= 72) {
      const off = knownOffset != null ? knownOffset : findQTransform(templateBlob)?.offset;
      if (off != null && off + 72 <= templateBlob.length) {
        const out = new Uint8Array(templateBlob);
        writeQTransformAt(out, off, matrix);
        return out;
      }
    }
    // Standard Qt QVariant(QTransform): type 80 (Qt5 QMetaType::QTransform), isNull=0, 9 doubles
    const out = new Uint8Array(5 + 72);
    writeU32BE(out, 0, 80);
    out[4] = 0;
    writeQTransformAt(out, 5, matrix);
    return out;
  }

  function findQSizeF(buf) {
    if (!buf || buf.length < 16) return null;
    const valid = (v) => Number.isFinite(v) && Math.abs(v) < 1e7 && (v >= 1 || v === -1);
    for (let off = 0; off + 16 <= buf.length; off++) {
      const w = readF64BE(buf, off);
      const h = readF64BE(buf, off + 8);
      if (valid(w) && valid(h)) {
        return { offset: off, width: w >= 1 ? w : null, height: h >= 1 ? h : null };
      }
    }
    return null;
  }

  function encodeQSizeF(width, height, templateBlob, knownOffset) {
    const wVal = width != null && width >= 1 ? width : -1;
    const hVal = height != null && height >= 1 ? height : -1;
    if (templateBlob && templateBlob.length >= 16) {
      const off = knownOffset != null ? knownOffset : findQSizeF(templateBlob)?.offset;
      if (off != null && off + 16 <= templateBlob.length) {
        const out = new Uint8Array(templateBlob);
        writeF64BE(out, off, wVal);
        writeF64BE(out, off + 8, hVal);
        return out;
      }
    }
    // Standard Qt QVariant(QSizeF): type 22 (QMetaType::QSizeF), isNull=0, 2 doubles
    const out = new Uint8Array(5 + 16);
    writeU32BE(out, 0, 22);
    out[4] = 0;
    writeF64BE(out, 5, wVal);
    writeF64BE(out, 13, hVal);
    return out;
  }

  function findQRectF(buf) {
    if (!buf || buf.length < 32) return null;
    const ok = (v) => Number.isFinite(v) && Math.abs(v) < 1e12;
    for (let off = 0; off + 32 <= buf.length; off++) {
      const x = readF64BE(buf, off);
      const y = readF64BE(buf, off + 8);
      const w = readF64BE(buf, off + 16);
      const h = readF64BE(buf, off + 24);
      if ([x, y, w, h].every(ok) && w > 1 && h > 1) {
        return { offset: off, rect: { x, y, width: w, height: h } };
      }
    }
    return null;
  }

  function patchQRectF(templateBlob, rect, knownOffset) {
    if (!templateBlob || templateBlob.length < 32 || !rect) return templateBlob;
    const off = knownOffset != null ? knownOffset : findQRectF(templateBlob)?.offset;
    if (off == null || off + 32 > templateBlob.length) return templateBlob;
    const out = new Uint8Array(templateBlob);
    writeF64BE(out, off, rect.x);
    writeF64BE(out, off + 8, rect.y);
    writeF64BE(out, off + 16, rect.width);
    writeF64BE(out, off + 24, rect.height);
    return out;
  }

  function decodePainterPathElements(buf, off) {
    if (off + 4 > buf.length) return [];
    const count = Math.min(readU32BE(buf, off), 100000);
    const pts = [];
    for (let i = 0, p = off + 4; i < count && p + 20 <= buf.length; i++, p += 20) {
      const x = readF64BE(buf, p + 4);
      const y = readF64BE(buf, p + 12);
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    }
    return pts;
  }

  function decodePainterPathBlob(buf) {
    if (!buf || buf.length < 16) return { points: [], headerBytes: null };
    const idx = indexOfAscii(buf, 'QPainterPath');
    if (idx < 0) return { points: [], headerBytes: null };
    let dataOff = idx + 12;
    if (buf[dataOff] === 0) dataOff++;
    return {
      points: decodePainterPathElements(buf, dataOff),
      headerBytes: buf.slice(0, dataOff)
    };
  }

  function encodePainterPathBlob(points, templateBlob) {
    let prefix;
    if (templateBlob) {
      const idx = indexOfAscii(templateBlob, 'QPainterPath');
      if (idx >= 0) {
        let end = idx + 12;
        if (templateBlob[end] === 0) end++;
        prefix = templateBlob.slice(0, end);
      }
    }
    if (!prefix) {
      const marker = utf8Encoder.encode('QPainterPath\0');
      prefix = new Uint8Array(4 + 1 + 4 + marker.length);
      writeU32BE(prefix, 0, 1024); // QVariant::UserType
      prefix[4] = 0;
      writeU32BE(prefix, 5, marker.length);
      prefix.set(marker, 9);
    }
    const hasPoints = points && points.length > 0;
    const bodyLen = 4 + (hasPoints ? points.length * 20 + 8 : 0);
    const out = new Uint8Array(prefix.length + bodyLen);
    out.set(prefix, 0);
    let pos = prefix.length;
    writeU32BE(out, pos, hasPoints ? points.length : 0);
    pos += 4;
    if (hasPoints) {
      for (let i = 0; i < points.length; i++) {
        writeU32BE(out, pos, i === 0 ? 0 : 1); // 0=MoveTo, 1=LineTo
        writeF64BE(out, pos + 4, points[i][0]);
        writeF64BE(out, pos + 12, points[i][1]);
        pos += 20;
      }
      writeU32BE(out, pos, 0); // cPosition
      writeU32BE(out, pos + 4, 0); // OddEvenFill
    }
    return out;
  }

  function rectToClipPoints(rect) {
    const x1 = rect.x;
    const y1 = rect.y;
    const x2 = rect.x + rect.width;
    const y2 = rect.y + rect.height;
    return [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
      [x1, y1]
    ];
  }

  // PureRef 2.1 version-100 Qt Stroke decoder & encoder
  function decodeStrokes(bytes) {
    if (!(bytes instanceof Uint8Array)) throw Error('Missing drawing data');
    const marker = utf8Encoder.encode('QList<GraphicsDrawItem::Stroke>');
    let offset = -1;
    for (let i = 0; i + marker.length < Math.min(bytes.length, 128); i++) {
      if (marker.every((v, j) => bytes[i + j] === v) && bytes[i + marker.length] === 0) {
        offset = i + marker.length + 1;
        break;
      }
    }
    if (offset < 0) throw Error('Unknown drawing format');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const need = (n) => {
      if (offset + n > bytes.length) throw Error('Truncated drawing');
    };
    const byte = () => {
      need(1);
      return view.getUint8(offset++);
    };
    const u16 = () => {
      need(2);
      const v = view.getUint16(offset, false);
      offset += 2;
      return v;
    };
    const u32 = () => {
      need(4);
      const v = view.getUint32(offset, false);
      offset += 4;
      return v;
    };
    const number = () => {
      need(8);
      const v = view.getFloat64(offset, false);
      offset += 8;
      if (!Number.isFinite(v) || Math.abs(v) > 1e12) throw Error('Invalid drawing coordinate');
      return v;
    };
    const count = u32();
    const strokes = [];
    const bounds = emptyBounds();
    if (count > 100000 || count > (bytes.length - offset) / 44) {
      throw Error('Invalid stroke count');
    }
    for (let i = 0; i < count; i++) {
      if (byte() !== 100) throw Error('Unsupported stroke version');
      if (byte() !== 1) throw Error('Unsupported stroke color space');
      const alpha = u16() / 65535;
      const red = u16() / 257;
      const green = u16() / 257;
      const blue = u16() / 257;
      u16(); // padding
      const width = number();
      const length = u32();
      const points = [];
      if (width <= 0 || width > 1e7 || length > 1000000 || length > (bytes.length - offset) / 20) {
        throw Error('Invalid stroke size');
      }
      for (let j = 0; j < length; j++) points.push({ type: u32(), x: number(), y: number() });
      if (length) {
        u32();
        const fillRule = u32();
        if (fillRule > 1) throw Error('Invalid path fill rule');
      }
      number();
      number(); // original start point
      if (u32() !== 0) throw Error('Unsupported stroke style');
      const commands = [];
      const strokeBounds = emptyBounds();
      for (let j = 0; j < points.length; j++) {
        const p = points[j];
        if (j === 0 && p.type !== 0) throw Error('Path does not start with a move');
        if (p.type === 0 || p.type === 1) {
          commands.push([p.type === 0 ? 'M' : 'L', p.x, p.y]);
        } else if (p.type === 2 && points[j + 1]?.type === 3 && points[j + 2]?.type === 3) {
          const a = points[++j];
          const b = points[++j];
          commands.push(['C', p.x, p.y, a.x, a.y, b.x, b.y]);
        } else {
          throw Error('Invalid path element');
        }
      }
      for (const p of points) {
        addPoint(strokeBounds, p.x - width / 2, p.y - width / 2);
        addPoint(strokeBounds, p.x + width / 2, p.y + width / 2);
      }
      if (commands.length && validBounds(strokeBounds)) {
        includeTransformed(bounds, strokeBounds, IDENTITY_MATRIX);
        strokes.push({
          commands,
          d: commands.map((c) => c.join(' ')).join(' '),
          width,
          color: `rgba(${red},${green},${blue},${alpha})`
        });
      }
    }
    if (offset !== bytes.length) throw Error('Unrecognized drawing extension');
    return { strokes, bounds: validBounds(bounds) ? toRect(bounds) : null };
  }

  function encodeStrokes(strokes, templateBlob) {
    let prefix;
    const marker = utf8Encoder.encode('QList<GraphicsDrawItem::Stroke>\0');
    if (templateBlob) {
      const idx = indexOfBytes(templateBlob, marker);
      if (idx >= 0) prefix = templateBlob.slice(0, idx + marker.length);
    }
    if (!prefix) {
      prefix = new Uint8Array(4 + 1 + 4 + marker.length);
      writeU32BE(prefix, 0, 1024); // QVariant::UserType
      prefix[4] = 0;
      writeU32BE(prefix, 5, marker.length);
      prefix.set(marker, 9);
    }

    const chunks = [prefix];
    const countBuf = new Uint8Array(4);
    writeU32BE(countBuf, 0, strokes.length);
    chunks.push(countBuf);

    for (const stroke of strokes) {
      const rgba = parseCssColor(stroke.color);
      const pts = [];
      for (const cmd of stroke.commands) {
        if (cmd[0] === 'M') pts.push([0, cmd[1], cmd[2]]);
        else if (cmd[0] === 'L') pts.push([1, cmd[1], cmd[2]]);
        else if (cmd[0] === 'C') {
          pts.push([2, cmd[1], cmd[2]]);
          pts.push([3, cmd[3], cmd[4]]);
          pts.push([3, cmd[5], cmd[6]]);
        }
      }
      const startX = pts.length ? pts[0][1] : 0;
      const startY = pts.length ? pts[0][2] : 0;
      const strokeLen =
        2 + 10 + 8 + 4 + pts.length * 20 + (pts.length ? 8 : 0) + 16 + 4;
      const buf = new Uint8Array(strokeLen);
      let pos = 0;
      buf[pos++] = 100; // version 100
      buf[pos++] = 1; // QColor::Rgb
      writeU16BE(buf, pos, Math.round(Math.min(1, Math.max(0, rgba.a)) * 65535));
      pos += 2;
      writeU16BE(buf, pos, Math.round(Math.min(255, Math.max(0, rgba.r)) * 257));
      pos += 2;
      writeU16BE(buf, pos, Math.round(Math.min(255, Math.max(0, rgba.g)) * 257));
      pos += 2;
      writeU16BE(buf, pos, Math.round(Math.min(255, Math.max(0, rgba.b)) * 257));
      pos += 2;
      writeU16BE(buf, pos, 0); // padding
      pos += 2;
      writeF64BE(buf, pos, Math.max(0.1, Number(stroke.width) || 4));
      pos += 8;
      writeU32BE(buf, pos, pts.length);
      pos += 4;
      for (const [type, x, y] of pts) {
        writeU32BE(buf, pos, type);
        writeF64BE(buf, pos + 4, x);
        writeF64BE(buf, pos + 12, y);
        pos += 20;
      }
      if (pts.length) {
        writeU32BE(buf, pos, 0);
        writeU32BE(buf, pos + 4, 0);
        pos += 8;
      }
      writeF64BE(buf, pos, startX);
      writeF64BE(buf, pos + 8, startY);
      pos += 16;
      writeU32BE(buf, pos, 0); // solid line style
      chunks.push(buf);
    }
    return concatBytes(chunks);
  }

  function computeStrokesBounds(strokes) {
    const b = emptyBounds();
    for (const s of strokes) {
      const half = (s.width || 4) / 2;
      for (const cmd of s.commands) {
        for (let i = 1; i + 1 < cmd.length; i += 2) {
          addPoint(b, cmd[i] - half, cmd[i + 1] - half);
          addPoint(b, cmd[i] + half, cmd[i + 1] + half);
        }
      }
    }
    return validBounds(b) ? toRect(b) : null;
  }

  // ---------------------------------------------------------------------------
  // Qt Rich Text Note HTML parser & builder
  // ---------------------------------------------------------------------------
  const HTML_ENTITIES = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' '
  };

  function matchCssProp(html, prop) {
    const re = new RegExp(`(^|[^a-z0-9_-])${prop}\\s*:\\s*([^;>"]*)`, 'gi');
    return Array.from(html.matchAll(re), (m) => m[2].trim());
  }

  function parseNoteHtml(html, fallbackBg) {
    const raw = typeof html === 'string' ? html : '';
    const fontSizesFromTag = (tag) =>
      Array.from(raw.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'gi')), (m) =>
        matchCssProp(m[0], 'font-size')
          .map((v) => /^([\d.]+)px$/.exec(v)?.[1])
          .filter(Boolean)
          .map(Number)
      ).flat();

    const sizes = [...fontSizesFromTag('span'), ...fontSizesFromTag('p')];
    const fontSize = sizes.length ? Math.max(...sizes) : fontSizesFromTag('body')[0] ?? 22;
    const color = matchCssProp(raw, 'color')
      .filter((v) => /^#[0-9a-f]{3,8}$/i.test(v))
      .pop();
    const bgProp = matchCssProp(raw, 'background-color')
      .filter((v) => /^#[0-9a-f]{3,8}$/i.test(v))
      .pop();

    const plainText = raw
      .replace(/<head[\s\S]*?<\/head>/i, '')
      .replace(/<\/?([a-z0-9!]*)[^>]*>/gi, (_, tag) =>
        /^(br|p|li|div|tr)$/i.test(tag) ? '\n' : ''
      )
      .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (full, ent) => {
        if (ent[0] !== '#') return HTML_ENTITIES[ent.toLowerCase()] ?? full;
        const code =
          ent[1] === 'x' || ent[1] === 'X'
            ? parseInt(ent.slice(2), 16)
            : Number(ent.slice(1));
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
      })
      .split('\n')
      .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
      .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
      .join('\n')
      .trim();

    return {
      text: plainText,
      fontSize,
      color: color ?? '#ffffff',
      background: fallbackBg ?? bgProp ?? null,
      bold: matchCssProp(raw, 'font-weight').some((v) => v.includes('bold') || Number(v) >= 600),
      italic: matchCssProp(raw, 'font-style').some((v) => /italic|oblique/.test(v)),
      align: /align="center"/.test(raw)
        ? 'center'
        : /align="right"/.test(raw)
        ? 'right'
        : 'left'
    };
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildNoteHtml({
    text = '',
    fontSize = 22,
    color = '#ffffff',
    bold = false,
    italic = false,
    align = 'left'
  }) {
    const safeColor = /^#[0-9a-f]{3,8}$/i.test(color) ? color : '#ffffff';
    const safeSize = Math.max(6, Math.min(512, Number(fontSize) || 22));
    const safeAlign = align === 'center' || align === 'right' ? align : 'left';
    const alignAttr = safeAlign === 'left' ? '' : ` align="${safeAlign}"`;
    const spanStyle = [
      `font-size:${safeSize}px`,
      `color:${safeColor}`,
      bold ? 'font-weight:700' : 'font-weight:400',
      italic ? 'font-style:italic' : 'font-style:normal'
    ].join('; ');

    const lines = String(text).split(/\r?\n/);
    const paragraphs = lines
      .map((line) => {
        if (!line) {
          return `<p${alignAttr} style="-qt-paragraph-type:empty; margin-top:0px; margin-bottom:0px; margin-left:0px; margin-right:0px; -qt-block-indent:0; text-indent:0px;"><br /></p>`;
        }
        return `<p${alignAttr} style=" margin-top:0px; margin-bottom:0px; margin-left:0px; margin-right:0px; -qt-block-indent:0; text-indent:0px;"><span style="${spanStyle};">${escapeHtml(line)}</span></p>`;
      })
      .join('\n');

    return (
      `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.0//EN" "http://www.w3.org/TR/REC-html40/strict.dtd">\n` +
      `<html><head><meta name="qrichtext" content="1" /><style type="text/css">\n` +
      `p, li { white-space: pre-wrap; }\n` +
      `</style></head><body style=" font-family:'Sans Serif'; font-size:${safeSize}px; font-weight:${bold ? 700 : 400}; font-style:${italic ? 'italic' : 'normal'};">\n` +
      `${paragraphs}</body></html>`
    );
  }

  // ---------------------------------------------------------------------------
  // Image Format & Dimensions
  // ---------------------------------------------------------------------------
  const MIME_BY_EXT = {
    jpg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    tiff: 'image/tiff',
    avif: 'image/avif',
    heic: 'image/heic'
  };

  function detectImageFormat(bytes) {
    if (!bytes || bytes.length < 12) return null;
    const match = (off, s) => indexOfAscii(bytes.subarray(off, off + s.length), s) === 0;
    let ext = null;
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ext = 'jpg';
    else if (bytes[0] === 0x89 && match(1, 'PNG\r\n\x1a\n')) ext = 'png';
    else if (match(0, 'GIF8')) ext = 'gif';
    else if (match(0, 'RIFF') && match(8, 'WEBP')) ext = 'webp';
    else if (match(0, 'BM')) ext = 'bmp';
    else if (
      (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
    ) {
      ext = 'tiff';
    } else if (match(4, 'ftyp')) {
      const brand = utf8Decoder.decode(bytes.subarray(8, Math.min(bytes.length, 64)));
      if (/avif|avis|av01/.test(brand)) ext = 'avif';
      else if (/heic|heix|heim|heis|mif1/.test(brand)) ext = 'heic';
    }
    return ext ? { ext, mime: MIME_BY_EXT[ext] } : null;
  }

  function probeImageDimensions(bytes) {
    if (!bytes || bytes.length < 10) return { width: null, height: null };
    // PNG
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) };
    }
    // JPEG
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let off = 2;
      while (off + 9 < bytes.length) {
        if (bytes[off] !== 0xff) break;
        const marker = bytes[off + 1];
        if (marker === 0xff) {
          off++;
          continue;
        }
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: readU16BE(bytes, off + 7), height: readU16BE(bytes, off + 5) };
        }
        if (marker === 0xda || marker === 0xd9) break;
        off += 2 + readU16BE(bytes, off + 2);
      }
    }
    // GIF
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return {
        width: bytes[6] | (bytes[7] << 8),
        height: bytes[8] | (bytes[9] << 8)
      };
    }
    // BMP
    if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 26) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: dv.getInt32(18, true), height: Math.abs(dv.getInt32(22, true)) };
    }
    // WEBP
    if (
      bytes.length >= 30 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45
    ) {
      const chunk = utf8Decoder.decode(bytes.subarray(12, 16));
      if (chunk === 'VP8X') {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && bytes.length >= 30) {
        const w = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
        const h = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
        return { width: w, height: h };
      }
      if (chunk === 'VP8L' && bytes.length >= 25) {
        const b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h };
      }
    }
    return { width: null, height: null };
  }

  const EXT_ALIASES = {
    jpg: ['jpg', 'jpeg', 'jpe', 'jfif'],
    tiff: ['tif', 'tiff'],
    heic: ['heic', 'heif']
  };

  function assignImageFileNames(images) {
    const used = new Set();
    const padLen = Math.max(2, String(images.length).length);
    return images.map((img, idx) => {
      let base = `image-${String(idx + 1).padStart(padLen, '0')}`;
      let ext = img.ext || 'bin';
      if (img.source) {
        let s = img.source.trim();
        const urlMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/]*(\/[^?#]*)?/i.exec(s);
        if (urlMatch) s = urlMatch[1] ?? '';
        else if (/^[a-z][a-z0-9+.-]*:(?![\\/])/i.test(s)) s = '';
        let name = s.split(/[\\/]/).filter(Boolean).pop() ?? '';
        try {
          name = decodeURIComponent(name);
        } catch {}
        name = name
          .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_')
          .trim()
          .replace(/^\.+/, '')
          .replace(/[. ]+$/, '');
        if (name) {
          const dot = name.lastIndexOf('.');
          const rawExt = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
          const validExt = dot > 0 && /^[a-z0-9]{1,5}$/.test(rawExt);
          base = validExt ? name.slice(0, dot) : name;
          if (validExt && (EXT_ALIASES[ext] ?? [ext]).includes(rawExt)) {
            ext = name.slice(dot + 1);
          }
        }
      }
      if (base.length > 100) base = base.slice(0, 100);
      let fileName = `${base}.${ext}`;
      for (let n = 2; used.has(fileName.toLowerCase()); n++) {
        fileName = `${base}-${n}.${ext}`;
      }
      used.add(fileName.toLowerCase());
      return { ...img, fileName };
    });
  }

  function buildImageItemModel(imageId, matrix, points, crop, imageMeta, opacity) {
    let clip = null;
    if (points && points.length >= 3) {
      const xs = points.map((p) => p[0]);
      const ys = points.map((p) => p[1]);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const w = Math.max(...xs) - minX;
      const h = Math.max(...ys) - minY;
      if (w > 0 && h > 0) clip = { x: minX, y: minY, width: w, height: h };
    }
    const w = imageMeta.width ?? null;
    const h = imageMeta.height ?? null;
    const invCrop = crop ? invertMatrix(crop) : null;
    if (w && h && invCrop) {
      const imageMatrix = mulMatrix([1, 0, 0, 1, -w, -h], invCrop);
      return {
        kind: 'image',
        imageId,
        matrix,
        clip: clip ?? { x: -w / 2, y: -h / 2, width: w, height: h },
        width: w,
        height: h,
        imageMatrix,
        cropMatrix: crop,
        opacity
      };
    }
    const finalClip = clip ?? (w && h ? { x: -w / 2, y: -h / 2, width: w, height: h } : null);
    if (!finalClip) return null;
    return {
      kind: 'image',
      imageId,
      matrix,
      clip: finalClip,
      width: finalClip.width,
      height: finalClip.height,
      imageMatrix: [1, 0, 0, 1, finalClip.x, finalClip.y],
      cropMatrix: crop ?? null,
      opacity
    };
  }

  function sortItemsHierarchy(records) {
    const idSet = new Set(records.map((r) => r.id));
    const byParent = new Map();
    for (const r of records) {
      const p = idSet.has(r.parent) && r.parent !== r.id ? r.parent : -1;
      const list = byParent.get(p) ?? [];
      list.push(r);
      byParent.set(p, list);
    }
    const out = [];
    const seen = new Set();
    const visit = (parentId) => {
      const children = (byParent.get(parentId) ?? []).slice().sort((a, b) => a.z - b.z || a.id - b.id);
      for (const child of children) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child);
        visit(child.id);
      }
    };
    visit(-1);
    return out;
  }

  function finishGroups(items, recordsMap) {
    const byId = new Map(items.map((it) => [it.id, it]));
    const children = new Map();
    const cache = new Map();
    for (const rec of recordsMap.values()) {
      if (rec.parent === rec.id) continue;
      const list = children.get(rec.parent) ?? [];
      list.push(rec);
      children.set(rec.parent, list);
    }
    function subtree(id, seen = new Set()) {
      if (cache.has(id)) return cache.get(id);
      if (seen.has(id) || seen.size > 128) return emptyBounds();
      const next = new Set(seen);
      next.add(id);
      const item = byId.get(id);
      const bounds = emptyBounds();
      if (item && item.kind !== 'group') {
        includeTransformed(bounds, rectBounds(localBounds(item)), IDENTITY_MATRIX);
      }
      for (const child of children.get(id) ?? []) {
        if (child.localMatrix) {
          includeTransformed(bounds, subtree(child.id, next), child.localMatrix);
        }
      }
      if (item?.kind === 'group') {
        if (validBounds(bounds)) {
          const padding = 10;
          bounds.minX -= padding;
          bounds.minY -= padding;
          bounds.maxX += padding;
          bounds.maxY += padding;
          item.bounds = toRect(bounds);
          item.radius = 8;
        } else {
          item.bounds = { x: -60, y: -40, width: 120, height: 80 };
          item.radius = 8;
        }
      }
      cache.set(id, bounds);
      return bounds;
    }
    for (const item of items) {
      if (item.kind === 'group') subtree(item.id);
    }
    for (const item of items) {
      let effectiveOpacity = item.ownOpacity;
      const visited = new Set([item.id]);
      let parentId = recordsMap.get(item.id)?.parent;
      while (recordsMap.has(parentId) && !visited.has(parentId)) {
        visited.add(parentId);
        const pRec = recordsMap.get(parentId);
        effectiveOpacity *= pRec.opacity;
        parentId = pRec.parent;
      }
      item.opacity = effectiveOpacity;
    }
    return items;
  }

  // ---------------------------------------------------------------------------
  // Pur2Document — Live SQLite-backed Editable PureRef 2.x Board
  // ---------------------------------------------------------------------------
  class Pur2Document {
    constructor(db, container) {
      this.db = db;
      this.container = container || null;
      this.formatVersion = 2;
      this.editable = true;
      this.schemas = new Map();
      this.binaryAsText = new Map();
      this.templates = {
        transformBlob: null,
        transformOffset: null,
        imageTransformBlob: null,
        imageBoundsBlob: null,
        noteFixedSizeBlob: null,
        drawingStrokesBlob: null,
        itemDefaults: null,
        itemImageDefaults: null,
        itemNoteDefaults: null,
        itemGroupDefaults: null,
        itemDrawingDefaults: null,
        imageDefaults: null
      };
      this.metadataRow = null;
      this.itemRecords = new Map();
      this.imageMap = new Map();
      this.images = [];
      this.items = [];
      this.sceneRect = null;
      this.unsupportedDrawings = 0;
      this.missingCount = 0;
      this.dirty = false;
      this.undoStack = [];
      this.redoStack = [];
      this._introspectSchemas();
      this.reload();
    }

    static isSqlitePur(bytes) {
      return findSqliteMagicOffset(bytes) >= 0;
    }

    static open(SQL, fileBytes, opts) {
      if (!(fileBytes instanceof Uint8Array) || fileBytes.length < 100) {
        throw new Error('File is too small to be a PureRef 2.x board.');
      }
      const { dbBytes, container } = unwrapPur2Container(fileBytes, opts);
      const db = new SQL.Database(dbBytes);
      try {
        const tables = new Set();
        const res = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
        if (res[0]) {
          for (const row of res[0].values) tables.add(String(row[0]));
        }
        if (!tables.has('items') || !tables.has('images')) {
          db.close();
          throw new Error('SQLite database does not contain PureRef 2.x tables.');
        }
        return new Pur2Document(db, container);
      } catch (err) {
        try {
          db.close();
        } catch {}
        throw err;
      }
    }

    close() {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
    }

    _queryAll(sql, params = []) {
      const stmt = this.db.prepare(sql);
      try {
        if (params.length) stmt.bind(params);
        const rows = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        return rows;
      } finally {
        stmt.free();
      }
    }

    _queryOne(sql, params = []) {
      const rows = this._queryAll(sql, params);
      return rows.length ? rows[0] : null;
    }

    _exec(sql, params = []) {
      if (params.length) {
        this.db.run(sql, params);
      } else {
        this.db.run(sql);
      }
    }

    _introspectSchemas() {
      this.schemas.clear();
      const tables = this._queryAll("SELECT name FROM sqlite_master WHERE type='table'");
      for (const { name } of tables) {
        const cols = this._queryAll(`PRAGMA table_info("${String(name).replace(/"/g, '""')}")`);
        this.schemas.set(name, cols);
      }
    }

    hasTable(name) {
      return this.schemas.has(name);
    }

    hasColumn(table, col) {
      const cols = this.schemas.get(table);
      return !!cols && cols.some((c) => c.name === col);
    }

    _nextId(table) {
      const row = this._queryOne(`SELECT COALESCE(MAX(id), 0) AS maxId FROM "${table}"`);
      return (row ? Number(row.maxId) : 0) + 1;
    }

    _recordStorageFormat(table, col, val) {
      const key = `${table}.${col}`;
      if (this.binaryAsText.has(key) || val == null) return;
      if (typeof val === 'string') this.binaryAsText.set(key, true);
      else if (val instanceof Uint8Array) this.binaryAsText.set(key, false);
    }

    _encodeDbBinary(table, col, bytes) {
      if (bytes == null) return null;
      const key = `${table}.${col}`;
      const useText = this.binaryAsText.has(key)
        ? this.binaryAsText.get(key)
        : this.container?.kind === 'pur2-displaced';
      return useText ? bytesToLatin1(bytes) : bytes;
    }

    _nextSortOrder(itemId) {
      const sample = this.templates.itemDefaults?.sort_order;
      const sampleBytes = toUint8Array(sample);
      if (sampleBytes && indexOfAscii(sampleBytes, 'BigRational') >= 0) {
        // PureRef 2.x BigRational QVariant: [21B header][sign=1,0,len=1,num][sign=1,0,len=1,den=1]
        const out = new Uint8Array(sampleBytes);
        const markerEnd = indexOfAscii(out, 'BigRational') + 12; // includes '\0'
        if (markerEnd + 16 <= out.length) {
          writeU32BE(out, markerEnd + 12, Math.max(1, itemId));
        }
        return this._encodeDbBinary('items', 'sort_order', out);
      }
      if (sample instanceof Uint8Array) return new Uint8Array(sample);
      if (typeof sample === 'string') return String(itemId).padStart(Math.max(4, sample.length), '0');
      return Math.max(2, itemId + 1);
    }

    _buildDefaultValue(col, templateRow) {
      if (templateRow && col.name in templateRow && templateRow[col.name] !== undefined) {
        const v = templateRow[col.name];
        if (v instanceof Uint8Array) return new Uint8Array(v);
        return v;
      }
      if (col.dflt_value != null) {
        const raw = String(col.dflt_value).trim();
        if (/^'.*'$/.test(raw)) return raw.slice(1, -1);
        if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
      }
      if (!col.notnull) return null;
      const t = String(col.type || '').toUpperCase();
      if (t.includes('INT')) return 0;
      if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 0.0;
      if (t.includes('BLOB')) return new Uint8Array(0);
      return '';
    }

    _insertWithSchema(table, values, templateRow) {
      const cols = this.schemas.get(table);
      if (!cols) throw new Error(`Table "${table}" does not exist in this .pur file.`);
      const colNames = [];
      const params = [];
      for (const col of cols) {
        if (Object.prototype.hasOwnProperty.call(values, col.name)) {
          colNames.push(`"${col.name}"`);
          params.push(values[col.name]);
        } else if (col.pk && col.name === 'id') {
          continue; // autoincrement
        } else if (col.notnull || (templateRow && col.name in templateRow)) {
          colNames.push(`"${col.name}"`);
          params.push(this._buildDefaultValue(col, templateRow));
        }
      }
      const placeholders = colNames.map(() => '?').join(', ');
      this._exec(`INSERT INTO "${table}" (${colNames.join(', ')}) VALUES (${placeholders})`, params);
    }

    reload() {
      this.itemRecords.clear();
      this.imageMap.clear();
      this.unsupportedDrawings = 0;
      this.missingCount = 0;

      // 1. Metadata
      this.metadataRow = null;
      this.sceneRect = null;
      if (this.hasTable('metadata')) {
        const rows = this._queryAll('SELECT * FROM metadata LIMIT 1');
        if (rows.length) {
          this.metadataRow = rows[0];
          this._recordStorageFormat('metadata', 'scene_rect', rows[0].scene_rect);
          const rectBlob = toUint8Array(rows[0].scene_rect);
          if (rectBlob) {
            const found = findQRectF(rectBlob);
            if (found) this.sceneRect = found.rect;
          }
        }
      }

      // 2. Items
      const rawItems = this._queryAll('SELECT * FROM items');
      if (rawItems.length && !this.templates.itemDefaults) {
        this.templates.itemDefaults = rawItems[0];
      }
      for (const row of rawItems) {
        this._recordStorageFormat('items', 'transform', row.transform);
        this._recordStorageFormat('items', 'sort_order', row.sort_order);
        const tBlob = toUint8Array(row.transform);
        const parsedT = tBlob ? findQTransform(tBlob) : null;
        if (parsedT && !this.templates.transformBlob) {
          this.templates.transformBlob = new Uint8Array(tBlob);
          this.templates.transformOffset = parsedT.offset;
        }
        this.itemRecords.set(row.id, {
          id: row.id,
          parent: typeof row.parent === 'number' ? row.parent : -1,
          z: typeof row.z === 'number' && Number.isFinite(row.z) ? row.z : 0,
          opacity:
            typeof row.opacity === 'number' && Number.isFinite(row.opacity)
              ? Math.min(1, Math.max(0, row.opacity))
              : 1,
          localMatrix: parsedT ? parsedT.matrix : IDENTITY_MATRIX.slice(),
          rawTransform: tBlob ? new Uint8Array(tBlob) : null,
          transformOffset: parsedT ? parsedT.offset : null
        });
      }

      // 3. Images metadata (avoid duplicating giant blobs in JS objects; keep references or fetch lazily)
      const imgCols = this.schemas.get('images') || [];
      const hasDataCol = imgCols.some((c) => c.name === 'data');
      const metaSelectCols = imgCols
        .filter((c) => c.name !== 'data')
        .map((c) => `"${c.name}"`);
      if (hasDataCol) metaSelectCols.push('length("data") AS _data_len');
      const rawImages = this._queryAll(
        `SELECT ${metaSelectCols.join(', ')} FROM images ORDER BY id ASC`
      );
      if (rawImages.length && !this.templates.imageDefaults) {
        const fullSample = this._queryOne('SELECT * FROM images LIMIT 1');
        if (fullSample) {
          const copy = { ...fullSample };
          delete copy.data;
          this.templates.imageDefaults = copy;
        }
      }

      const rawImageItems = this.hasTable('items_images')
        ? this._queryAll('SELECT * FROM items_images')
        : [];
      if (rawImageItems.length && !this.templates.itemImageDefaults) {
        this.templates.itemImageDefaults = rawImageItems[0];
      }
      const imageItemsById = new Map();
      const referencedImageIds = new Set();
      for (const row of rawImageItems) {
        if (this.itemRecords.has(row.id)) referencedImageIds.add(row.image);
        this._recordStorageFormat('items_images', 'image_transform', row.image_transform);
        this._recordStorageFormat('items_images', 'image_bounds', row.image_bounds);
        const cropBlob = toUint8Array(row.image_transform);
        const boundsBlob = toUint8Array(row.image_bounds);
        const parsedCrop = cropBlob ? findQTransform(cropBlob) : null;
        const parsedBounds = boundsBlob ? decodePainterPathBlob(boundsBlob) : { points: [] };
        if (cropBlob && parsedCrop && !this.templates.imageTransformBlob) {
          this.templates.imageTransformBlob = new Uint8Array(cropBlob);
        }
        if (boundsBlob && parsedBounds.headerBytes && !this.templates.imageBoundsBlob) {
          this.templates.imageBoundsBlob = new Uint8Array(boundsBlob);
        }
        imageItemsById.set(row.id, {
          id: row.id,
          image: row.image,
          crop: parsedCrop ? parsedCrop.matrix : null,
          cropOffset: parsedCrop ? parsedCrop.offset : null,
          rawCrop: cropBlob ? new Uint8Array(cropBlob) : null,
          points: parsedBounds.points,
          rawBounds: boundsBlob ? new Uint8Array(boundsBlob) : null
        });
      }

      const imgList = [];
      for (const row of rawImages) {
        const size = Number(row._data_len || 0);
        if (size <= 0) {
          if (referencedImageIds.has(row.id)) this.missingCount++;
          continue;
        }
        // Peek first 64 bytes for format detection
        const headerRow = this._queryOne(
          'SELECT substr("data", 1, 64) AS hdr FROM images WHERE id = ?',
          [row.id]
        );
        const hdrBytes = toUint8Array(headerRow?.hdr);
        const detected = detectImageFormat(hdrBytes);
        const fmt = String(row.format || '')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '') || 'bin';
        const meta = {
          id: row.id,
          checksum: String(row.checksum || '').toLowerCase(),
          size,
          width: typeof row.width === 'number' && row.width > 0 ? row.width : null,
          height: typeof row.height === 'number' && row.height > 0 ? row.height : null,
          ext: detected?.ext ?? (fmt === 'jpeg' ? 'jpg' : fmt),
          mime: detected?.mime ?? 'application/octet-stream',
          source: typeof row.source === 'string' && row.source.trim() ? row.source.trim() : null
        };
        imgList.push(meta);
        this.imageMap.set(row.id, meta);
      }
      this.images = assignImageFileNames(imgList);
      for (const img of this.images) this.imageMap.set(img.id, img);

      // 4. Notes
      const notesById = new Map();
      if (this.hasTable('items_notes')) {
        const rawNotes = this._queryAll('SELECT * FROM items_notes');
        if (rawNotes.length && !this.templates.itemNoteDefaults) {
          this.templates.itemNoteDefaults = rawNotes[0];
        }
        for (const row of rawNotes) {
          this._recordStorageFormat('items_notes', 'fixed_size', row.fixed_size);
          const fsBlob = toUint8Array(row.fixed_size);
          const parsedSize = fsBlob ? findQSizeF(fsBlob) : null;
          if (fsBlob && parsedSize && !this.templates.noteFixedSizeBlob) {
            this.templates.noteFixedSizeBlob = new Uint8Array(fsBlob);
          }
          notesById.set(row.id, {
            html: typeof row.text === 'string' ? row.text : '',
            width: parsedSize ? parsedSize.width : null,
            height: parsedSize ? parsedSize.height : null,
            rawFixedSize: fsBlob ? new Uint8Array(fsBlob) : null,
            fixedSizeOffset: parsedSize ? parsedSize.offset : null,
            background: argbToCss(row.background_color)
          });
        }
      }

      // 5. Groups
      const groupsById = new Map();
      if (this.hasTable('items_groups')) {
        const rawGroups = this._queryAll('SELECT * FROM items_groups');
        if (rawGroups.length && !this.templates.itemGroupDefaults) {
          this.templates.itemGroupDefaults = rawGroups[0];
        }
        for (const row of rawGroups) {
          groupsById.set(row.id, {
            background: argbToCss(row.background_color)
          });
        }
      }

      // 6. Drawings
      const drawingsById = new Map();
      if (this.hasTable('items_drawings')) {
        const rawDrawings = this._queryAll('SELECT * FROM items_drawings');
        if (rawDrawings.length && !this.templates.itemDrawingDefaults) {
          this.templates.itemDrawingDefaults = rawDrawings[0];
        }
        for (const row of rawDrawings) {
          this._recordStorageFormat('items_drawings', 'strokes', row.strokes);
          const blob = toUint8Array(row.strokes);
          try {
            const decoded = decodeStrokes(blob);
            if (blob && !this.templates.drawingStrokesBlob) {
              this.templates.drawingStrokesBlob = new Uint8Array(blob);
            }
            drawingsById.set(row.id, { ...decoded, rawStrokes: blob ? new Uint8Array(blob) : null });
          } catch {
            this.unsupportedDrawings++;
          }
        }
      }

      // 7. Compute world transforms & assemble ordered items list
      const worldCache = new Map();
      const getWorldMatrix = (id) => {
        if (worldCache.has(id)) return worldCache.get(id);
        worldCache.set(id, null);
        const rec = this.itemRecords.get(id);
        if (!rec) return null;
        let m = rec.localMatrix;
        if (rec.parent !== id && this.itemRecords.has(rec.parent)) {
          const pm = getWorldMatrix(rec.parent);
          if (pm) m = mulMatrix(m, pm);
        }
        worldCache.set(id, m);
        return m;
      };

      const assembled = [];
      for (const rec of sortItemsHierarchy([...this.itemRecords.values()])) {
        const worldMatrix = getWorldMatrix(rec.id);
        if (!worldMatrix) continue;

        if (groupsById.has(rec.id)) {
          assembled.push({
            kind: 'group',
            id: rec.id,
            parent: rec.parent,
            z: rec.z,
            ownOpacity: rec.opacity,
            opacity: rec.opacity,
            localMatrix: rec.localMatrix.slice(),
            matrix: worldMatrix,
            background: groupsById.get(rec.id).background
          });
          continue;
        }
        if (drawingsById.has(rec.id)) {
          const d = drawingsById.get(rec.id);
          if (d.bounds || d.strokes.length === 0) {
            assembled.push({
              kind: 'drawing',
              id: rec.id,
              parent: rec.parent,
              z: rec.z,
              ownOpacity: rec.opacity,
              opacity: rec.opacity,
              localMatrix: rec.localMatrix.slice(),
              matrix: worldMatrix,
              strokes: d.strokes,
              bounds: d.bounds || { x: 0, y: 0, width: 1, height: 1 },
              rawStrokes: d.rawStrokes
            });
          }
          continue;
        }
        if (imageItemsById.has(rec.id)) {
          const ii = imageItemsById.get(rec.id);
          const imgMeta = this.imageMap.get(ii.image);
          if (imgMeta) {
            const built = buildImageItemModel(
              imgMeta.id,
              worldMatrix,
              ii.points,
              ii.crop,
              imgMeta,
              rec.opacity
            );
            if (built) {
              built.id = rec.id;
              built.parent = rec.parent;
              built.z = rec.z;
              built.ownOpacity = rec.opacity;
              built.localMatrix = rec.localMatrix.slice();
              built.rawCrop = ii.rawCrop;
              built.cropOffset = ii.cropOffset;
              built.rawBounds = ii.rawBounds;
              assembled.push(built);
            }
          }
          continue;
        }
        if (notesById.has(rec.id)) {
          const n = notesById.get(rec.id);
          const parsed = parseNoteHtml(n.html, n.background);
          assembled.push({
            kind: 'note',
            id: rec.id,
            parent: rec.parent,
            z: rec.z,
            ownOpacity: rec.opacity,
            opacity: rec.opacity,
            localMatrix: rec.localMatrix.slice(),
            matrix: worldMatrix,
            text: parsed.text,
            html: n.html,
            width: n.width,
            height: n.height,
            fontSize: parsed.fontSize,
            color: parsed.color,
            background: parsed.background,
            bold: parsed.bold,
            italic: parsed.italic,
            align: parsed.align,
            rawFixedSize: n.rawFixedSize,
            fixedSizeOffset: n.fixedSizeOffset
          });
        }
      }

      this.items = finishGroups(assembled, this.itemRecords);
    }

    getBoardView() {
      const totalBytes = this.images.reduce((s, img) => s + img.size, 0);
      const noteCount = this.items.filter((i) => i.kind === 'note').length;
      const groupCount = this.items.filter((i) => i.kind === 'group').length;
      const drawingCount = this.items.filter((i) => i.kind === 'drawing').length;
      return {
        formatVersion: 2,
        editable: true,
        images: this.images,
        totalBytes,
        noteCount,
        groupCount,
        drawingCount,
        unsupportedDrawings: this.unsupportedDrawings,
        missingCount: this.missingCount,
        layout: { items: this.items, sceneRect: this.sceneRect },
        readImage: async (img) => this.readImageBytes(img.id)
      };
    }

    readImageBytes(imageId) {
      const row = this._queryOne('SELECT "data" FROM images WHERE id = ?', [imageId]);
      const bytes = toUint8Array(row?.data);
      if (!bytes) throw new Error(`Image ${imageId} not found in board.`);
      return bytes;
    }

    getItem(id) {
      return this.items.find((it) => it.id === id) || null;
    }

    getWorldMatrix(id) {
      return this.getItem(id)?.matrix || IDENTITY_MATRIX.slice();
    }

    _parentWorldMatrix(parentId) {
      if (parentId == null || parentId < 0 || !this.itemRecords.has(parentId)) {
        return IDENTITY_MATRIX.slice();
      }
      return this.getWorldMatrix(parentId);
    }

    // -------------------------------------------------------------------------
    // Undo / Redo (SQLite row-level backup — tiny RAM footprint even on huge boards)
    // -------------------------------------------------------------------------
    _captureRows(spec) {
      // spec: { items: [ids], items_images: [ids], items_notes: [ids], items_groups: [ids], items_drawings: [ids], images: [ids] }
      const snap = {};
      for (const [table, ids] of Object.entries(spec)) {
        if (!ids || !ids.length || !this.hasTable(table)) continue;
        const uniqueIds = [...new Set(ids)];
        const placeholders = uniqueIds.map(() => '?').join(',');
        const rows = this._queryAll(
          `SELECT * FROM "${table}" WHERE id IN (${placeholders})`,
          uniqueIds
        );
        snap[table] = {
          ids: uniqueIds,
          rows: rows.map((r) => {
            const copy = {};
            for (const [k, v] of Object.entries(r)) {
              copy[k] = v instanceof Uint8Array ? new Uint8Array(v) : v;
            }
            return copy;
          })
        };
      }
      return snap;
    }

    _restoreRows(snap) {
      this._exec('BEGIN TRANSACTION');
      try {
        for (const [table, { ids, rows }] of Object.entries(snap)) {
          if (!this.hasTable(table)) continue;
          const placeholders = ids.map(() => '?').join(',');
          this._exec(`DELETE FROM "${table}" WHERE id IN (${placeholders})`, ids);
          for (const row of rows) {
            const cols = Object.keys(row);
            const colSql = cols.map((c) => `"${c}"`).join(', ');
            const ph = cols.map(() => '?').join(', ');
            this._exec(
              `INSERT INTO "${table}" (${colSql}) VALUES (${ph})`,
              cols.map((c) => row[c])
            );
          }
        }
        this._exec('COMMIT');
      } catch (err) {
        this._exec('ROLLBACK');
        throw err;
      }
    }

    _runUndoable(label, specFn, mutateFn) {
      const beforeSpec = specFn();
      const before = this._captureRows(beforeSpec);
      const result = mutateFn();
      const afterSpec = typeof result?.afterSpec === 'object' ? result.afterSpec : beforeSpec;
      const mergedSpec = {};
      for (const src of [beforeSpec, afterSpec]) {
        for (const [t, ids] of Object.entries(src)) {
          mergedSpec[t] = [...new Set([...(mergedSpec[t] || []), ...ids])];
        }
      }
      // Ensure `before` also knows about newly-inserted IDs so undo deletes them
      for (const [t, ids] of Object.entries(mergedSpec)) {
        if (!before[t]) {
          before[t] = { ids, rows: [] };
        } else {
          before[t].ids = [...new Set([...before[t].ids, ...ids])];
        }
      }
      const after = this._captureRows(mergedSpec);
      this.undoStack.push({ label, before, after });
      if (this.undoStack.length > 50) this.undoStack.shift();
      this.redoStack.length = 0;
      this.dirty = true;
      this.reload();
      return result?.value;
    }

    canUndo() {
      return this.undoStack.length > 0;
    }
    canRedo() {
      return this.redoStack.length > 0;
    }

    undo() {
      if (!this.undoStack.length) return false;
      const entry = this.undoStack.pop();
      this._restoreRows(entry.before);
      this.redoStack.push(entry);
      this.dirty = true;
      this.reload();
      return true;
    }

    redo() {
      if (!this.redoStack.length) return false;
      const entry = this.redoStack.pop();
      this._restoreRows(entry.after);
      this.undoStack.push(entry);
      this.dirty = true;
      this.reload();
      return true;
    }

    // -------------------------------------------------------------------------
    // Mutators (In-place SQLite edits)
    // -------------------------------------------------------------------------
    setItemsWorldMatrices(updates) {
      // updates: Array<{ id, matrix }>
      if (!updates.length) return;
      const ids = updates.map((u) => u.id);
      return this._runUndoable(
        'Transform items',
        () => ({ items: ids }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            for (const { id, matrix } of updates) {
              const rec = this.itemRecords.get(id);
              if (!rec) continue;
              const parentWorld = this._parentWorldMatrix(rec.parent);
              const invParent = invertMatrix(parentWorld) || IDENTITY_MATRIX;
              const local = mulMatrix(matrix, invParent);
              const blob = this._encodeDbBinary(
                'items',
                'transform',
                encodeQTransform(
                  local,
                  rec.rawTransform || this.templates.transformBlob,
                  rec.rawTransform ? rec.transformOffset : this.templates.transformOffset
                )
              );
              this._exec('UPDATE items SET "transform" = ? WHERE id = ?', [blob, id]);
            }
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
        }
      );
    }

    setItemProps(id, { z, opacity, parent }) {
      const rec = this.itemRecords.get(id);
      if (!rec) return;
      return this._runUndoable(
        'Update item properties',
        () => ({ items: [id] }),
        () => {
          const sets = [];
          const params = [];
          if (z !== undefined && this.hasColumn('items', 'z')) {
            sets.push('"z" = ?');
            params.push(Number(z));
          }
          if (opacity !== undefined && this.hasColumn('items', 'opacity')) {
            sets.push('"opacity" = ?');
            params.push(Math.min(1, Math.max(0, Number(opacity))));
          }
          if (parent !== undefined && this.hasColumn('items', 'parent')) {
            const worldBefore = this.getWorldMatrix(id);
            const newParentWorld = this._parentWorldMatrix(parent);
            const invNewParent = invertMatrix(newParentWorld) || IDENTITY_MATRIX;
            const newLocal = mulMatrix(worldBefore, invNewParent);
            const blob = this._encodeDbBinary(
              'items',
              'transform',
              encodeQTransform(
                newLocal,
                rec.rawTransform || this.templates.transformBlob,
                rec.rawTransform ? rec.transformOffset : this.templates.transformOffset
              )
            );
            sets.push('"parent" = ?', '"transform" = ?');
            params.push(parent, blob);
          }
          if (sets.length) {
            params.push(id);
            this._exec(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`, params);
          }
        }
      );
    }

    reorderItems(ids, direction) {
      // direction: 'front' | 'back' | 'forward' | 'backward'
      if (!ids.length) return;
      const targetSet = new Set(ids);
      const allZ = this.items.map((it) => it.z);
      const minZ = allZ.length ? Math.min(...allZ) : 0;
      const maxZ = allZ.length ? Math.max(...allZ) : 0;
      return this._runUndoable(
        'Reorder items',
        () => ({ items: ids }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            let nextTop = maxZ + 1;
            let nextBot = minZ - 1;
            for (const it of this.items) {
              if (!targetSet.has(it.id)) continue;
              let newZ = it.z;
              if (direction === 'front') newZ = nextTop++;
              else if (direction === 'back') newZ = nextBot--;
              else if (direction === 'forward') newZ = it.z + 1.5;
              else if (direction === 'backward') newZ = it.z - 1.5;
              this._exec('UPDATE items SET "z" = ? WHERE id = ?', [newZ, it.id]);
            }
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
        }
      );
    }

    updateNote(id, changes) {
      const item = this.getItem(id);
      if (!item || item.kind !== 'note' || !this.hasTable('items_notes')) return;
      return this._runUndoable(
        'Edit note',
        () => ({ items_notes: [id] }),
        () => {
          const merged = {
            text: changes.text !== undefined ? changes.text : item.text,
            fontSize: changes.fontSize !== undefined ? changes.fontSize : item.fontSize,
            color: changes.color !== undefined ? changes.color : item.color,
            bold: changes.bold !== undefined ? changes.bold : item.bold,
            italic: changes.italic !== undefined ? changes.italic : item.italic,
            align: changes.align !== undefined ? changes.align : item.align,
            background: changes.background !== undefined ? changes.background : item.background,
            width: changes.width !== undefined ? changes.width : item.width
          };
          const html = buildNoteHtml(merged);
          const sets = ['"text" = ?'];
          const params = [html];
          if (this.hasColumn('items_notes', 'background_color')) {
            sets.push('"background_color" = ?');
            params.push(merged.background ? cssToArgb(merged.background) : '#00000000');
          }
          if (this.hasColumn('items_notes', 'fixed_size')) {
            const fsBlob = this._encodeDbBinary(
              'items_notes',
              'fixed_size',
              encodeQSizeF(
                merged.width,
                item.height,
                item.rawFixedSize || this.templates.noteFixedSizeBlob,
                item.rawFixedSize ? item.fixedSizeOffset : null
              )
            );
            sets.push('"fixed_size" = ?');
            params.push(fsBlob);
          }
          params.push(id);
          this._exec(`UPDATE items_notes SET ${sets.join(', ')} WHERE id = ?`, params);
        }
      );
    }

    updateGroup(id, { background }) {
      const item = this.getItem(id);
      if (!item || item.kind !== 'group' || !this.hasTable('items_groups')) return;
      return this._runUndoable(
        'Edit group',
        () => ({ items_groups: [id] }),
        () => {
          if (this.hasColumn('items_groups', 'background_color')) {
            const val = background ? cssToArgb(background) : '#00000000';
            this._exec('UPDATE items_groups SET "background_color" = ? WHERE id = ?', [val, id]);
          }
        }
      );
    }

    updateDrawing(id, strokes) {
      const item = this.getItem(id);
      if (!item || item.kind !== 'drawing' || !this.hasTable('items_drawings')) return;
      return this._runUndoable(
        'Edit drawing',
        () => ({ items_drawings: [id] }),
        () => {
          const blob = this._encodeDbBinary(
            'items_drawings',
            'strokes',
            encodeStrokes(
              strokes,
              item.rawStrokes || this.templates.drawingStrokesBlob
            )
          );
          this._exec('UPDATE items_drawings SET "strokes" = ? WHERE id = ?', [blob, id]);
        }
      );
    }

    updateImageCrop(id, { clipRect }) {
      const item = this.getItem(id);
      if (!item || item.kind !== 'image' || !this.hasTable('items_images')) return;
      return this._runUndoable(
        'Crop image',
        () => ({ items_images: [id] }),
        () => {
          const pts = rectToClipPoints(clipRect);
          const boundsBlob = this._encodeDbBinary(
            'items_images',
            'image_bounds',
            encodePainterPathBlob(
              pts,
              item.rawBounds || this.templates.imageBoundsBlob
            )
          );
          const sets = [];
          const params = [];
          if (this.hasColumn('items_images', 'image_bounds')) {
            sets.push('"image_bounds" = ?');
            params.push(boundsBlob);
          }
          if (sets.length) {
            params.push(id);
            this._exec(`UPDATE items_images SET ${sets.join(', ')} WHERE id = ?`, params);
          }
        }
      );
    }

    addImage({ bytes, fileName = 'image.png', width, height, x = 0, y = 0 }) {
      if (!this.hasTable('images') || !this.hasTable('items_images')) {
        throw new Error('This board does not support embedding images.');
      }
      const rawBytes = toUint8Array(bytes);
      const detected = detectImageFormat(rawBytes) || { ext: 'png', mime: 'image/png' };
      const probed = probeImageDimensions(rawBytes);
      const w = Math.max(1, Math.round(width || probed.width || 512));
      const h = Math.max(1, Math.round(height || probed.height || 512));
      const checksum = md5Hex(rawBytes);
      const existingImg = this.images.find((im) => im.checksum === checksum);
      const newImageId = existingImg ? existingImg.id : this._nextId('images');
      const newItemId = this._nextId('items');
      const maxZ = this.items.reduce((m, it) => Math.max(m, it.z), 0);

      return this._runUndoable(
        'Add image',
        () => ({
          images: existingImg ? [] : [newImageId],
          items: [newItemId],
          items_images: [newItemId]
        }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            if (!existingImg) {
              this._insertWithSchema(
                'images',
                {
                  id: newImageId,
                  source_type: 0,
                  source: fileName,
                  format: detected.ext,
                  checksum,
                  data: rawBytes,
                  width: w,
                  height: h
                },
                this.templates.imageDefaults
              );
            }
            const tBlob = this._encodeDbBinary(
              'items',
              'transform',
              encodeQTransform(
                [1, 0, 0, 1, x, y],
                this.templates.transformBlob,
                this.templates.transformOffset
              )
            );
            this._insertWithSchema(
              'items',
              {
                id: newItemId,
                parent: -1,
                z: maxZ + 1,
                opacity: 1,
                transform: tBlob,
                sort_order: this._nextSortOrder(newItemId)
              },
              this.templates.itemDefaults
            );
            // PureRef image_transform maps image coordinates relative to item space:
            // v1 computes imageMatrix = [1,0,0,1,-w,-h] * inv(crop)
            // For centered image at [-w/2, -h/2]: inv(crop) = [1,0,0,1,w/2,h/2] => crop = [1,0,0,1,-w/2,-h/2]
            const cropBlob = this._encodeDbBinary(
              'items_images',
              'image_transform',
              encodeQTransform(
                [1, 0, 0, 1, -w / 2, -h / 2],
                this.templates.imageTransformBlob
              )
            );
            const boundsBlob = this._encodeDbBinary(
              'items_images',
              'image_bounds',
              encodePainterPathBlob(
                rectToClipPoints({ x: -w / 2, y: -h / 2, width: w, height: h }),
                this.templates.imageBoundsBlob
              )
            );
            this._insertWithSchema(
              'items_images',
              {
                id: newItemId,
                image: newImageId,
                image_transform: cropBlob,
                image_bounds: boundsBlob
              },
              this.templates.itemImageDefaults
            );
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
          return {
            value: newItemId,
            afterSpec: {
              images: existingImg ? [] : [newImageId],
              items: [newItemId],
              items_images: [newItemId]
            }
          };
        }
      );
    }

    addNote({
      text = 'New note',
      x = 0,
      y = 0,
      color = '#ffffff',
      background = '#333333cc',
      fontSize = 22,
      bold = false,
      italic = false,
      align = 'left',
      width = null
    }) {
      if (!this.hasTable('items_notes')) {
        throw new Error('This board does not have an items_notes table.');
      }
      const newItemId = this._nextId('items');
      const maxZ = this.items.reduce((m, it) => Math.max(m, it.z), 0);
      return this._runUndoable(
        'Add note',
        () => ({ items: [newItemId], items_notes: [newItemId] }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            const tBlob = this._encodeDbBinary(
              'items',
              'transform',
              encodeQTransform(
                [1, 0, 0, 1, x, y],
                this.templates.transformBlob,
                this.templates.transformOffset
              )
            );
            this._insertWithSchema(
              'items',
              {
                id: newItemId,
                parent: -1,
                z: maxZ + 1,
                opacity: 1,
                transform: tBlob,
                sort_order: this._nextSortOrder(newItemId)
              },
              this.templates.itemDefaults
            );
            const html = buildNoteHtml({ text, fontSize, color, bold, italic, align });
            const fsBlob = this._encodeDbBinary(
              'items_notes',
              'fixed_size',
              encodeQSizeF(width, null, this.templates.noteFixedSizeBlob)
            );
            this._insertWithSchema(
              'items_notes',
              {
                id: newItemId,
                text: html,
                fixed_size: fsBlob,
                background_color: background ? cssToArgb(background) : '#00000000'
              },
              this.templates.itemNoteDefaults
            );
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
          return {
            value: newItemId,
            afterSpec: { items: [newItemId], items_notes: [newItemId] }
          };
        }
      );
    }

    addDrawing({ strokes, x = 0, y = 0, opacity = 1 }) {
      if (!this.hasTable('items_drawings')) {
        throw new Error('This board does not have an items_drawings table.');
      }
      const newItemId = this._nextId('items');
      const maxZ = this.items.reduce((m, it) => Math.max(m, it.z), 0);
      return this._runUndoable(
        'Add drawing',
        () => ({ items: [newItemId], items_drawings: [newItemId] }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            const tBlob = this._encodeDbBinary(
              'items',
              'transform',
              encodeQTransform(
                [1, 0, 0, 1, x, y],
                this.templates.transformBlob,
                this.templates.transformOffset
              )
            );
            this._insertWithSchema(
              'items',
              {
                id: newItemId,
                parent: -1,
                z: maxZ + 1,
                opacity,
                transform: tBlob,
                sort_order: this._nextSortOrder(newItemId)
              },
              this.templates.itemDefaults
            );
            const strokesBlob = this._encodeDbBinary(
              'items_drawings',
              'strokes',
              encodeStrokes(strokes, this.templates.drawingStrokesBlob)
            );
            this._insertWithSchema(
              'items_drawings',
              {
                id: newItemId,
                strokes: strokesBlob
              },
              this.templates.itemDrawingDefaults
            );
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
          return {
            value: newItemId,
            afterSpec: { items: [newItemId], items_drawings: [newItemId] }
          };
        }
      );
    }

    createGroup(childIds, { background = '#4a90e240' } = {}) {
      if (!this.hasTable('items_groups')) {
        throw new Error('This board does not have an items_groups table.');
      }
      const validIds = childIds.filter((id) => this.itemRecords.has(id));
      if (!validIds.length) return null;
      const newGroupId = this._nextId('items');
      const minZ = Math.min(...validIds.map((id) => this.itemRecords.get(id).z)) - 0.5;
      // Place group origin at center of selected items' bounding box
      const b = emptyBounds();
      for (const id of validIds) {
        const it = this.getItem(id);
        if (it) includeTransformed(b, rectBounds(localBounds(it)), it.matrix);
      }
      const cx = validBounds(b) ? (b.minX + b.maxX) / 2 : 0;
      const cy = validBounds(b) ? (b.minY + b.maxY) / 2 : 0;
      const groupWorld = [1, 0, 0, 1, cx, cy];
      const invGroupWorld = [1, 0, 0, 1, -cx, -cy];

      return this._runUndoable(
        'Group items',
        () => ({ items: [newGroupId, ...validIds], items_groups: [newGroupId] }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            const groupBlob = this._encodeDbBinary(
              'items',
              'transform',
              encodeQTransform(
                groupWorld,
                this.templates.transformBlob,
                this.templates.transformOffset
              )
            );
            this._insertWithSchema(
              'items',
              {
                id: newGroupId,
                parent: -1,
                z: minZ,
                opacity: 1,
                transform: groupBlob,
                sort_order: this._nextSortOrder(newGroupId)
              },
              this.templates.itemDefaults
            );
            this._insertWithSchema(
              'items_groups',
              {
                id: newGroupId,
                background_color: background ? cssToArgb(background) : '#00000000'
              },
              this.templates.itemGroupDefaults
            );
            for (const cid of validIds) {
              const rec = this.itemRecords.get(cid);
              const world = this.getWorldMatrix(cid);
              const local = mulMatrix(world, invGroupWorld);
              const cBlob = this._encodeDbBinary(
                'items',
                'transform',
                encodeQTransform(
                  local,
                  rec.rawTransform || this.templates.transformBlob,
                  rec.rawTransform ? rec.transformOffset : this.templates.transformOffset
                )
              );
              this._exec('UPDATE items SET "parent" = ?, "transform" = ? WHERE id = ?', [
                newGroupId,
                cBlob,
                cid
              ]);
            }
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
          return {
            value: newGroupId,
            afterSpec: { items: [newGroupId, ...validIds], items_groups: [newGroupId] }
          };
        }
      );
    }

    ungroup(groupId) {
      const group = this.getItem(groupId);
      if (!group || group.kind !== 'group') return;
      const groupRec = this.itemRecords.get(groupId);
      const newParent = groupRec ? groupRec.parent : -1;
      const newParentWorld = this._parentWorldMatrix(newParent);
      const invNewParent = invertMatrix(newParentWorld) || IDENTITY_MATRIX;
      const childIds = [...this.itemRecords.values()]
        .filter((r) => r.parent === groupId)
        .map((r) => r.id);

      return this._runUndoable(
        'Ungroup',
        () => ({ items: [groupId, ...childIds], items_groups: [groupId] }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            for (const cid of childIds) {
              const rec = this.itemRecords.get(cid);
              const world = this.getWorldMatrix(cid);
              const local = mulMatrix(world, invNewParent);
              const blob = this._encodeDbBinary(
                'items',
                'transform',
                encodeQTransform(
                  local,
                  rec.rawTransform || this.templates.transformBlob,
                  rec.rawTransform ? rec.transformOffset : this.templates.transformOffset
                )
              );
              this._exec('UPDATE items SET "parent" = ?, "transform" = ? WHERE id = ?', [
                newParent,
                blob,
                cid
              ]);
            }
            this._exec('DELETE FROM items_groups WHERE id = ?', [groupId]);
            this._exec('DELETE FROM items WHERE id = ?', [groupId]);
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
        }
      );
    }

    deleteItems(ids) {
      if (!ids || !ids.length) return;
      // Collect all selected items plus any descendants of selected groups
      const toDelete = new Set();
      const collect = (id) => {
        if (toDelete.has(id) || !this.itemRecords.has(id)) return;
        toDelete.add(id);
        for (const rec of this.itemRecords.values()) {
          if (rec.parent === id) collect(rec.id);
        }
      };
      for (const id of ids) collect(id);
      const delList = [...toDelete];
      if (!delList.length) return;

      return this._runUndoable(
        'Delete items',
        () => ({
          items: delList,
          items_images: delList,
          items_notes: delList,
          items_groups: delList,
          items_drawings: delList
        }),
        () => {
          this._exec('BEGIN TRANSACTION');
          try {
            const ph = delList.map(() => '?').join(',');
            for (const sub of ['items_images', 'items_notes', 'items_groups', 'items_drawings']) {
              if (this.hasTable(sub)) {
                this._exec(`DELETE FROM "${sub}" WHERE id IN (${ph})`, delList);
              }
            }
            this._exec(`DELETE FROM items WHERE id IN (${ph})`, delList);
            this._exec('COMMIT');
          } catch (err) {
            this._exec('ROLLBACK');
            throw err;
          }
        }
      );
    }

    // Export modified SQLite database as .pur bytes (preserving any original prefix)
    exportBytes() {
      // Run PureRef's own orphan cleanup queries before export
      this._exec('BEGIN TRANSACTION');
      try {
        for (const sub of ['items_images', 'items_notes', 'items_groups', 'items_drawings']) {
          if (this.hasTable(sub)) {
            this._exec(`DELETE FROM "${sub}" WHERE id NOT IN (SELECT id FROM items)`);
          }
        }
        // Update scene_rect in metadata if present and we have valid item bounds
        if (this.hasTable('metadata') && this.metadataRow && this.metadataRow.scene_rect) {
          const b = emptyBounds();
          for (const it of this.items) {
            includeTransformed(b, rectBounds(localBounds(it)), it.matrix);
          }
          if (validBounds(b)) {
            const pad = 40;
            const newRect = {
              x: b.minX - pad,
              y: b.minY - pad,
              width: Math.max(10, b.maxX - b.minX + pad * 2),
              height: Math.max(10, b.maxY - b.minY + pad * 2)
            };
            const origBlob = toUint8Array(this.metadataRow.scene_rect);
            const patchedRaw = patchQRectF(origBlob, newRect);
            const patched = patchedRaw ? this._encodeDbBinary('metadata', 'scene_rect', patchedRaw) : null;
            if (patched && this.hasColumn('metadata', 'id') && this.metadataRow.id != null) {
              this._exec('UPDATE metadata SET "scene_rect" = ? WHERE id = ?', [
                patched,
                this.metadataRow.id
              ]);
            } else if (patched) {
              this._exec('UPDATE metadata SET "scene_rect" = ?', [patched]);
            }
          }
        }
        this._exec('COMMIT');
      } catch (err) {
        this._exec('ROLLBACK');
        throw err;
      }

      const dbBytes = this.db.export();
      return rewrapPur2Container(dbBytes, this.container);
    }
  }

  // ---------------------------------------------------------------------------
  // PureRef 1.x Read-Only Fallback Parser (keeps v1 compatibility)
  // ---------------------------------------------------------------------------
  const LINE_BREAK_RE = /\r\n?|\u2028|\u2029/gu;

  function readUtf16BE(buf, off, byteLen) {
    let s = '';
    for (let i = 0; i + 1 < byteLen; i += 2) {
      s += String.fromCharCode(readU16BE(buf, off + i));
    }
    return s;
  }

  function isPur1Header(bytes) {
    if (!bytes || bytes.length < 16) return false;
    const len = readU32BE(bytes, 0);
    if (len < 6 || len > 64 || len % 2 !== 0 || 4 + len > bytes.length) return false;
    return /^1\.\d+(\.\d+)*$/.test(readUtf16BE(bytes, 4, len));
  }

  function parsePur1(bytes) {
    if (!isPur1Header(bytes)) throw new Error('Not a PureRef 1.x board.');
    class Reader {
      constructor(b, p = 0) {
        this.b = b;
        this.p = p;
      }
      need(n) {
        if (this.p + n > this.b.length) throw new Error('Truncated PureRef 1.x file.');
      }
      u32() {
        this.need(4);
        const v = readU32BE(this.b, this.p);
        this.p += 4;
        return v;
      }
      qstring(max = 1048576) {
        const len = this.u32();
        if (len === 0xffffffff) return null;
        if (len % 2 !== 0 || len > max) throw new Error('Invalid QString in PureRef 1.x.');
        this.need(len);
        const s = readUtf16BE(this.b, this.p, len);
        this.p += len;
        return s;
      }
    }

    function readQColor(b, off) {
      const spec = b[off];
      const alpha = readU16BE(b, off + 1) / 65535;
      let r = readU16BE(b, off + 3) / 65535;
      let g = readU16BE(b, off + 5) / 65535;
      let bl = readU16BE(b, off + 7) / 65535;
      if (spec === 2) {
        const h = (readU16BE(b, off + 3) / 100 / 60) % 6;
        const s = readU16BE(b, off + 5) / 65535;
        const v = readU16BE(b, off + 7) / 65535;
        const f = (n) => {
          const k = (n + h) % 6;
          return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
        };
        [r, g, bl] = [f(5), f(3), f(1)];
      } else if (spec !== 1) return null;
      if (alpha === 0) return null;
      const c = (x) => Math.round(255 * x);
      return `rgba(${c(r)}, ${c(g)}, ${c(bl)}, ${Math.round(alpha * 1000) / 1000})`;
    }

    const K_IMG = 'GraphicsImageItem';
    const K_TXT = 'GraphicsTextItem';
    const makeTag = (str) => {
      const out = new Uint8Array(4 + 2 * str.length);
      out[3] = 2 * str.length;
      for (let i = 0; i < str.length; i++) out[5 + 2 * i] = str.charCodeAt(i);
      return out;
    };
    const tags = [makeTag(K_IMG), makeTag(K_TXT)];
    const findFirstItem = (buf, from = 8) => {
      for (let i = from; i < buf.length - 20; i++) {
        if (buf[i] === 0 && buf[i + 3] !== 0) {
          for (const tag of tags) {
            let k = 0;
            while (k < tag.length && buf[i + k] === tag[k]) k++;
            if (k === tag.length) return i - 8;
          }
        }
      }
      return -1;
    };
    const parseOffsetTable = (buf, minOff, maxOff) => {
      const map = new Map();
      for (let p = 0; p + 20 <= buf.length; p += 20) {
        const start = readU64BE(buf, p + 4);
        const end = readU64BE(buf, p + 12);
        if (start < minOff || end <= start || end > maxOff) return null;
        map.set(readU32BE(buf, p), { start, end });
      }
      return map;
    };

    const r = new Reader(bytes);
    r.qstring(64);
    r.need(12);
    const imgCount = readU16BE(bytes, r.p + 2);
    const tableOff = readU64BE(bytes, r.p + 4);
    r.p += 12;
    r.qstring(256);
    r.qstring(256);
    r.u32();
    r.need(112);
    const [sx, sy, ex, ey] = [0, 8, 16, 24].map((o) => readF64BE(bytes, r.p + o));
    const dataStart = r.p + 32 + 72 + 8;
    const sceneRect =
      [sx, sy, ex, ey].every(Number.isFinite) && ex - sx > 1 && ey - sy > 1
        ? { x: sx, y: sy, width: ex - sx, height: ey - sy }
        : null;

    let offsetMap =
      tableOff >= dataStart && tableOff <= bytes.length
        ? parseOffsetTable(bytes.subarray(tableOff), dataStart, tableOff)
        : null;
    if (offsetMap && offsetMap.size === 0 && imgCount > 0) offsetMap = null;

    const rawItems = [];
    const parseTree = (buf, baseOff, startOff, parentId, depth) => {
      if (depth > 64) throw new Error('PureRef 1.x nesting too deep.');
      const rd = new Reader(buf, startOff);
      rd.need(12);
      const endPos = readU64BE(buf, startOff) - baseOff;
      rd.p += 8;
      const typeName = rd.qstring(64);
      if (endPos <= startOff + 12 || endPos > buf.length) throw new Error('Corrupt 1.x item.');
      const ir = new Reader(buf, rd.p);
      let id, z, matrix;
      if (typeName === K_IMG) {
        let legacyFlag = false;
        if (readU32BE(buf, ir.p) === 0) {
          legacyFlag = true;
          ir.p += 4;
        }
        const source = ir.qstring();
        const name = legacyFlag ? null : ir.qstring();
        ir.p += 8;
        matrix = readQTransformAt(buf, ir.p);
        ir.p += 72;
        id = ir.u32();
        ir.need(8);
        z = readF64BE(buf, ir.p);
        ir.p += 8;
        const crop = readQTransformAt(buf, ir.p);
        ir.p += 72;
        const points = ir.p < endPos ? decodePainterPathElements(buf.subarray(0, endPos), ir.p) : [];
        if (!matrix) throw new Error('Invalid 1.x image transform.');
        rawItems.push({ kind: 'image', id, parent: parentId, z, matrix, source, name, crop, points });
      } else if (typeName === K_TXT) {
        const text = ir.qstring() ?? '';
        matrix = readQTransformAt(buf, ir.p);
        ir.p += 72;
        id = ir.u32();
        ir.need(30);
        z = readF64BE(buf, ir.p);
        ir.p += 8;
        const color = readQColor(buf, ir.p) ?? '#ffffff';
        const background = readQColor(buf, ir.p + 11);
        if (!matrix) throw new Error('Invalid 1.x note transform.');
        rawItems.push({ kind: 'text', id, parent: parentId, z, matrix, text, color, background });
      } else {
        throw new Error(`Unknown 1.x item type: ${typeName}`);
      }
      const childCount = readU32BE(buf, endPos - 4);
      let nextPos = endPos;
      for (let i = 0; i < childCount; i++) {
        nextPos = parseTree(buf, baseOff, nextPos, id, depth + 1);
      }
      return nextPos;
    };

    const parseTopLevel = (buf, baseOff, pos) => {
      while (pos + 12 < buf.length) {
        const len = readU32BE(buf, pos + 8);
        if (len !== 2 * K_IMG.length && len !== 2 * K_TXT.length) break;
        pos = parseTree(buf, baseOff, pos, -1, 0);
      }
      return pos;
    };

    if (offsetMap) {
      let maxEnd = dataStart;
      for (const v of offsetMap.values()) maxEnd = Math.max(maxEnd, v.end);
      const slice = bytes.subarray(maxEnd, tableOff);
      const first = findFirstItem(slice);
      if (first >= 0) parseTopLevel(slice, maxEnd, first);
    } else {
      const first = findFirstItem(bytes, dataStart);
      if (first < 0) throw new Error('Could not locate PureRef 1.x items.');
      const slice = bytes.subarray(first);
      const afterItems = parseTopLevel(slice, first, 0);
      const tr = new Reader(slice, afterItems);
      tr.qstring();
      offsetMap = parseOffsetTable(slice.subarray(tr.p), dataStart, first);
      if (!offsetMap) throw new Error('Could not read PureRef 1.x offset table.');
    }

    const resolveRange = (id) => {
      let cur = id;
      for (let hops = 0; hops < 8; hops++) {
        const entry = offsetMap.get(cur);
        if (!entry) return null;
        if (entry.end - entry.start !== 4) return entry;
        const ref = readU32BE(bytes, entry.start);
        if (ref === 0xffffffff || ref === cur) return null;
        cur = ref;
      }
      return null;
    };

    const images = [];
    const byStart = new Map();
    const itemToImg = new Map();
    const imgRanges = new Map();
    let missingCount = 0;

    for (const it of rawItems) {
      if (it.kind !== 'image') continue;
      const range = resolveRange(it.id);
      if (!range) {
        missingCount++;
        continue;
      }
      let meta = byStart.get(range.start);
      if (!meta) {
        const chunk = bytes.subarray(range.start, Math.min(range.end, range.start + 65536));
        const fmt = detectImageFormat(chunk);
        if (!fmt) {
          missingCount++;
          continue;
        }
        const dims = probeImageDimensions(chunk);
        meta = {
          id: images.length + 1,
          size: range.end - range.start,
          width: dims.width,
          height: dims.height,
          ext: fmt.ext,
          mime: fmt.mime,
          source: it.source?.trim() || it.name?.trim() || null
        };
        images.push(meta);
        byStart.set(range.start, meta);
        imgRanges.set(meta.id, range);
      }
      itemToImg.set(it.id, meta);
    }

    const namedImages = assignImageFileNames(images);
    const worldCache = new Map();
    const items = [];
    for (const it of sortItemsHierarchy(rawItems)) {
      const parentM = worldCache.get(it.parent);
      const world = parentM ? mulMatrix(it.matrix, parentM) : it.matrix;
      worldCache.set(it.id, world);
      if (it.kind === 'image') {
        const meta = itemToImg.get(it.id);
        const built = meta ? buildImageItemModel(meta.id, world, it.points, it.crop, meta, 1) : null;
        if (built) {
          built.id = it.id;
          built.parent = it.parent;
          built.z = it.z;
          built.ownOpacity = 1;
          built.localMatrix = it.matrix;
          items.push(built);
        }
      } else if (it.text.trim()) {
        items.push({
          kind: 'note',
          id: it.id,
          parent: it.parent,
          z: it.z,
          ownOpacity: 1,
          opacity: 1,
          localMatrix: it.matrix,
          matrix: world,
          text: it.text.replace(LINE_BREAK_RE, '\n'),
          width: null,
          fontSize: 22,
          color: it.color,
          background: it.background,
          bold: false,
          italic: false,
          align: 'left'
        });
      }
    }

    return {
      formatVersion: 1,
      editable: false,
      images: namedImages,
      totalBytes: namedImages.reduce((s, im) => s + im.size, 0),
      noteCount: items.filter((i) => i.kind === 'note').length,
      groupCount: 0,
      drawingCount: 0,
      unsupportedDrawings: 0,
      missingCount,
      layout: items.length ? { items, sceneRect } : null,
      readImage: async (img) => {
        const range = imgRanges.get(img.id);
        if (!range) throw new Error('Unknown image');
        return bytes.slice(range.start, range.end);
      }
    };
  }

  // ---------------------------------------------------------------------------
  // ZIP Builder (Stored, CRC32) & PDF Wrapper (JPEG XObject)
  // ---------------------------------------------------------------------------
  const CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  class ZipBuilder {
    constructor(date = new Date()) {
      this.parts = [];
      this.central = [];
      this.offset = 0;
      this.time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
      this.day = ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    }
    add(fileName, dataBytes) {
      const nameBytes = utf8Encoder.encode(fileName);
      const size = dataBytes.length;
      const crc = crc32(dataBytes);
      if (this.central.length >= 65535 || this.offset + 30 + nameBytes.length + size > 0xffffffff) {
        throw new Error('ZIP exceeds 4 GB or 65,535 files.');
      }
      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 10, true);
      lv.setUint16(6, 2048, true);
      lv.setUint16(10, this.time, true);
      lv.setUint16(12, this.day, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);

      const cd = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 10, true);
      cv.setUint16(8, 2048, true);
      cv.setUint16(12, this.time, true);
      cv.setUint16(14, this.day, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, this.offset, true);
      cd.set(nameBytes, 46);

      this.parts.push(local, dataBytes);
      this.central.push(cd);
      this.offset += local.length + size;
    }
    finish() {
      const cdSize = this.central.reduce((s, c) => s + c.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, this.central.length, true);
      ev.setUint16(10, this.central.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, this.offset, true);
      return [...this.parts, ...this.central, eocd];
    }
  }

  function wrapJpegAsPdf(jpegBytes, title = '') {
    const dims = probeImageDimensions(jpegBytes);
    let components = 3;
    let off = 2;
    while (off + 10 <= jpegBytes.length && jpegBytes[off] === 0xff) {
      const m = jpegBytes[off + 1];
      if (m === 0xff) {
        off++;
        continue;
      }
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) {
        components = jpegBytes[off + 9];
        break;
      }
      if (m === 0xda || m === 0xd9) break;
      off += 2 + readU16BE(jpegBytes, off + 2);
    }
    const colorSpace =
      components === 1
        ? '/DeviceGray'
        : components === 4
        ? '/DeviceCMYK /Decode [1 0 1 0 1 0 1 0]'
        : '/DeviceRGB';
    if (!dims.width || !dims.height) throw new Error('Invalid JPEG for PDF export.');
    let scale = 72 / 150;
    scale = Math.min(scale, 14400 / Math.max(dims.width, dims.height));
    const fmt = (v) => String(Math.round(v * 100) / 100);
    const pw = fmt(dims.width * scale);
    const ph = fmt(dims.height * scale);

    const chunks = [];
    const offsets = [];
    let pos = 0;
    const push = (d) => {
      const b = typeof d === 'string' ? utf8Encoder.encode(d) : d;
      chunks.push(b);
      pos += b.length;
    };
    const obj = (body) => {
      offsets.push(pos);
      push(`${offsets.length} 0 obj ${body} endobj\n`);
    };
    push('%PDF-1.4\n');
    push(new Uint8Array([37, 226, 227, 207, 211, 10]));
    obj('<< /Type /Catalog /Pages 2 0 R >>');
    obj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
    obj(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 4 0 R >> /ProcSet [/PDF /ImageC /ImageB] >> /Contents 5 0 R >>`
    );
    offsets.push(pos);
    push(
      `4 0 obj << /Type /XObject /Subtype /Image /Width ${dims.width} /Height ${dims.height} /ColorSpace ${colorSpace} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >> stream\n`
    );
    push(jpegBytes);
    push('\nendstream\nendobj\n');
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /Im0 Do Q`;
    obj(`<< /Length ${content.length} >> stream\n${content}\nendstream`);
    const titleHex = title
      ? ` /Title <FEFF${Array.from(title, (ch) => ch.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('')}>`
      : '';
    obj(`<< /Producer (PureRef Web Editor v2)${titleHex} >>`);
    const xrefPos = pos;
    const size = offsets.length + 1;
    push(
      `xref\n0 ${size}\n0000000000 65535 f \n` +
        offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer << /Size ${size} /Root 1 0 R /Info ${size - 1} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
    );
    return concatBytes(chunks);
  }

  return {
    SQLITE_MAGIC,
    IDENTITY_MATRIX,
    md5Hex,
    applyMatrix,
    mulMatrix,
    invertMatrix,
    decomposeMatrix,
    composeMatrix,
    matrixScale,
    emptyBounds,
    validBounds,
    addPoint,
    rectBounds,
    toRect,
    includeTransformed,
    localBounds,
    itemWorldBounds,
    argbToCss,
    cssToArgb,
    parseCssColor,
    findQTransform,
    encodeQTransform,
    findQSizeF,
    encodeQSizeF,
    findQRectF,
    patchQRectF,
    decodePainterPathBlob,
    encodePainterPathBlob,
    rectToClipPoints,
    decodeStrokes,
    encodeStrokes,
    computeStrokesBounds,
    parseNoteHtml,
    buildNoteHtml,
    detectImageFormat,
    probeImageDimensions,
    assignImageFileNames,
    Pur2Document,
    unwrapPur2Container,
    rewrapPur2Container,
    bytesToLatin1,
    isPur1Header,
    parsePur1,
    ZipBuilder,
    wrapJpegAsPdf
  };
});
