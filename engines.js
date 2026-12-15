/* =====================================================================
   WMS LOCKED ENGINES v2.2 (Offline QR M+H + Text Fitter + Vector PDF)
   Exposes: window.WMSEngines
   ===================================================================== */
window.WMSEngines = (() => {
  const STICKER_FONT_STACK = "'Arial Narrow', 'Roboto Condensed', 'Bahnschrift Condensed', 'Helvetica Neue', Arial, sans-serif";

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getLevelColor(code, palette) {
    const colors = (Array.isArray(palette) && palette.length) ? palette : ['#2563eb'];
    const parts = String(code || '').split('-');
    if (parts.length >= 4) {
      const num = parseInt(parts[3], 10);
      if (!Number.isNaN(num) && num >= 1) {
        return colors[(num - 1) % colors.length];
      }
    }
    return colors[0];
  }

  /* -------------------------------------------------------------------
     1. PURE-JS OFFLINE QR ENGINE (ISO/IEC 18004 Model 2, Level M & H, V1–V10)
     ------------------------------------------------------------------- */
  const OfflineQR = (() => {
    const GF_EXP = new Uint8Array(512);
    const GF_LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11D;
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];

    const EC_SPECS = {
      M: [
        null,
        { totalData: 16,  ecPerBlock: 10, blocks: [[1, 16]] },
        { totalData: 28,  ecPerBlock: 16, blocks: [[1, 28]] },
        { totalData: 44,  ecPerBlock: 26, blocks: [[1, 44]] },
        { totalData: 64,  ecPerBlock: 18, blocks: [[2, 32]] },
        { totalData: 86,  ecPerBlock: 24, blocks: [[2, 43]] },
        { totalData: 108, ecPerBlock: 16, blocks: [[4, 27]] },
        { totalData: 124, ecPerBlock: 18, blocks: [[4, 31]] },
        { totalData: 154, ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },
        { totalData: 182, ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },
        { totalData: 216, ecPerBlock: 26, blocks: [[4, 43], [1, 44]] }
      ],
      H: [
        null,
        { totalData: 9,   ecPerBlock: 17, blocks: [[1, 9]] },
        { totalData: 16,  ecPerBlock: 28, blocks: [[1, 16]] },
        { totalData: 26,  ecPerBlock: 22, blocks: [[2, 13]] },
        { totalData: 36,  ecPerBlock: 16, blocks: [[4, 9]] },
        { totalData: 46,  ecPerBlock: 22, blocks: [[2, 11], [2, 12]] },
        { totalData: 60,  ecPerBlock: 28, blocks: [[4, 15]] },
        { totalData: 66,  ecPerBlock: 26, blocks: [[4, 13], [1, 14]] },
        { totalData: 86,  ecPerBlock: 26, blocks: [[4, 14], [2, 15]] },
        { totalData: 100, ecPerBlock: 24, blocks: [[4, 12], [4, 13]] },
        { totalData: 122, ecPerBlock: 28, blocks: [[6, 15], [2, 16]] }
      ]
    };

    const ALIGN_POS = [
      null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
      [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
    ];

    function rsGeneratorPoly(ecLen) {
      let poly = [1];
      for (let i = 0; i < ecLen; i++) {
        const next = new Array(poly.length + 1).fill(0);
        for (let j = 0; j < poly.length; j++) {
          next[j] ^= poly[j];
          if (poly[j] !== 0) next[j + 1] ^= GF_EXP[GF_LOG[poly[j]] + i];
        }
        poly = next;
      }
      return poly;
    }

    function rsCompute(data, ecLen) {
      const gen = rsGeneratorPoly(ecLen);
      const res = new Uint8Array(ecLen);
      for (let i = 0; i < data.length; i++) {
        const factor = data[i] ^ res[0];
        for (let j = 0; j < ecLen - 1; j++) res[j] = res[j + 1];
        res[ecLen - 1] = 0;
        if (factor !== 0) {
          const logFactor = GF_LOG[factor];
          for (let j = 0; j < ecLen; j++) {
            if (gen[j + 1] !== 0) res[j] ^= GF_EXP[logFactor + GF_LOG[gen[j + 1]]];
          }
        }
      }
      return res;
    }

    function encodeUTF8(str) {
      if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
      const bytes = [];
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c < 0x80) bytes.push(c);
        else if (c < 0x800) bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F));
        else bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F));
      }
      return bytes;
    }

    function buildCodewords(bytes, ecLevel) {
      const level = ecLevel === 'H' ? 'H' : 'M';
      const table = EC_SPECS[level];
      const maxBytes = level === 'H' ? 119 : 213;

      let version = 1;
      for (; version <= 10; version++) {
        const countBits = version <= 9 ? 8 : 16;
        const capBytes = Math.floor((table[version].totalData * 8 - 4 - countBits) / 8);
        if (bytes.length <= capBytes) break;
      }
      if (version > 10) { version = 10; bytes = bytes.slice(0, maxBytes); }

      const spec = table[version];
      const bits = [];
      const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
      };

      pushBits(0b0100, 4);
      pushBits(bytes.length, version <= 9 ? 8 : 16);
      for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

      const totalDataBits = spec.totalData * 8;
      const termLen = Math.min(4, totalDataBits - bits.length);
      for (let i = 0; i < termLen; i++) bits.push(0);
      while (bits.length % 8 !== 0) bits.push(0);

      const dataBytes = [];
      for (let i = 0; i < bits.length; i += 8) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
        dataBytes.push(b);
      }
      let padToggle = 0;
      while (dataBytes.length < spec.totalData) {
        dataBytes.push(padToggle === 0 ? 0xEC : 0x11);
        padToggle ^= 1;
      }

      const dataBlocks = [], ecBlocks = [];
      let offset = 0;
      for (const [count, blockDataLen] of spec.blocks) {
        for (let b = 0; b < count; b++) {
          const slice = dataBytes.slice(offset, offset + blockDataLen);
          offset += blockDataLen;
          dataBlocks.push(slice);
          ecBlocks.push(rsCompute(slice, spec.ecPerBlock));
        }
      }

      const interleaved = [];
      const maxDataLen = Math.max(...dataBlocks.map(b => b.length));
      for (let i = 0; i < maxDataLen; i++) {
        for (const block of dataBlocks) if (i < block.length) interleaved.push(block[i]);
      }
      for (let i = 0; i < spec.ecPerBlock; i++) {
        for (const ec of ecBlocks) interleaved.push(ec[i]);
      }
      return { version, codewords: interleaved };
    }

    function computeFormatBits(ecLevel, mask) {
      // ISO/IEC 18004 EC indicator: M = 00 (0), H = 10 (2)
      const ecIndicator = ecLevel === 'H' ? 2 : 0;
      const data = (ecIndicator << 3) | mask;
      let rem = data << 10;
      for (let i = 14; i >= 10; i--) if ((rem >> i) & 1) rem ^= (0x537 << (i - 10));
      return ((data << 10) | rem) ^ 0x5412;
    }

    function computeVersionBits(version) {
      let rem = version << 12;
      for (let i = 17; i >= 12; i--) if ((rem >> i) & 1) rem ^= (0x1F25 << (i - 12));
      return (version << 12) | rem;
    }

    function maskBit(mask, r, c) {
      switch (mask) {
        case 0: return (r + c) % 2 === 0;
        case 1: return r % 2 === 0;
        case 2: return c % 3 === 0;
        case 3: return (r + c) % 3 === 0;
        case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
        case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
        case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
        case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
        default: return false;
      }
    }

    function evaluatePenalty(modules, size) {
      let penalty = 0;
      for (let r = 0; r < size; r++) {
        let runColor = modules[r][0], runLen = 1;
        for (let c = 1; c < size; c++) {
          if (modules[r][c] === runColor) {
            runLen++;
            if (runLen === 5) penalty += 3;
            else if (runLen > 5) penalty += 1;
          } else { runColor = modules[r][c]; runLen = 1; }
        }
      }
      for (let c = 0; c < size; c++) {
        let runColor = modules[0][c], runLen = 1;
        for (let r = 1; r < size; r++) {
          if (modules[r][c] === runColor) {
            runLen++;
            if (runLen === 5) penalty += 3;
            else if (runLen > 5) penalty += 1;
          } else { runColor = modules[r][c]; runLen = 1; }
        }
      }
      for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
          const v = modules[r][c];
          if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) penalty += 3;
        }
      }
      const matchPattern = (arr, idx) => {
        const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
        const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
        let m1 = true, m2 = true;
        for (let k = 0; k < 11; k++) {
          if (arr[idx + k] !== p1[k]) m1 = false;
          if (arr[idx + k] !== p2[k]) m2 = false;
        }
        return m1 || m2;
      };
      for (let r = 0; r < size; r++) {
        for (let c = 0; c <= size - 11; c++) if (matchPattern(modules[r], c)) penalty += 40;
      }
      const colBuf = new Uint8Array(size);
      for (let c = 0; c < size; c++) {
        for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
        for (let r = 0; r <= size - 11; r++) if (matchPattern(colBuf, r)) penalty += 40;
      }
      let darkCount = 0;
      for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (modules[r][c]) darkCount++;
      const pct = (darkCount * 100) / (size * size);
      penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;
      return penalty;
    }

    const matrixCache = new Map();
    function generateMatrix(text, ecLevel = 'M') {
      const level = ecLevel === 'H' ? 'H' : 'M';
      const key = `${level}|${String(text || ' ')}`;
      if (matrixCache.has(key)) return matrixCache.get(key);

      const bytes = encodeUTF8(String(text || ' '));
      const { version, codewords } = buildCodewords(bytes, level);
      const size = version * 4 + 17;

      const base = Array.from({ length: size }, () => new Uint8Array(size));
      const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

      const setFunc = (r, c, val) => {
        if (r >= 0 && r < size && c >= 0 && c < size) {
          base[r][c] = val ? 1 : 0;
          isFunc[r][c] = 1;
        }
      };

      const drawFinder = (top, left) => {
        for (let dr = -1; dr <= 7; dr++) {
          for (let dc = -1; dc <= 7; dc++) {
            const r = top + dr, c = left + dc;
            if (r < 0 || r >= size || c < 0 || c >= size) continue;
            const isBorder = dr === -1 || dr === 7 || dc === -1 || dc === 7;
            const isOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
            const isInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            setFunc(r, c, !isBorder && (isOuter || isInner));
          }
        }
      };
      drawFinder(0, 0);
      drawFinder(0, size - 7);
      drawFinder(size - 7, 0);

      for (let i = 8; i < size - 8; i++) {
        setFunc(6, i, i % 2 === 0);
        setFunc(i, 6, i % 2 === 0);
      }

      const centers = ALIGN_POS[version];
      for (let i = 0; i < centers.length; i++) {
        for (let j = 0; j < centers.length; j++) {
          const cr = centers[i], cc = centers[j];
          if ((cr < 9 && cc < 9) || (cr < 9 && cc >= size - 8) || (cr >= size - 8 && cc < 9)) continue;
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) {
              setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
            }
          }
        }
      }

      const writeFormat = (grid, bits) => {
        const b = (idx) => (bits >> idx) & 1;
        const coords1 = [
          [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
          [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
        ];
        const coords2 = [
          [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8],
          [size - 5, 8], [size - 6, 8], [size - 7, 8],
          [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5],
          [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
        ];
        for (let k = 0; k < 15; k++) {
          const bitVal = b(14 - k);
          grid[coords1[k][0]][coords1[k][1]] = bitVal;
          grid[coords2[k][0]][coords2[k][1]] = bitVal;
          isFunc[coords1[k][0]][coords1[k][1]] = 1;
          isFunc[coords2[k][0]][coords2[k][1]] = 1;
        }
        grid[size - 8][8] = 1;
        isFunc[size - 8][8] = 1;
      };
      writeFormat(base, 0);

      if (version >= 7) {
        const vBits = computeVersionBits(version);
        for (let i = 0; i < 18; i++) {
          const bit = (vBits >> i) & 1;
          const r = Math.floor(i / 3), c = size - 11 + (i % 3);
          setFunc(r, c, bit);
          setFunc(c, r, bit);
        }
      }

      let bitIndex = 0;
      const totalBits = codewords.length * 8;
      let upward = true;
      for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
        if (rightCol === 6) rightCol = 5;
        for (let step = 0; step < size; step++) {
          const r = upward ? (size - 1 - step) : step;
          for (let dx = 0; dx < 2; dx++) {
            const c = rightCol - dx;
            if (!isFunc[r][c]) {
              let bit = 0;
              if (bitIndex < totalBits) {
                bit = (codewords[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1;
                bitIndex++;
              }
              base[r][c] = bit;
            }
          }
        }
        upward = !upward;
      }

      let bestPenalty = Infinity, bestGrid = null;
      for (let mask = 0; mask < 8; mask++) {
        const candidate = base.map(row => new Uint8Array(row));
        for (let r = 0; r < size; r++) {
          for (let c = 0; c < size; c++) {
            if (!isFunc[r][c] && maskBit(mask, r, c)) candidate[r][c] ^= 1;
          }
        }
        writeFormat(candidate, computeFormatBits(level, mask));
        const pen = evaluatePenalty(candidate, size);
        if (pen < bestPenalty) { bestPenalty = pen; bestGrid = candidate; }
      }

      const result = { size, modules: bestGrid };
      if (matrixCache.size > 600) matrixCache.clear();
      matrixCache.set(key, result);
      return result;
    }

    const dataUrlCache = new Map();
    function toDataURL(text, pixelSize = 320, quietModules = 2, ecLevel = 'M') {
      const level = ecLevel === 'H' ? 'H' : 'M';
      const key = `${level}|${text}|${pixelSize}|${quietModules}`;
      if (dataUrlCache.has(key)) return dataUrlCache.get(key);

      const { size, modules } = generateMatrix(text, level);
      const totalModules = size + quietModules * 2;
      const scale = Math.max(2, Math.floor(pixelSize / totalModules));
      const dim = totalModules * scale;

      const canvas = document.createElement('canvas');
      canvas.width = dim;
      canvas.height = dim;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, dim, dim);
      ctx.fillStyle = '#000000';

      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (modules[r][c]) {
            ctx.fillRect((c + quietModules) * scale, (r + quietModules) * scale, scale, scale);
          }
        }
      }

      const url = canvas.toDataURL('image/png');
      if (dataUrlCache.size > 600) dataUrlCache.clear();
      dataUrlCache.set(key, url);
      return url;
    }

    return { generateMatrix, toDataURL };
  })();

  /* -------------------------------------------------------------------
     2. DEVICE-AWARE TEXT FITTER & CONDENSED SVG RENDERER
     ------------------------------------------------------------------- */
  let _textMeasureCtx = null;

  function computeFittedTextSpec(code, slotW, slotH, sidePad, heightRatio = 0.48) {
    if (!_textMeasureCtx) {
      const c = document.createElement('canvas');
      _textMeasureCtx = c.getContext('2d');
    }
    const text = String(code || ' ');
    _textMeasureCtx.font = `800 100px ${STICKER_FONT_STACK}`;

    const sampleCharW = Math.max(30, _textMeasureCtx.measureText('A000000000').width / 10);
    const textWidthRatio = Math.max(0.8, (_textMeasureCtx.measureText(text).width * 1.08) / 100);

    const scaleX = Math.max(0.45, Math.min(0.85, 31 / sampleCharW));
    const usableW = Math.max(10, slotW - sidePad * 2);

    const maxFontByWidth = usableW / (textWidthRatio * scaleX);
    const maxFontByHeight = (slotH * heightRatio) / 0.72;
    const fontSize = Math.max(6, Math.min(maxFontByWidth, maxFontByHeight));

    return { fontSize, scaleX };
  }

  function buildFittedTextSVG(code, geom) {
    const isSingle = geom.layout === 'single';
    const qrMm = Math.min(geom.h * 0.70, geom.w * (isSingle ? 0.28 : 0.20));
    const padXMm = Math.max(2, geom.w * 0.038);
    const slotWMm = isSingle
      ? Math.max(12, geom.w - padXMm * 2 - qrMm - 1.2)
      : Math.max(12, geom.w - padXMm * 2 - qrMm * 2 - 0.8);
    const sidePadMm = Math.max(1.8, Math.min(3.5, slotWMm * 0.045));

    const vbW = Number((slotWMm * 10).toFixed(1));
    const vbH = Number((geom.h * 10).toFixed(1));
    const cx = Number((vbW / 2).toFixed(1));
    const cy = Number((vbH / 2).toFixed(1));

    const { fontSize, scaleX } = computeFittedTextSpec(code, vbW, vbH, sidePadMm * 10, isSingle ? 0.54 : 0.48);
    const safeCode = escapeHtml(code);

    return `<svg viewBox="0 0 ${vbW} ${vbH}" preserveAspectRatio="xMidYMid meet" aria-label="${safeCode}">` +
      `<text x="0" y="0" dy="0.35em" text-anchor="middle" ` +
      `font-family="${STICKER_FONT_STACK.replace(/"/g, '&quot;')}" ` +
      `font-weight="800" font-size="${fontSize.toFixed(1)}" fill="#000000" ` +
      `transform="translate(${cx}, ${cy}) scale(${scaleX.toFixed(3)}, 1)">${safeCode}</text></svg>`;
  }

  /* -------------------------------------------------------------------
     3. PURE-JS VECTOR PDF GENERATOR (A4/Letter, Offsets, Skip Slots, M/H, Single/Dual)
     ------------------------------------------------------------------- */
  const VectorPDF = (() => {
    const MM_TO_PT = 72 / 25.4;

    const HELV_BOLD_WIDTHS = {
      ' ': 278, '!': 333, '"': 474, '#': 556, '$': 556, '%': 889, '&': 722, "'": 238,
      '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
      '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
      '8': 556, '9': 556, ':': 333, ';': 333, '<': 584, '=': 584, '>': 584, '?': 611,
      '@': 975, 'A': 722, 'B': 722, 'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778,
      'H': 722, 'I': 278, 'J': 556, 'K': 722, 'L': 611, 'M': 833, 'N': 722, 'O': 778,
      'P': 667, 'Q': 778, 'R': 722, 'S': 667, 'T': 611, 'U': 722, 'V': 667, 'W': 944,
      'X': 667, 'Y': 667, 'Z': 611, '[': 333, '\\': 278, ']': 333, '^': 584, '_': 556,
      'a': 556, 'b': 611, 'c': 556, 'd': 611, 'e': 556, 'f': 333, 'g': 611, 'h': 611,
      'i': 278, 'j': 278, 'k': 556, 'l': 278, 'm': 889, 'n': 611, 'o': 611, 'p': 611,
      'q': 611, 'r': 389, 's': 556, 't': 333, 'u': 611, 'v': 556, 'w': 778, 'x': 556,
      'y': 556, 'z': 500
    };

    function fmt(n) { return Number(n).toFixed(2); }

    function hexToPdfRGB(hex) {
      const clean = String(hex || '#2563eb').replace('#', '');
      const r = parseInt(clean.slice(0, 2), 16) / 255;
      const g = parseInt(clean.slice(2, 4), 16) / 255;
      const b = parseInt(clean.slice(4, 6), 16) / 255;
      return `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)}`;
    }

    function sanitizePdfAscii(str) {
      return String(str || '')
        .replace(/[^\x20-\x7E]/g, '?')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');
    }

    function measureTextUnits(str) {
      let total = 0;
      for (let i = 0; i < str.length; i++) total += HELV_BOLD_WIDTHS[str[i]] || 611;
      return total;
    }

    function drawStickerCommands(code, xMm, yTopMm, pageHMm, geom, levelPalette) {
      const cmds = [];
      const xPt = xMm * MM_TO_PT;
      const wPt = geom.w * MM_TO_PT;
      const hPt = geom.h * MM_TO_PT;
      const yBottomPt = (pageHMm - yTopMm - geom.h) * MM_TO_PT;
      const isSingle = geom.layout === 'single';

      if (geom.levelColor) {
        const barHMm = Math.max(1.2, geom.h * 0.065);
        const barHPt = barHMm * MM_TO_PT;
        const rgb = hexToPdfRGB(getLevelColor(code, levelPalette));
        cmds.push(`${rgb} rg`);
        cmds.push(`${fmt(xPt)} ${fmt(yBottomPt + hPt - barHPt)} ${fmt(wPt)} ${fmt(barHPt)} re`);
        cmds.push(`${fmt(xPt)} ${fmt(yBottomPt)} ${fmt(wPt)} ${fmt(barHPt)} re f`);
      }

      const qrMm = Math.min(geom.h * 0.70, geom.w * (isSingle ? 0.28 : 0.20));
      const padXMm = Math.max(2, geom.w * 0.038);
      const qrPt = qrMm * MM_TO_PT;
      const padXPt = padXMm * MM_TO_PT;
      const padYPt = (hPt - qrPt) / 2;

      const { size, modules } = OfflineQR.generateMatrix(code, geom.ecLevel || 'M');
      const quiet = 1;
      const modPt = qrPt / (size + quiet * 2);
      const drawMod = modPt + 0.03;
      const qrTopPt = yBottomPt + hPt - padYPt;

      const drawQR = (leftPt) => {
        cmds.push('0 0 0 rg');
        for (let r = 0; r < size; r++) {
          const my = qrTopPt - (r + quiet + 1) * modPt;
          for (let c = 0; c < size; c++) {
            if (modules[r][c]) {
              const mx = leftPt + (c + quiet) * modPt;
              cmds.push(`${fmt(mx)} ${fmt(my)} ${fmt(drawMod)} ${fmt(drawMod)} re`);
            }
          }
        }
        cmds.push('f');
      };

      drawQR(xPt + padXPt);
      if (!isSingle) {
        drawQR(xPt + wPt - padXPt - qrPt);
      }

      const tz = 52;
      const textAreaLeftPt = xPt + padXPt + qrPt;
      const textAreaRightPt = isSingle ? (xPt + wPt - padXPt) : (xPt + wPt - padXPt - qrPt);
      const textAreaWidthPt = Math.max(20, textAreaRightPt - textAreaLeftPt);
      const availTextPt = Math.max(18, textAreaWidthPt - 4.8 * MM_TO_PT);
      const cleanRaw = String(code || '').replace(/[^\x20-\x7E]/g, '?');
      const textUnits = Math.max(1000, measureTextUnits(cleanRaw));

      const maxFontByWidth = (availTextPt * 1000) / (textUnits * (tz / 100));
      const maxFontByHeight = (hPt * (isSingle ? 0.60 : 0.56)) / 0.718;
      const fontPt = Math.max(7, Math.min(maxFontByWidth, maxFontByHeight));

      const renderedW = (textUnits * fontPt / 1000) * (tz / 100);
      const textX = textAreaLeftPt + (textAreaWidthPt - renderedW) / 2;
      const textY = yBottomPt + (hPt - 0.718 * fontPt) / 2;

      cmds.push('0 0 0 rg');
      cmds.push(`BT /F1 ${fmt(fontPt)} Tf ${tz} Tz ${fmt(textX)} ${fmt(textY)} Td (${sanitizePdfAscii(cleanRaw)}) Tj ET`);

      if (geom.cutLines) {
        cmds.push('0.53 0.53 0.53 RG 0.85 w');
        cmds.push(`${fmt(xPt)} ${fmt(yBottomPt)} ${fmt(wPt)} ${fmt(hPt)} re S`);
      }

      return cmds.join('\n');
    }

    function buildPDFBlob(codes, geom, levelPalette) {
      const expanded = [];
      codes.forEach(code => {
        for (let c = 0; c < geom.copies; c++) expanded.push(code);
      });

      let pageWMm, pageHMm;
      const pageStreams = [];

      if (geom.mode === 'thermal') {
        pageWMm = geom.w;
        pageHMm = geom.h;
        expanded.forEach(code => {
          pageStreams.push(drawStickerCommands(code, 0, 0, pageHMm, geom, levelPalette));
        });
      } else {
        pageWMm = geom.pageW || 210;
        pageHMm = geom.pageH || 297;
        const topMarginMm = Math.max(0, Math.min(50, Number(geom.topMarginMm ?? 10)));
        const leftOffsetMm = Number(geom.leftOffsetMm || 0);
        const usableHMm = Math.max(geom.h, pageHMm - topMarginMm - 8);
        const cols = geom.cols;
        const rows = Math.max(1, Math.floor((usableHMm + geom.rowGap) / (geom.h + geom.rowGap)));
        const perPage = cols * rows;
        const totalGridW = cols * geom.w + (cols - 1) * geom.colGap;
        const startXMm = (pageWMm - totalGridW) / 2 + leftOffsetMm;

        const skip = Math.max(0, Math.min(perPage - 1, Math.floor(Number(geom.skipSlots) || 0)));
        const padded = new Array(skip).fill(null).concat(expanded);

        for (let i = 0; i < padded.length; i += perPage) {
          const chunk = padded.slice(i, i + perPage);
          const pageCmds = [];
          chunk.forEach((code, idx) => {
            if (code === null) return;
            const col = idx % cols;
            const row = Math.floor(idx / cols);
            const xMm = startXMm + col * (geom.w + geom.colGap);
            const yTopMm = topMarginMm + row * (geom.h + geom.rowGap);
            pageCmds.push(drawStickerCommands(code, xMm, yTopMm, pageHMm, geom, levelPalette));
          });
          pageStreams.push(pageCmds.join('\n'));
        }
      }

      const pageWPt = fmt(pageWMm * MM_TO_PT);
      const pageHPt = fmt(pageHMm * MM_TO_PT);

      const objects = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'];
      const pageObjIds = [];

      pageStreams.forEach(stream => {
        const contentObjId = objects.length + 1;
        objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
        const pageObjId = objects.length + 1;
        pageObjIds.push(pageObjId);
        objects.push(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWPt} ${pageHPt}] ` +
          `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`
        );
      });

      objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
      objects[1] = `<< /Type /Pages /Kids [${pageObjIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`;

      let pdf = '%PDF-1.4\n';
      const offsets = [0];
      for (let i = 0; i < objects.length; i++) {
        offsets.push(pdf.length);
        pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
      }

      const xrefOffset = pdf.length;
      pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      for (let i = 1; i <= objects.length; i++) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

      return new Blob([pdf], { type: 'application/pdf' });
    }

    return { buildPDFBlob };
  })();

  return {
    STICKER_FONT_STACK,
    escapeHtml,
    getLevelColor,
    OfflineQR,
    computeFittedTextSpec,
    buildFittedTextSVG,
    VectorPDF
  };
})();
