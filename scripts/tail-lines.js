'use strict';

// The last lines of a file without reading the rest of it. The per-call hooks read logs that only ever grow, so a read
// of the whole file costs time in proportion to the store (field report, 8 Dec 2026: an 11 GB ~/.thumbgate made 1,310
// hook checks time out). Returns complete lines only: when the read starts mid-file, the first (cut) line is dropped.
const fs = require('node:fs');

/**
 * @param {string} file
 * @param {{ maxBytes?: number }} [options]
 * @returns {string[]} non-empty lines, oldest first; [] when the file is missing or empty
 */
function tailLines(file, { maxBytes = 256 * 1024 } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    if (size === 0) return [];
    // maxBytes is the most this call allocates, probe byte included.
    const length = Math.min(size, Math.max(1, maxBytes - 1));
    // One byte before the window: when it is a newline the window starts on a line boundary and its first line is whole.
    const start = size - length;
    const buffer = Buffer.alloc(length + (start > 0 ? 1 : 0));
    fs.readSync(fd, buffer, 0, buffer.length, start > 0 ? start - 1 : 0);
    const aligned = start > 0 && buffer[0] === 0x0a;
    let lines = buffer.toString('utf8', start > 0 ? 1 : 0).split('\n');
    if (start > 0 && !aligned) lines = lines.slice(1);
    return lines.filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

module.exports = { tailLines };
