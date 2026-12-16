"use strict";

/**
 * A QR encoder, just big enough for a join link.
 *
 * Twenty people cannot be asked to type a domain, a room code and a name on
 * their phones; they scan. Rather than pull in a library at party time, this
 * does byte mode at error-correction level M, versions 1 to 6 — up to 108
 * bytes, where the join link is about 46. Capping at 6 is deliberate: version
 * 7 and up carry an extra version-information block, and leaving that out
 * removes a whole class of thing to get wrong.
 *
 * Level M tolerates ~15% damage, which is what makes it survive a phone
 * camera pointed at a television from across a room.
 */
(function (global) {

  /* ----------------------------------------------------- GF(256) arithmetic */

  var EXP = new Uint8Array(512);
  var LOG = new Uint8Array(256);

  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d; // the QR primitive polynomial
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function mul(a, b) {
    return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
  }

  function polyMul(a, b) {
    var out = new Array(a.length + b.length - 1).fill(0);
    for (var i = 0; i < a.length; i++) {
      for (var j = 0; j < b.length; j++) out[i + j] ^= mul(a[i], b[j]);
    }
    return out;
  }

  /** The Reed-Solomon generator polynomial for n check bytes. */
  function generator(n) {
    var g = [1];
    for (var i = 0; i < n; i++) g = polyMul(g, [1, EXP[i]]);
    return g;
  }

  /** The n error-correction bytes for one block of data. */
  function ecc(data, n) {
    var g = generator(n);
    var rem = data.slice().concat(new Array(n).fill(0));
    for (var i = 0; i < data.length; i++) {
      var coef = rem[i];
      if (coef === 0) continue;
      for (var j = 1; j < g.length; j++) rem[i + j] ^= mul(g[j], coef);
    }
    return rem.slice(data.length);
  }

  /* ------------------------------------------------------------- the tables */

  // level M, per version: [ec bytes per block, [[block count, data bytes], …]]
  var SPEC = {
    1: [10, [[1, 16]]],
    2: [16, [[1, 28]]],
    3: [26, [[1, 44]]],
    4: [18, [[2, 32]]],
    5: [24, [[2, 43]]],
    6: [16, [[4, 27]]]
  };

  var ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] };

  function dataBytes(version) {
    return SPEC[version][1].reduce(function (sum, g) { return sum + g[0] * g[1]; }, 0);
  }

  /* ------------------------------------------------------------- the stream */

  function codewords(text) {
    var bytes = Array.from(new TextEncoder().encode(text));

    var version = 0;
    for (var v = 1; v <= 6; v++) {
      // 4 bits of mode, 8 bits of length (byte mode, versions 1–9), then the data
      if (4 + 8 + bytes.length * 8 <= dataBytes(v) * 8) { version = v; break; }
    }
    if (!version) throw new Error("That link is too long for this encoder.");

    var capacity = dataBytes(version);
    var bits = [];
    function push(value, width) {
      for (var i = width - 1; i >= 0; i--) bits.push((value >> i) & 1);
    }

    push(0b0100, 4);           // byte mode
    push(bytes.length, 8);
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);
    push(0, Math.min(4, capacity * 8 - bits.length)); // terminator
    while (bits.length % 8) bits.push(0);

    var out = [];
    for (var b = 0; b < bits.length; b += 8) {
      var byte = 0;
      for (var k = 0; k < 8; k++) byte = (byte << 1) | bits[b + k];
      out.push(byte);
    }
    // the spec's own filler, alternating, until the block is full
    var pad = [0xec, 0x11];
    while (out.length < capacity) out.push(pad[(out.length - bits.length / 8) % 2]);

    // Split into blocks, check each one, then interleave: the standard does
    // this so a scratch across the code damages a little of every block
    // rather than destroying one of them outright.
    var ecPer = SPEC[version][0];
    var blocks = [];
    var at = 0;
    SPEC[version][1].forEach(function (group) {
      for (var n = 0; n < group[0]; n++) {
        var slice = out.slice(at, at + group[1]);
        at += group[1];
        blocks.push({ data: slice, ec: ecc(slice, ecPer) });
      }
    });

    var longest = Math.max.apply(null, blocks.map(function (b) { return b.data.length; }));
    var final = [];
    for (var d = 0; d < longest; d++) {
      blocks.forEach(function (blk) { if (d < blk.data.length) final.push(blk.data[d]); });
    }
    for (var e = 0; e < ecPer; e++) {
      blocks.forEach(function (blk) { final.push(blk.ec[e]); });
    }

    return { version: version, bytes: final };
  }

  /* ------------------------------------------------------------- the matrix */

  var MASKS = [
    function (r, c) { return (r + c) % 2 === 0; },
    function (r) { return r % 2 === 0; },
    function (r, c) { return c % 3 === 0; },
    function (r, c) { return (r + c) % 3 === 0; },
    function (r, c) { return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; },
    function (r, c) { return (r * c) % 2 + (r * c) % 3 === 0; },
    function (r, c) { return ((r * c) % 2 + (r * c) % 3) % 2 === 0; },
    function (r, c) { return ((r + c) % 2 + (r * c) % 3) % 2 === 0; }
  ];

  /** Everything that is fixed before a single data bit is placed. */
  function layout(version) {
    var size = version * 4 + 17;
    var m = [], fixed = [];
    for (var r = 0; r < size; r++) {
      m.push(new Array(size).fill(0));
      fixed.push(new Array(size).fill(0));
    }

    function set(r, c, v) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      m[r][c] = v;
      fixed[r][c] = 1;
    }

    // the three big squares, plus the light separator ring around each
    [[0, 0], [0, size - 7], [size - 7, 0]].forEach(function (at) {
      for (var r = -1; r <= 7; r++) {
        for (var c = -1; c <= 7; c++) {
          var ring = (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
                     (c >= 0 && c <= 6 && (r === 0 || r === 6));
          var core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          set(at[0] + r, at[1] + c, (ring || core) ? 1 : 0);
        }
      }
    });

    for (var i = 8; i < size - 8; i++) {
      var bit = i % 2 === 0 ? 1 : 0;
      set(6, i, bit);
      set(i, 6, bit);
    }

    var centers = ALIGN[version];
    for (var a = 0; a < centers.length; a++) {
      for (var b = 0; b < centers.length; b++) {
        var cr = centers[a], cc = centers[b];
        if (fixed[cr][cc]) continue; // sits on a finder, so there is none here
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            set(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) === 1 ? 0 : 1);
          }
        }
      }
    }

    set(size - 8, 8, 1); // the one module that is always dark

    // hold the format strip aside; the value is not known until the mask is
    for (var f = 0; f < 15; f++) {
      if (f < 6) fixed[f][8] = 1;
      else if (f < 8) fixed[f + 1][8] = 1;
      else fixed[size - 15 + f][8] = 1;

      if (f < 8) fixed[8][size - f - 1] = 1;
      else if (f < 9) fixed[8][7] = 1;
      else fixed[8][15 - f - 1] = 1;
    }

    return { size: size, modules: m, fixed: fixed };
  }

  function placeData(grid, bytes, maskFn) {
    var size = grid.size, m = grid.modules, fixed = grid.fixed;
    var bit = 0, upward = true;

    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--; // the vertical timing line is not a data column
      for (var i = 0; i < size; i++) {
        var row = upward ? size - 1 - i : i;
        for (var k = 0; k < 2; k++) {
          var c = col - k;
          if (fixed[row][c]) continue;
          var v = 0;
          if (bit < bytes.length * 8) v = (bytes[bit >> 3] >> (7 - (bit & 7))) & 1;
          bit++;
          m[row][c] = maskFn(row, c) ? v ^ 1 : v;
        }
      }
      upward = !upward;
    }
  }

  /** 15 bits: two for the level, three for the mask, ten of BCH, then XORed. */
  function formatBits(mask) {
    var value = (0b00 << 3) | mask; // 00 is level M
    var rest = value << 10;
    for (var i = 4; i >= 0; i--) {
      if ((rest >> (i + 10)) & 1) rest ^= 0x537 << i;
    }
    return ((value << 10) | rest) ^ 0x5412;
  }

  function writeFormat(grid, mask) {
    var size = grid.size, m = grid.modules;
    var fmt = formatBits(mask);
    for (var i = 0; i < 15; i++) {
      var bit = (fmt >> i) & 1;
      if (i < 6) m[i][8] = bit;
      else if (i < 8) m[i + 1][8] = bit;
      else m[size - 15 + i][8] = bit;

      if (i < 8) m[8][size - i - 1] = bit;
      else if (i < 9) m[8][7] = bit;
      else m[8][15 - i - 1] = bit;
    }
  }

  /**
   * The spec's four penalties. This only picks between eight codes that are
   * all valid, so it is the one part here where being slightly off costs
   * readability rather than correctness.
   */
  function penalty(grid) {
    var size = grid.size, m = grid.modules, score = 0, r, c, run, i;

    for (r = 0; r < size; r++) {
      run = 1;
      for (c = 1; c < size; c++) {
        if (m[r][c] === m[r][c - 1]) { run++; } else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (c = 0; c < size; c++) {
      run = 1;
      for (r = 1; r < size; r++) {
        if (m[r][c] === m[r - 1][c]) { run++; } else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }

    for (r = 0; r < size - 1; r++) {
      for (c = 0; c < size - 1; c++) {
        var s = m[r][c] + m[r][c + 1] + m[r + 1][c] + m[r + 1][c + 1];
        if (s === 0 || s === 4) score += 3;
      }
    }

    var finderish = [1, 0, 1, 1, 1, 0, 1];
    function looksLikeFinder(get, limit, at) {
      for (i = 0; i < 7; i++) if (get(at + i) !== finderish[i]) return false;
      var before = true, after = true;
      for (i = 1; i <= 4; i++) { if (at - i < 0 || get(at - i) !== 0) { before = false; break; } }
      for (i = 7; i <= 10; i++) { if (at + i >= limit || get(at + i) !== 0) { after = false; break; } }
      return before || after;
    }
    for (r = 0; r < size; r++) {
      for (c = 0; c + 7 <= size; c++) {
        if (looksLikeFinder(function (x) { return m[r][x]; }, size, c)) score += 40;
      }
    }
    for (c = 0; c < size; c++) {
      for (r = 0; r + 7 <= size; r++) {
        if (looksLikeFinder(function (x) { return m[x][c]; }, size, r)) score += 40;
      }
    }

    var dark = 0;
    for (r = 0; r < size; r++) for (c = 0; c < size; c++) dark += m[r][c];
    var pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;

    return score;
  }

  /** The finished module grid: matrix[row][col], 1 dark, 0 light. */
  function matrix(text) {
    var encoded = codewords(text);
    var best = null;

    for (var mask = 0; mask < 8; mask++) {
      var grid = layout(encoded.version);
      placeData(grid, encoded.bytes, MASKS[mask]);
      writeFormat(grid, mask);
      var score = penalty(grid);
      if (!best || score < best.score) best = { score: score, grid: grid, mask: mask };
    }

    return { size: best.grid.size, modules: best.grid.modules, version: encoded.version, mask: best.mask };
  }

  /**
   * One <svg> of the code, as one path. The quiet zone is not decoration —
   * scanners need four clear modules around the code, and a QR sitting
   * directly on a dark background is a QR that does not scan.
   */
  function svg(text, opts) {
    var o = opts || {};
    var quiet = o.quiet === undefined ? 4 : o.quiet;
    var code = matrix(text);
    var span = code.size + quiet * 2;

    var d = "";
    for (var r = 0; r < code.size; r++) {
      for (var c = 0; c < code.size; c++) {
        if (code.modules[r][c]) d += "M" + (c + quiet) + " " + (r + quiet) + "h1v1h-1z";
      }
    }

    var ns = "http://www.w3.org/2000/svg";
    var el = document.createElementNS(ns, "svg");
    el.setAttribute("viewBox", "0 0 " + span + " " + span);
    el.setAttribute("shape-rendering", "crispEdges");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", o.label || "Join code");

    var bg = document.createElementNS(ns, "rect");
    bg.setAttribute("width", span);
    bg.setAttribute("height", span);
    bg.setAttribute("fill", o.light || "#FFFFFF");
    el.appendChild(bg);

    var path = document.createElementNS(ns, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", o.dark || "#000000");
    el.appendChild(path);

    return el;
  }

  global.QR = { matrix: matrix, svg: svg };

})(typeof window !== "undefined" ? window : this);
