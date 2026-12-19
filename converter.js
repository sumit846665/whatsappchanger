(() => {
  'use strict';

  const AUDIO_EXTS = new Set(['opus', 'm4a', 'mp3', 'ogg', 'aac', 'wav', 'amr', '3ga']);
  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder('utf-8');

  // --- CRC32 ---
  const CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  // --- DOS Date/Time Helpers ---
  function decodeDosDateTime(dosTime, dosDate) {
    return {
      year: ((dosDate >> 9) & 0x7f) + 1980,
      month: (dosDate >> 5) & 0x0f,
      day: dosDate & 0x1f,
      hour: (dosTime >> 11) & 0x1f,
      minute: (dosTime >> 5) & 0x3f,
      second: (dosTime & 0x1f) * 2,
    };
  }

  function encodeDosDateTime(dt) {
    const year = Math.max(1980, dt.year);
    const dosDate = ((year - 1980) << 9) | (dt.month << 5) | dt.day;
    const dosTime = (dt.hour << 11) | (dt.minute << 5) | Math.floor(dt.second / 2);
    return { dosTime, dosDate };
  }

  function formatTimestamp(dt) {
    const p = (n) => String(n).padStart(2, '0');
    return `${dt.year}-${p(dt.month)}-${p(dt.day)} ${p(dt.hour)}:${p(dt.minute)}:${p(dt.second)}`;
  }

  // --- CompressionStream / DecompressionStream ---
  async function inflateRaw(bytes) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(buf);
  }

  async function deflateRaw(bytes) {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const buf = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(buf);
  }

  // --- Pure-JS ZIP Parser ---
  async function parseZip(buffer) {
    const u8 = new Uint8Array(buffer);
    const dv = new DataView(buffer);

    // Find EOCD (0x06054b50)
    let eocdOffset = -1;
    const minOffset = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOffset; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) throw new Error('Invalid ZIP file: EOCD signature not found.');

    const totalEntries = dv.getUint16(eocdOffset + 10, true);
    let cdOffset = dv.getUint32(eocdOffset + 16, true);
    const entries = [];

    for (let idx = 0; idx < totalEntries; idx++) {
      if (dv.getUint32(cdOffset, true) !== 0x02014b50) {
        throw new Error('Invalid ZIP Central Directory header.');
      }
      const flags = dv.getUint16(cdOffset + 8, true);
      const method = dv.getUint16(cdOffset + 10, true);
      const dosTime = dv.getUint16(cdOffset + 12, true);
      const dosDate = dv.getUint16(cdOffset + 14, true);
      const compSize = dv.getUint32(cdOffset + 20, true);
      const nameLen = dv.getUint16(cdOffset + 28, true);
      const extraLen = dv.getUint16(cdOffset + 30, true);
      const commentLen = dv.getUint16(cdOffset + 32, true);
      const localHeaderOffset = dv.getUint32(cdOffset + 42, true);

      const nameBytes = u8.subarray(cdOffset + 46, cdOffset + 46 + nameLen);
      const name = textDecoder.decode(nameBytes);

      // Local file header
      if (dv.getUint32(localHeaderOffset, true) !== 0x04034b50) {
        throw new Error(`Invalid local header for ${name}`);
      }
      const lNameLen = dv.getUint16(localHeaderOffset + 26, true);
      const lExtraLen = dv.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const compData = u8.subarray(dataStart, dataStart + compSize);

      let data;
      if (method === 0) {
        data = new Uint8Array(compData);
      } else if (method === 8) {
        data = await inflateRaw(compData);
      } else {
        throw new Error(`Unsupported compression method (${method}) for ${name}`);
      }

      entries.push({
        name,
        flags,
        dateTime: decodeDosDateTime(dosTime, dosDate),
        data,
        isDir: name.endsWith('/'),
      });

      cdOffset += 46 + nameLen + extraLen + commentLen;
    }

    return entries;
  }

  // --- Pure-JS ZIP Builder ---
  async function buildZip(entries) {
    const localParts = [];
    const cdParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = textEncoder.encode(entry.name);
      const rawData = entry.data;
      const crc = crc32(rawData);
      const { dosTime, dosDate } = encodeDosDateTime(entry.dateTime);

      let method = 8;
      let payload = await deflateRaw(rawData);
      if (payload.length >= rawData.length) {
        method = 0;
        payload = rawData;
      }

      const flags = 0x0800; // UTF-8 filename

      // Local File Header (30 bytes + name)
      const lfh = new Uint8Array(30 + nameBytes.length);
      const ldv = new DataView(lfh.buffer);
      ldv.setUint32(0, 0x04034b50, true);
      ldv.setUint16(4, 20, true);
      ldv.setUint16(6, flags, true);
      ldv.setUint16(8, method, true);
      ldv.setUint16(10, dosTime, true);
      ldv.setUint16(12, dosDate, true);
      ldv.setUint32(14, crc, true);
      ldv.setUint32(18, payload.length, true);
      ldv.setUint32(22, rawData.length, true);
      ldv.setUint16(26, nameBytes.length, true);
      ldv.setUint16(28, 0, true);
      lfh.set(nameBytes, 30);

      localParts.push(lfh, payload);

      // Central Directory Header (46 bytes + name)
      const cdh = new Uint8Array(46 + nameBytes.length);
      const cdv = new DataView(cdh.buffer);
      cdv.setUint32(0, 0x02014b50, true);
      cdv.setUint16(4, 20, true);
      cdv.setUint16(6, 20, true);
      cdv.setUint16(8, flags, true);
      cdv.setUint16(10, method, true);
      cdv.setUint16(12, dosTime, true);
      cdv.setUint16(14, dosDate, true);
      cdv.setUint32(16, crc, true);
      cdv.setUint32(20, payload.length, true);
      cdv.setUint32(24, rawData.length, true);
      cdv.setUint16(28, nameBytes.length, true);
      cdv.setUint16(30, 0, true);
      cdv.setUint16(32, 0, true);
      cdv.setUint16(34, 0, true);
      cdv.setUint16(36, 0, true);
      cdv.setUint32(38, 0, true);
      cdv.setUint32(42, offset, true);
      cdh.set(nameBytes, 46);

      cdParts.push(cdh);
      offset += lfh.length + payload.length;
    }

    const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const edv = new DataView(eocd.buffer);
    edv.setUint32(0, 0x06054b50, true);
    edv.setUint16(4, 0, true);
    edv.setUint16(6, 0, true);
    edv.setUint16(8, entries.length, true);
    edv.setUint16(10, entries.length, true);
    edv.setUint32(12, cdSize, true);
    edv.setUint32(16, offset, true);
    edv.setUint16(20, 0, true);

    return new Blob([...localParts, ...cdParts, eocd], { type: 'application/zip' });
  }

  // --- Date Shifting Logic (Strict Calendar + Random Jitter) ---
  function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
  }

  function dateToUtcMs(d) {
    return Date.UTC(d.year, d.month - 1, d.day);
  }

  function shiftCalendarDate(year, month, day, monthsBack, jitterDays = 0) {
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new Error(`Invalid month (${month}) detected in date ${year}-${month}-${day}. Please check the chat date format (DD/MM vs MM/DD).`);
    }
    const maxInputDay = daysInMonth(year, month);
    const safeDay = Math.min(Math.max(1, day), maxInputDay);

    const totalMonths = year * 12 + (month - 1) - monthsBack;
    const baseYear = Math.floor(totalMonths / 12);
    const baseMonth = ((totalMonths % 12) + 12) % 12 + 1;
    const maxDay = daysInMonth(baseYear, baseMonth);
    const clampedDay = Math.min(safeDay, maxDay);

    const utc = new Date(Date.UTC(baseYear, baseMonth - 1, clampedDay + jitterDays));
    const finalYear = utc.getUTCFullYear();
    const finalMonth = utc.getUTCMonth() + 1;
    const finalDay = Math.min(utc.getUTCDate(), daysInMonth(finalYear, finalMonth));
    return { year: finalYear, month: finalMonth, day: finalDay };
  }

  function randomInt(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function dateKey(y, m, d) {
    const p2 = (n) => String(n).padStart(2, '0');
    return `${y}-${p2(m)}-${p2(d)}`;
  }

  function buildDateMapping(uniqueDates, monthsBack, jitterMin, jitterMax, preserveOrder) {
    const sorted = Array.from(uniqueDates.values()).sort((a, b) => dateToUtcMs(a) - dateToUtcMs(b));
    const map = new Map();
    const now = new Date();
    const todayMs = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const ONE_DAY_MS = 86400000;
    let prevMs = -Infinity;

    for (const d of sorted) {
      const origMs = dateToUtcMs(d);
      // Hard ceiling: NEVER allow a future date, NEVER exceed original year,
      // and when monthsBack > 0 NEVER allow shifted date >= original date.
      const maxAllowedMs = monthsBack > 0
        ? Math.min(origMs - ONE_DAY_MS, todayMs)
        : Math.min(origMs, todayMs);

      const clampToAllowed = (cand) => {
        let ms = dateToUtcMs(cand);
        if (ms > maxAllowedMs || cand.year > d.year) {
          ms = Math.min(maxAllowedMs, Date.UTC(d.year, 11, 31));
        }
        const dt = new Date(ms);
        return {
          year: dt.getUTCFullYear(),
          month: dt.getUTCMonth() + 1,
          day: dt.getUTCDate(),
        };
      };

      const lo = Math.min(jitterMin, jitterMax);
      const hi = Math.max(jitterMin, jitterMax);
      let shifted = clampToAllowed(shiftCalendarDate(d.year, d.month, d.day, monthsBack, randomInt(lo, hi)));

      if (preserveOrder && dateToUtcMs(shifted) < prevMs) {
        const valid = [];
        for (let j = lo; j <= hi; j++) {
          const cand = clampToAllowed(shiftCalendarDate(d.year, d.month, d.day, monthsBack, j));
          const cms = dateToUtcMs(cand);
          if (cms >= prevMs && cms <= maxAllowedMs && cand.year <= d.year) {
            valid.push(cand);
          }
        }
        if (valid.length > 0) {
          shifted = valid[Math.floor(Math.random() * valid.length)];
        } else {
          // Keep chronological without ever exceeding maxAllowedMs or original year
          const safeMs = Math.min(prevMs, maxAllowedMs, Date.UTC(d.year, 11, 31));
          const safeDt = new Date(safeMs);
          shifted = {
            year: safeDt.getUTCFullYear(),
            month: safeDt.getUTCMonth() + 1,
            day: safeDt.getUTCDate(),
          };
        }
      }

      prevMs = dateToUtcMs(shifted);
      map.set(dateKey(d.year, d.month, d.day), shifted);
    }
    return map;
  }

  const HEADER_LINE_RE = /^([\uFEFF\u200E\u200F]*\[?)(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?=,\s+\d{1,2}:\d{2})/gm;

  function detectDateOrder(text, hint) {
    let dmyImpossible = 0; // second part > 12 => impossible in DMY, must be MDY
    let mdyImpossible = 0; // first part > 12 => impossible in MDY, must be DMY
    let dmyFilenameMatches = 0;
    let mdyFilenameMatches = 0;
    let dmyMonotonicScore = 0;
    let mdyMonotonicScore = 0;
    let zeroPadVotes = 0;
    let noPadVotes = 0;

    const lines = text.split(/\r?\n/);
    let prevDmy = -Infinity;
    let prevMdy = -Infinity;
    const lineHdr = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2})\/(\d{1,2})\/(\d{2,4}),\s+\d{1,2}:\d{2}(.*)$/;

    for (const line of lines) {
      const m = line.match(lineHdr);
      if (!m) continue;
      const p1 = m[1];
      const p2 = m[2];
      const a = parseInt(p1, 10);
      const b = parseInt(p2, 10);
      const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
      const rest = m[4] || '';

      if (a < 10) {
        if (p1.length === 2 && p1.startsWith('0')) zeroPadVotes++;
        else noPadVotes++;
      }
      if (b < 10) {
        if (p2.length === 2 && p2.startsWith('0')) zeroPadVotes++;
        else noPadVotes++;
      }

      if (b > 12) dmyImpossible++;
      if (a > 12) mdyImpossible++;

      // Cross-check with attached media filename YYYYMMDD on the same line
      const fn = rest.match(/\b[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[a-zA-Z0-9]+\b/);
      if (fn) {
        const fy = parseInt(fn[1], 10);
        const fm = parseInt(fn[2], 10);
        const fd = parseInt(fn[3], 10);
        if (fy === yr && fm === a && fd === b) mdyFilenameMatches++;
        if (fy === yr && fm === b && fd === a) dmyFilenameMatches++;
      }

      // Chronological monotonicity + calendar validity check
      if (b >= 1 && b <= 12 && a >= 1 && a <= daysInMonth(yr, b)) {
        const ms = Date.UTC(yr, b - 1, a);
        if (ms >= prevDmy) dmyMonotonicScore++;
        prevDmy = ms;
      } else {
        dmyMonotonicScore -= 2;
      }
      if (a >= 1 && a <= 12 && b >= 1 && b <= daysInMonth(yr, a)) {
        const ms = Date.UTC(yr, a - 1, b);
        if (ms >= prevMdy) mdyMonotonicScore++;
        prevMdy = ms;
      } else {
        mdyMonotonicScore -= 2;
      }
    }

    const padZero = zeroPadVotes > noPadVotes;

    let detected = 'dmy';
    if (dmyImpossible > 0 && mdyImpossible === 0) {
      detected = 'mdy';
    } else if (mdyImpossible > 0 && dmyImpossible === 0) {
      detected = 'dmy';
    } else if (mdyFilenameMatches !== dmyFilenameMatches) {
      detected = mdyFilenameMatches > dmyFilenameMatches ? 'mdy' : 'dmy';
    } else if (mdyMonotonicScore !== dmyMonotonicScore) {
      detected = mdyMonotonicScore > dmyMonotonicScore ? 'mdy' : 'dmy';
    }

    if (hint === 'dmy') {
      if (dmyImpossible > 0 && mdyImpossible === 0) {
        return {
          order: 'mdy',
          padZero,
          autoCorrected: true,
          reason: `Auto-corrected DD/MM → MM/DD (${dmyImpossible} message date(s) had month > 12).`,
        };
      }
      if (mdyFilenameMatches > dmyFilenameMatches && mdyImpossible === 0) {
        return {
          order: 'mdy',
          padZero,
          autoCorrected: true,
          reason: `Auto-corrected DD/MM → MM/DD (matched attached media filename date).`,
        };
      }
      return { order: 'dmy', padZero, autoCorrected: false, reason: 'Manual: DD/MM' };
    }
    if (hint === 'mdy') {
      if (mdyImpossible > 0 && dmyImpossible === 0) {
        return {
          order: 'dmy',
          padZero,
          autoCorrected: true,
          reason: `Auto-corrected MM/DD → DD/MM (${mdyImpossible} message date(s) had month > 12).`,
        };
      }
      if (dmyFilenameMatches > mdyFilenameMatches && dmyImpossible === 0) {
        return {
          order: 'dmy',
          padZero,
          autoCorrected: true,
          reason: `Auto-corrected MM/DD → DD/MM (matched attached media filename date).`,
        };
      }
      return { order: 'mdy', padZero, autoCorrected: false, reason: 'Manual: MM/DD' };
    }
    return {
      order: detected,
      padZero,
      autoCorrected: false,
      reason: `Auto-detected format: ${detected === 'mdy' ? 'MM/DD (US Export)' : 'DD/MM (India / Global)'}`,
    };
  }

  function normalizeName(s) {
    return (s || '').toLowerCase().replace(/[\s_]+/g, ' ').trim();
  }

  function extractOtherPersonName(txtName, zipName) {
    const candidates = [txtName || '', zipName || ''];
    for (const raw of candidates) {
      const base = raw.split('/').pop().replace(/\.(txt|zip)$/i, '');
      const m = base.match(/^WhatsApp[\s_]+Chat[\s_]+(?:with|-)\s*(.+)$/i)
        || base.match(/^WhatsApp[\s_]+Chat[\s_]+with[\s_]+(.+)$/i);
      if (m && m[1]) {
        const cleaned = normalizeName(m[1]);
        if (cleaned) return cleaned;
      }
    }
    return '';
  }

  function detectSelfSender(text, txtName, zipName) {
    const otherNorm = extractOtherPersonName(txtName, zipName);
    const stats = new Map();
    const senderRe = /^[\uFEFF\u200E\u200F]*\[?\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?\]?\s*-\s*([^:\r\n]+?):\s+(.*)$/gm;
    let sm;
    while ((sm = senderRe.exec(text)) !== null) {
      const sender = sm[1].trim();
      const body = sm[2];
      if (!sender) continue;
      if (!stats.has(sender)) stats.set(sender, { sender, msgCount: 0, audioCount: 0 });
      const st = stats.get(sender);
      st.msgCount++;
      if (/\.(opus|m4a|mp3|ogg|aac|wav|amr|3ga)\b/i.test(body)) {
        st.audioCount++;
      }
    }

    const allSenders = Array.from(stats.values());
    if (!allSenders.length) return '';

    const sortByBest = (a, b) => (b.audioCount - a.audioCount) || (b.msgCount - a.msgCount);

    if (otherNorm) {
      const selfCandidates = allSenders.filter((s) => normalizeName(s.sender) !== otherNorm);
      if (selfCandidates.length > 0) {
        selfCandidates.sort(sortByBest);
        return selfCandidates[0].sender;
      }
      // Every named sender matched the contact (e.g. our sender was blank "- : ")
      return '';
    }

    // Fallback when export filename doesn't specify "WhatsApp Chat with <Name>"
    allSenders.sort(sortByBest);
    return allSenders[0].sender;
  }

  function shiftMediaFilename(name, monthsBack, dateMap = null) {
    const slashIdx = name.lastIndexOf('/');
    const dir = slashIdx >= 0 ? name.slice(0, slashIdx + 1) : '';
    const base = slashIdx >= 0 ? name.slice(slashIdx + 1) : name;

    const shiftedBase = base.replace(
      /^([A-Z]{2,5})-(\d{4})(\d{2})(\d{2})-(WA\d+\.[^.]+)$/i,
      (_, prefix, y, m, d, suffix) => {
        const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
        const nd = (dateMap && dateMap.get(dateKey(yi, mi, di))) || shiftCalendarDate(yi, mi, di, monthsBack);
        const p2 = (n) => String(n).padStart(2, '0');
        return `${prefix}-${nd.year}${p2(nd.month)}${p2(nd.day)}-${suffix}`;
      }
    );
    return dir + shiftedBase;
  }

  function getExt(filename) {
    const dot = filename.lastIndexOf('.');
    return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : '';
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  // --- Pure-JS JPEG EXIF Injector/Updater ---
  function buildExifApp1(dtStr, tzStr = '+05:30') {
    const dtBytes = textEncoder.encode(`${dtStr}\0`);
    const tzBytes = textEncoder.encode(`${tzStr}\0`);
    const ifd0Count = 2;
    const exifCount = 5;
    const exifIfdOffset = 8 + (2 + ifd0Count * 12 + 4);
    const dataOffset = exifIfdOffset + (2 + exifCount * 12 + 4);

    const offDt0 = dataOffset;
    const offDtOrig = offDt0 + dtBytes.length;
    const offDtDig = offDtOrig + dtBytes.length;
    const offTz0 = offDtDig + dtBytes.length;
    const offTz1 = offTz0 + tzBytes.length;
    const offTz2 = offTz1 + tzBytes.length;

    const totalTiffLen = offTz2 + tzBytes.length;
    const app1Len = 2 + 6 + totalTiffLen;
    const out = new Uint8Array(2 + app1Len);
    const dv = new DataView(out.buffer);

    out[0] = 0xff; out[1] = 0xe1;
    dv.setUint16(2, app1Len, false);
    out.set(textEncoder.encode('Exif\0\0'), 4);

    const t = 10; // TIFF base offset in `out`
    out[t] = 0x49; out[t + 1] = 0x49; // 'II'
    dv.setUint16(t + 2, 42, true);
    dv.setUint32(t + 4, 8, true);

    const writeEntry = (pos, tag, typ, cnt, val) => {
      dv.setUint16(pos, tag, true);
      dv.setUint16(pos + 2, typ, true);
      dv.setUint32(pos + 4, cnt, true);
      dv.setUint32(pos + 8, val, true);
    };

    let p = t + 8;
    dv.setUint16(p, ifd0Count, true); p += 2;
    writeEntry(p, 0x0132, 2, dtBytes.length, offDt0); p += 12;
    writeEntry(p, 0x8769, 4, 1, exifIfdOffset); p += 12;
    dv.setUint32(p, 0, true); p += 4;

    dv.setUint16(p, exifCount, true); p += 2;
    writeEntry(p, 0x9003, 2, dtBytes.length, offDtOrig); p += 12;
    writeEntry(p, 0x9004, 2, dtBytes.length, offDtDig); p += 12;
    writeEntry(p, 0x9010, 2, tzBytes.length, offTz0); p += 12;
    writeEntry(p, 0x9011, 2, tzBytes.length, offTz1); p += 12;
    writeEntry(p, 0x9012, 2, tzBytes.length, offTz2); p += 12;
    dv.setUint32(p, 0, true);

    out.set(dtBytes, t + offDt0);
    out.set(dtBytes, t + offDtOrig);
    out.set(dtBytes, t + offDtDig);
    out.set(tzBytes, t + offTz0);
    out.set(tzBytes, t + offTz1);
    out.set(tzBytes, t + offTz2);
    return out;
  }

  function upsertJpegExif(jpgBytes, dtStr) {
    if (jpgBytes.length < 4 || jpgBytes[0] !== 0xff || jpgBytes[1] !== 0xd8) return jpgBytes;
    const chunks = [jpgBytes.subarray(0, 2)];
    let pos = 2;
    let inserted = false;
    const app1 = buildExifApp1(dtStr);

    while (pos < jpgBytes.length - 1 && jpgBytes[pos] === 0xff) {
      const marker = jpgBytes[pos + 1];
      if (marker === 0xda) { // SOS
        if (!inserted) { chunks.push(app1); inserted = true; }
        chunks.push(jpgBytes.subarray(pos));
        pos = jpgBytes.length;
        break;
      }
      const segLen = (jpgBytes[pos + 2] << 8) | jpgBytes[pos + 3];
      const segEnd = pos + 2 + segLen;
      const isOldExif = marker === 0xe1 && textDecoder.decode(jpgBytes.subarray(pos + 4, pos + 8)) === 'Exif';
      if (!isOldExif) {
        chunks.push(jpgBytes.subarray(pos, segEnd));
      }
      if (marker === 0xe0 && !inserted) {
        chunks.push(app1);
        inserted = true;
      }
      pos = segEnd;
    }
    if (!inserted) chunks.splice(1, 0, app1);
    if (pos < jpgBytes.length) chunks.push(jpgBytes.subarray(pos));

    const total = chunks.reduce((s, c) => s + c.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { merged.set(c, off); off += c.length; }
    return merged;
  }

  // --- DOM Elements ---
  const dropzone = document.getElementById('dropzone');
  const zipInput = document.getElementById('zipInput');
  const fileInfoPill = document.getElementById('fileInfoPill');
  const monthsBackInput = document.getElementById('monthsBack');
  const jitterMinInput = document.getElementById('jitterMin');
  const jitterMaxInput = document.getElementById('jitterMax');
  const preserveOrderInput = document.getElementById('preserveOrder');
  const dateFormatHint = document.getElementById('dateFormatHint');
  const audioOnlyMode = document.getElementById('audioOnlyMode');
  const pruneDeletedRefs = document.getElementById('pruneDeletedRefs');
  const shiftZipTimestamps = document.getElementById('shiftZipTimestamps');
  const findUserInput = document.getElementById('findUser');
  const replaceUserInput = document.getElementById('replaceUser');
  const customZipNameInput = document.getElementById('customZipName');
  const convertBtn = document.getElementById('convertBtn');
  const sampleBtn = document.getElementById('sampleBtn');
  const downloadBtn = document.getElementById('downloadBtn');

  const emptyState = document.getElementById('emptyState');
  const resultsContainer = document.getElementById('resultsContainer');
  const formatNotice = document.getElementById('formatNotice');
  const chatPreview = document.getElementById('chatPreview');
  const manifestBody = document.getElementById('manifestBody');
  const deletedList = document.getElementById('deletedList');

  let loadedFile = null;
  let convertedBlob = null;
  let convertedFileName = 'converted_chat.zip';

  // --- File Selection ---
  function handleFile(file) {
    if (!file || !file.name.toLowerCase().endsWith('.zip')) {
      alert('Please upload a valid .zip WhatsApp export file.');
      return;
    }
    loadedFile = file;
    fileInfoPill.textContent = `${file.name} (${formatBytes(file.size)})`;
    fileInfoPill.classList.remove('hidden');
    convertBtn.disabled = false;
  }

  dropzone.addEventListener('click', () => zipInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      zipInput.click();
    }
  });
  zipInput.addEventListener('change', (e) => {
    if (e.target.files.length) handleFile(e.target.files[0]);
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
  });

  // --- Built-in Sample ZIP Generator ---
  sampleBtn.addEventListener('click', async () => {
    const sampleChat = [
      '15/11/2026, 8:49 pm - Messages and calls are end-to-end encrypted.',
      '15/11/2026, 8:49 pm - Axora: hi',
      '11/12/2026, 1:22 pm - Axora: PTT-20261211-WA0004.opus (file attached)',
      '12/12/2026, 4:10 pm - Sumit: Please check this update.',
      '14/12/2026, 10:15 pm - Axora: IMG-20261214-WA0004.jpg (file attached)',
    ].join('\n');
    const tinyJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9]);
    const dummyOpus = textEncoder.encode('OggS\x00\x02OpusHeadWhatsAppSampleAudio');
    const dt = { year: 2026, month: 12, day: 14, hour: 22, minute: 54, second: 12 };
    const blob = await buildZip([
      { name: 'WhatsApp Chat with Sample.txt', dateTime: dt, data: textEncoder.encode(sampleChat) },
      { name: 'PTT-20261211-WA0004.opus', dateTime: dt, data: dummyOpus },
      { name: 'IMG-20261214-WA0004.jpg', dateTime: dt, data: tinyJpg },
    ]);
    const file = new File([blob], 'WhatsApp_Sample_Export.zip', { type: 'application/zip' });
    handleFile(file);
    convertBtn.click();
  });

  // --- Tabs ---
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
    });
  });

  // --- Core Conversion ---
  convertBtn.addEventListener('click', async () => {
    if (!loadedFile) return;
    convertBtn.disabled = true;
    const origHtml = convertBtn.innerHTML;
    convertBtn.textContent = 'Converting...';

    try {
      const buffer = await loadedFile.arrayBuffer();
      const entries = await parseZip(buffer);

      const monthsBack = Math.max(0, parseInt(monthsBackInput.value || '0', 10));
      const jitterMin = parseInt(jitterMinInput.value || '0', 10);
      const jitterMax = parseInt(jitterMaxInput.value || '0', 10);
      const preserveOrder = preserveOrderInput.checked;
      const onlyAudio = audioOnlyMode.checked;
      const pruneRefs = pruneDeletedRefs.checked;
      const shiftZipDt = shiftZipTimestamps.checked;
      const findUser = findUserInput.value.trim();
      const replaceUser = replaceUserInput.value.trim();
      const customZipName = customZipNameInput.value.trim().replace(/\.zip$/i, '');

      const keptEntries = [];
      const deletedNames = new Set();
      const manifestRows = [];

      let txtCount = 0;
      let audioCount = 0;
      let datesShiftedCount = 0;
      let userReplacedCount = 0;
      const shiftedDatesSet = new Set();
      let previewChatText = '';
      let previewTxtName = '';
      let detectedSelfSender = '';
      let lastFormatInfo = null;

      // Pass 1: Determine kept vs deleted files & collect all unique dates
      const rawKept = [];
      const uniqueDates = new Map();
      const txtFormatMap = new Map();
      const addUniqueDate = (y, m, d) => {
        if (!Number.isInteger(m) || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return;
        const k = dateKey(y, m, d);
        if (!uniqueDates.has(k)) uniqueDates.set(k, { year: y, month: m, day: d });
      };

      for (const entry of entries) {
        if (entry.isDir) continue;
        const ext = getExt(entry.name);
        const isTxt = ext === 'txt';
        const isAudio = AUDIO_EXTS.has(ext);

        if (onlyAudio && !isTxt && !isAudio) {
          deletedNames.add(entry.name.split('/').pop());
          continue;
        }
        rawKept.push(entry);
        addUniqueDate(entry.dateTime.year, entry.dateTime.month, entry.dateTime.day);

        const fnMatch = entry.name.match(/(?:^|\/)[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[^.]+$/i);
        if (fnMatch) {
          addUniqueDate(parseInt(fnMatch[1], 10), parseInt(fnMatch[2], 10), parseInt(fnMatch[3], 10));
        }
        if (isTxt) {
          const text = textDecoder.decode(entry.data);
          const fmtInfo = detectDateOrder(text, dateFormatHint.value);
          txtFormatMap.set(entry.name, fmtInfo);
          lastFormatInfo = fmtInfo;
          const lineRe = new RegExp(HEADER_LINE_RE.source, 'gm');
          let lm;
          while ((lm = lineRe.exec(text)) !== null) {
            const a = parseInt(lm[2], 10), b = parseInt(lm[3], 10);
            const fullYear = lm[4].length === 2 ? 2000 + parseInt(lm[4], 10) : parseInt(lm[4], 10);
            const month = fmtInfo.order === 'mdy' ? a : b;
            const day = fmtInfo.order === 'mdy' ? b : a;
            addUniqueDate(fullYear, month, day);
          }
          const refRe = /\b[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[a-zA-Z0-9]+\b/g;
          let rm;
          while ((rm = refRe.exec(text)) !== null) {
            addUniqueDate(parseInt(rm[1], 10), parseInt(rm[2], 10), parseInt(rm[3], 10));
          }
        }
      }

      const dateMap = buildDateMapping(uniqueDates, monthsBack, jitterMin, jitterMax, preserveOrder);

      // Pass 2: Process kept entries using unified random dateMap
      for (const entry of rawKept) {
        const ext = getExt(entry.name);
        const isTxt = ext === 'txt';
        const newName = isTxt ? entry.name : shiftMediaFilename(entry.name, monthsBack, dateMap);

        let newDt = { ...entry.dateTime };
        if (shiftZipDt) {
          // If media filename has a date, align ZIP timestamp with that media's shifted date
          const fnMatch = entry.name.match(/(?:^|\/)[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[^.]+$/i);
          const srcDate = fnMatch
            ? { year: parseInt(fnMatch[1], 10), month: parseInt(fnMatch[2], 10), day: parseInt(fnMatch[3], 10) }
            : { year: newDt.year, month: newDt.month, day: newDt.day };
          const shifted = dateMap.get(dateKey(srcDate.year, srcDate.month, srcDate.day))
            || shiftCalendarDate(srcDate.year, srcDate.month, srcDate.day, monthsBack);
          newDt.year = shifted.year;
          newDt.month = shifted.month;
          newDt.day = shifted.day;
        }

        let outData = entry.data;

        if (isTxt) {
          txtCount++;
          let text = textDecoder.decode(entry.data);
          const fmtInfo = txtFormatMap.get(entry.name) || detectDateOrder(text, dateFormatHint.value);
          const { order, padZero } = fmtInfo;

          // Optionally remove lines referencing deleted media
          if (pruneRefs && deletedNames.size > 0) {
            const lines = text.split(/\r?\n/);
            const filtered = [];
            for (const line of lines) {
              let hasDeleted = false;
              for (const delName of deletedNames) {
                if (line.includes(delName)) {
                  hasDeleted = true;
                  break;
                }
              }
              if (!hasDeleted) filtered.push(line);
            }
            text = filtered.join('\n');
          }

          // Shift line-start WhatsApp message header dates ONLY (supports BOM, [brackets], M/D/YY, DD/MM/YYYY)
          text = text.replace(
            new RegExp(HEADER_LINE_RE.source, 'gm'),
            (_, prefix, p1, p2, yr) => {
              const a = parseInt(p1, 10);
              const b = parseInt(p2, 10);
              const fullYear = yr.length === 2 ? 2000 + parseInt(yr, 10) : parseInt(yr, 10);
              const month = order === 'mdy' ? a : b;
              const day = order === 'mdy' ? b : a;
              const nd = dateMap.get(dateKey(fullYear, month, day))
                || shiftCalendarDate(fullYear, month, day, monthsBack);
              datesShiftedCount++;
              const fmtPart = (n) => padZero ? String(n).padStart(2, '0') : String(n);
              const outYr = yr.length === 2 ? String(nd.year).slice(-2) : String(nd.year);
              const formatted = order === 'mdy'
                ? `${fmtPart(nd.month)}/${fmtPart(nd.day)}/${outYr}`
                : `${fmtPart(nd.day)}/${fmtPart(nd.month)}/${outYr}`;
              shiftedDatesSet.add(formatted);
              return `${prefix}${formatted}`;
            }
          );

          // Shift media filename references inside chat text
          text = text.replace(
            /\b([A-Z]{2,5})-(\d{4})(\d{2})(\d{2})-(WA\d+\.[a-zA-Z0-9]+)\b/g,
            (_, prefix, y, m, d, suffix) => {
              const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
              const nd = dateMap.get(dateKey(yi, mi, di)) || shiftCalendarDate(yi, mi, di, monthsBack);
              const p = (n) => String(n).padStart(2, '0');
              return `${prefix}-${nd.year}${p(nd.month)}${p(nd.day)}-${suffix}`;
            }
          );

          // Replace username if provided
          if (findUser) {
            const escaped = findUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const reUser = new RegExp(escaped, 'g');
            const matches = text.match(reUser);
            if (matches) userReplacedCount += matches.length;
            text = text.replace(reUser, replaceUser);
          }

          previewChatText = text;
          previewTxtName = entry.name;
          outData = textEncoder.encode(text);

          // Detect OUR sender name (excludes contact name from "WhatsApp Chat with <Name>")
          if (!detectedSelfSender) {
            detectedSelfSender = detectSelfSender(text, entry.name, loadedFile.name);
          }
        } else {
          if (shiftZipDt && (ext === 'jpg' || ext === 'jpeg')) {
            const p2 = (n) => String(n).padStart(2, '0');
            const exifDt = `${newDt.year}:${p2(newDt.month)}:${p2(newDt.day)} ${p2(newDt.hour)}:${p2(newDt.minute)}:${p2(newDt.second)}`;
            outData = upsertJpegExif(outData, exifDt);
          }
          audioCount++;
        }

        keptEntries.push({
          name: newName,
          dateTime: newDt,
          data: outData,
        });

        manifestRows.push({
          orig: entry.name,
          next: newName,
          ts: formatTimestamp(newDt),
          badge: (!isTxt && shiftZipDt && (ext === 'jpg' || ext === 'jpeg')) ? 'EXIF + ZIP' : (shiftZipDt ? 'ZIP Header' : ''),
          size: formatBytes(outData.length),
        });
      }

      convertedBlob = await buildZip(keptEntries);
      const baseZipName = loadedFile.name.replace(/\.zip$/i, '');
      const rawOwnerName = customZipName || replaceUser || detectedSelfSender || baseZipName;
      const safeOwnerName = rawOwnerName.replace(/[\\/:*?"<>|]+/g, '_').trim() || baseZipName;
      convertedFileName = `${safeOwnerName}.zip`;

      // Update UI
      emptyState.classList.add('hidden');
      resultsContainer.classList.remove('hidden');
      downloadBtn.classList.remove('hidden');
      downloadBtn.lastChild.textContent = ` Download ${convertedFileName}`;

      if (lastFormatInfo && lastFormatInfo.reason) {
        formatNotice.textContent = lastFormatInfo.autoCorrected
          ? `⚠️ ${lastFormatInfo.reason}`
          : `✓ ${lastFormatInfo.reason}`;
        formatNotice.classList.toggle('warn', !!lastFormatInfo.autoCorrected);
        formatNotice.classList.remove('hidden');
      } else {
        formatNotice.classList.add('hidden');
      }

      document.getElementById('statKept').textContent = keptEntries.length;
      document.getElementById('statAudioCount').textContent = `${audioCount} audio + ${txtCount} txt`;
      document.getElementById('statDeleted').textContent = deletedNames.size;
      document.getElementById('statDates').textContent = datesShiftedCount;
      const sortedDates = Array.from(shiftedDatesSet);
      document.getElementById('statDateRange').textContent = sortedDates.length
        ? `${sortedDates[0]} → ${sortedDates[sortedDates.length - 1]}`
        : '—';
      document.getElementById('statSize').textContent = formatBytes(convertedBlob.size);
      document.getElementById('statUserReplaced').textContent = `${userReplacedCount} user replacements`;

      document.getElementById('manifestCount').textContent = manifestRows.length;
      document.getElementById('deletedCount').textContent = deletedNames.size;

      const previewSelfSender = replaceUser || detectedSelfSender;
      const previewOtherNorm = extractOtherPersonName(previewTxtName, loadedFile.name);
      renderChatPreview(previewChatText, previewSelfSender, previewOtherNorm);
      renderManifest(manifestRows);
      renderDeleted(Array.from(deletedNames));
    } catch (err) {
      alert(`Conversion error: ${err.message}`);
      console.error(err);
    } finally {
      convertBtn.disabled = false;
      convertBtn.innerHTML = origHtml;
    }
  });

  // --- Download ---
  downloadBtn.addEventListener('click', () => {
    if (!convertedBlob) return;
    const url = URL.createObjectURL(convertedBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = convertedFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  // --- Renderers ---
  function renderChatPreview(text, selfSender = '', otherPersonNorm = '') {
    chatPreview.innerHTML = '';
    if (!text) {
      chatPreview.innerHTML = '<div class="chat-system">No .txt chat file found in ZIP.</div>';
      return;
    }
    const lines = text.split(/\r?\n/).slice(0, 250);
    const msgRe = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?)\]?\s*-\s*([^:\r\n]+?):\s+(.*)$/;
    const sysRe = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?)\]?\s*-\s*(.*)$/;
    const selfNorm = normalizeName(selfSender);
    let fallbackSender = null;

    for (const line of lines) {
      if (!line.trim()) continue;
      const m = line.match(msgRe);
      if (m) {
        const [, time, rawSender, body] = m;
        const sender = rawSender.trim();
        const senderNorm = normalizeName(sender);

        let isSelf = false;
        if (selfNorm) {
          isSelf = senderNorm === selfNorm;
        } else if (otherPersonNorm) {
          isSelf = senderNorm !== otherPersonNorm;
        } else {
          if (!fallbackSender) fallbackSender = sender;
          isSelf = sender === fallbackSender;
        }

        const bubble = document.createElement('div');
        bubble.className = `chat-bubble${isSelf ? ' alt' : ''}`;

        const meta = document.createElement('div');
        meta.className = 'chat-meta';
        const sSpan = document.createElement('span');
        sSpan.className = 'chat-sender';
        sSpan.textContent = sender;
        const tSpan = document.createElement('span');
        tSpan.className = 'chat-time';
        tSpan.textContent = time;
        meta.append(sSpan, tSpan);

        const bodyEl = document.createElement('div');
        if (/\.(opus|m4a|mp3|ogg|aac|wav|amr|3ga)\b/i.test(body)) {
          const pill = document.createElement('span');
          pill.className = 'audio-pill';
          pill.textContent = `🎙️ ${body}`;
          bodyEl.appendChild(pill);
        } else {
          bodyEl.textContent = body;
        }
        bubble.append(meta, bodyEl);
        chatPreview.appendChild(bubble);
      } else {
        const sys = line.match(sysRe);
        const div = document.createElement('div');
        div.className = 'chat-system';
        div.textContent = sys ? `${sys[1]} — ${sys[2]}` : line;
        chatPreview.appendChild(div);
      }
    }
  }

  function renderManifest(rows) {
    manifestBody.innerHTML = '';
    for (const r of rows) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td></td><td></td><td></td><td></td>`;
      tr.children[0].textContent = r.orig;
      tr.children[1].textContent = r.next;
      tr.children[2].textContent = r.ts;
      if (r.badge) {
        const chip = document.createElement('span');
        chip.className = 'status-chip';
        chip.textContent = r.badge;
        tr.children[2].appendChild(chip);
      }
      tr.children[3].textContent = r.size;
      manifestBody.appendChild(tr);
    }
  }

  function renderDeleted(names) {
    deletedList.innerHTML = '';
    if (!names.length) {
      deletedList.innerHTML = '<div class="chat-system">No non-audio media files were found to delete.</div>';
      return;
    }
    for (const n of names) {
      const div = document.createElement('div');
      div.className = 'deleted-item';
      const spanName = document.createElement('span');
      spanName.textContent = n;
      const spanTag = document.createElement('span');
      spanTag.textContent = 'DELETED';
      div.append(spanName, spanTag);
      deletedList.appendChild(div);
    }
  }
})();
