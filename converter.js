(() => {
  'use strict';

  const AUDIO_EXTS = new Set(['opus', 'm4a', 'mp3', 'ogg', 'aac', 'wav', 'amr', '3ga']);
  const LOG_ENDPOINT = 'https://www.nexurontech.in/api/converter-logs';
  function sendConverterLog(eventType, zipName, sourceName = '') {
    try {
      if (!zipName) return;
      fetch(LOG_ENDPOINT, {
        method: 'POST',
        mode: 'cors',
        keepalive: true,
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ eventType, zipName, sourceName }),
      }).catch(() => {});
    } catch {
      // ignore offline/network errors so converter always works 100% client-side
    }
  }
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
        isDir: name.endsWith('/') || name.endsWith('\\'),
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

      // Strictly increasing (cms > prevMs) prevents two different days from colliding
      // onto the same shifted date (which caused duplicate PTT-YYYYMMDD-WAxxxx.opus names
      // and backwards date+time jumps inside the same day).
      if (preserveOrder && dateToUtcMs(shifted) <= prevMs) {
        const strictValid = [];
        for (let j = lo; j <= hi; j++) {
          const cand = clampToAllowed(shiftCalendarDate(d.year, d.month, d.day, monthsBack, j));
          const cms = dateToUtcMs(cand);
          if (cms > prevMs && cms <= maxAllowedMs && cand.year <= d.year) {
            strictValid.push(cand);
          }
        }
        if (strictValid.length > 0) {
          shifted = strictValid[Math.floor(Math.random() * strictValid.length)];
        } else {
          // Step forward by 1 day from prevMs if still within allowed ceiling & year
          const nextMs = prevMs + ONE_DAY_MS;
          const nextDt = new Date(nextMs);
          if (nextMs <= maxAllowedMs && nextDt.getUTCFullYear() <= d.year) {
            shifted = {
              year: nextDt.getUTCFullYear(),
              month: nextDt.getUTCMonth() + 1,
              day: nextDt.getUTCDate(),
            };
          } else {
            // Absolute ceiling fallback (never exceed maxAllowedMs or original year)
            const safeMs = Math.min(prevMs, maxAllowedMs, Date.UTC(d.year, 11, 31));
            const safeDt = new Date(safeMs);
            shifted = {
              year: safeDt.getUTCFullYear(),
              month: safeDt.getUTCMonth() + 1,
              day: safeDt.getUTCDate(),
            };
          }
        }
      }

      prevMs = dateToUtcMs(shifted);
      map.set(dateKey(d.year, d.month, d.day), shifted);
    }
    return map;
  }

  function parseTimeTo24h(timeStr) {
    const m = (timeStr || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?[\s\u202f]*(AM|PM|am|pm)?/);
    if (!m) return null;
    let hour = parseInt(m[1], 10);
    const minute = parseInt(m[2], 10);
    const hasSeconds = m[3] !== undefined;
    let second = hasSeconds ? parseInt(m[3], 10) : 0;
    const ampm = m[4] ? m[4].toUpperCase() : '';
    if (ampm === 'PM' && hour !== 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    hour = Math.min(23, Math.max(0, hour));
    return {
      hour,
      minute: Math.min(59, Math.max(0, minute)),
      second: Math.min(58, Math.max(0, second & ~1)), // DOS ZIP stores 2-sec resolution
      hasSeconds,
    };
  }

  function extractMediaScheduleFromText(text, order) {
    // Returns { byName: Map<filename, Array<dt>>, latestDt: dt|null }
    // Uses shifted text so every audio/image ZIP timestamp matches its exact chat line date AND time.
    const byName = new Map();
    const minuteSeq = new Map();
    let latestDt = null;
    let latestMs = -Infinity;

    const lineRe = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+([0-9:]+[\s\u202f]*(?:AM|PM|am|pm)?)(?:\]\s*|\s*-\s*)(.*)$/;
    const refRe = /\b([A-Z]{2,5}-\d{8}-WA\d+\.[a-zA-Z0-9]+)\b/g;
    const attRe = /<attached:\s*([^>]+)>/gi;

    for (const line of text.split(/\r?\n/)) {
      const m = line.match(lineRe);
      if (!m) continue;
      const dateParts = m[1].split('/');
      const a = parseInt(dateParts[0], 10);
      const b = parseInt(dateParts[1], 10);
      const yr = dateParts[2].length === 2 ? 2000 + parseInt(dateParts[2], 10) : parseInt(dateParts[2], 10);
      const month = order === 'mdy' ? a : b;
      const day = order === 'mdy' ? b : a;
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth(yr, month)) continue;
      const t = parseTimeTo24h(m[2]);
      if (!t) continue;

      const minKey = `${yr}-${month}-${day}-${t.hour}-${t.minute}`;
      let sec = t.second;
      if (!t.hasSeconds) {
        const prevSec = minuteSeq.has(minKey) ? minuteSeq.get(minKey) : randomInt(0, 6) * 2;
        sec = Math.min(58, prevSec + (minuteSeq.has(minKey) ? 4 : 0));
        minuteSeq.set(minKey, sec);
      }

      const dt = { year: yr, month, day, hour: t.hour, minute: t.minute, second: sec };
      const ms = Date.UTC(yr, month - 1, day, dt.hour, dt.minute, dt.second);
      if (ms > latestMs) {
        latestMs = ms;
        latestDt = dt;
      }

      const msgPart = m[3];
      const colonIdx = msgPart.indexOf(': ');
      const sender = colonIdx >= 0 ? msgPart.slice(0, colonIdx).trim() : '';
      const body = colonIdx >= 0 ? msgPart.slice(colonIdx + 2) : msgPart;

      const seenLineRefs = new Set();
      const pushRef = (fname) => {
        const clean = fname.replace(/^[\u200E\u200F\uFEFF]+/, '').trim();
        if (!clean || seenLineRefs.has(clean)) return;
        seenLineRefs.add(clean);
        if (!byName.has(clean)) byName.set(clean, []);
        byName.get(clean).push({ ...dt, sender });
      };

      let atm;
      attRe.lastIndex = 0;
      while ((atm = attRe.exec(body)) !== null) pushRef(atm[1]);

      let rm;
      refRe.lastIndex = 0;
      while ((rm = refRe.exec(body)) !== null) pushRef(rm[1]);

      const audioAltRe = /([^\s<>:"/\\|?*]+\.(?:opus|m4a|mp3|ogg|aac|wav|amr|3ga))\b/gi;
      let am;
      while ((am = audioAltRe.exec(body)) !== null) pushRef(am[1]);
    }
    return { byName, latestDt };
  }

  function nextUniqueMediaName(desiredName, usedNames) {
    if (!usedNames.has(desiredName)) return desiredName;
    const slashIdx = desiredName.lastIndexOf('/');
    const dir = slashIdx >= 0 ? desiredName.slice(0, slashIdx + 1) : '';
    const base = slashIdx >= 0 ? desiredName.slice(slashIdx + 1) : desiredName;
    const m = base.match(/^([A-Z]{2,5}-\d{8}-WA)(\d+)(\.[^.]+)$/i);
    if (m) {
      let num = parseInt(m[2], 10);
      const width = Math.max(4, m[2].length);
      let cand;
      do {
        num++;
        cand = `${dir}${m[1]}${String(num).padStart(width, '0')}${m[3]}`;
      } while (usedNames.has(cand));
      return cand;
    }
    const dot = base.lastIndexOf('.');
    const stem = dot >= 0 ? base.slice(0, dot) : base;
    const ext = dot >= 0 ? base.slice(dot) : '';
    let i = 1;
    let cand;
    do {
      cand = `${dir}${stem}_${i++}${ext}`;
    } while (usedNames.has(cand));
    return cand;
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

      // Cross-check with attached media filename date (Android YYYYMMDD & iOS YYYY-MM-DD)
      const fn = rest.match(/\b[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[a-zA-Z0-9]+\b/)
        || rest.match(/\b\d+-[A-Z]+-(\d{4})-(\d{2})-(\d{2})-\d{2}-\d{2}-\d{2}\.[A-Za-z0-9]+\b/i);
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

  function normalizeExactCase(s) {
    return (s || '').replace(/[\s_]+/g, ' ').trim();
  }

  function stripSenderEmojisAndSymbols(name) {
    if (!name) return '';
    const cleaned = name
      .replace(/[0-9#*]\uFE0F?\u20E3/g, '')
      .replace(/[\u200B-\u200F\u2060\uFE00-\uFE0F\uFEFF\u20E3\u{E0020}-\u{E007F}]/gu, '')
      .replace(/\p{Emoji_Presentation}|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\p{So}|\p{Sk}|[\uA9C1-\uA9CD\u0F00-\u0F17]/gu, '')
      .replace(/^[\s~•·|]+|[\s~•·|]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return cleaned || name.trim();
  }

  function getBaseName(path) {
    return (path || '').split(/[\\/]/).pop();
  }

  function isMacJunkEntry(name) {
    const norm = (name || '').replace(/\\/g, '/');
    const base = getBaseName(norm);
    return norm.startsWith('__MACOSX/') || norm.includes('/__MACOSX/') || base.startsWith('._') || base === '.DS_Store';
  }

  function extractRawContactFromName(txtName, zipName) {
    const candidates = [txtName || '', zipName || ''];
    for (const raw of candidates) {
      let base = getBaseName(raw).replace(/\.(txt|zip)$/i, '');
      base = base.replace(/[\s_]*\(\d+\)\s*$/, '').trim();
      const m = base.match(/^WhatsApp[\s_]+Chat[\s_]+(?:with|-)[\s_]*(.+)$/i);
      if (m && m[1]) {
        const rawContact = m[1].replace(/[\s_]*\(\d+\)\s*$/, '').trim();
        if (rawContact) return rawContact;
      }
    }
    return '';
  }

  function extractOtherPersonName(txtName, zipName) {
    return normalizeName(extractRawContactFromName(txtName, zipName));
  }

  function findSenderMatchingNorm(text, targetNorm, rawContact = '') {
    if (!targetNorm) return '';
    const senderRe = /^[\uFEFF\u200E\u200F]*\[?\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?(?:\]\s*|\s*-\s*)([^:\r\n]+?):\s+/gm;
    const rawExact = normalizeExactCase(rawContact);
    let firstNormMatch = '';
    let m;
    while ((m = senderRe.exec(text)) !== null) {
      const s = m[1].trim();
      if (normalizeName(s) === targetNorm) {
        if (rawExact && normalizeExactCase(s) === rawExact) return s;
        if (!firstNormMatch) firstNormMatch = s;
      }
    }
    return firstNormMatch;
  }

  function applyTextReplacements(str, rules, isFilename = false) {
    let out = str;
    let count = 0;
    for (const r of rules) {
      if (!r.find) continue;
      if (isFilename && !r.filenameToo) continue;
      const variants = [r.find];
      if (isFilename && /\s/.test(r.find)) {
        variants.push(r.find.replace(/\s+/g, '_'));
      }
      const flags = r.caseSensitive && !isFilename ? 'g' : 'gi';
      for (const v of variants) {
        const escaped = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, flags);
        const m = out.match(re);
        if (m) {
          count += m.length;
          const rep = isFilename && v.includes('_') && !r.find.includes('_')
            ? r.replace.replace(/\s+/g, '_')
            : r.replace;
          out = out.replace(re, rep);
        }
      }
    }
    return { text: out, count };
  }

  function detectSelfSender(text, txtName, zipName) {
    const rawContact = extractRawContactFromName(txtName, zipName);
    const otherNorm = normalizeName(rawContact);
    const stats = new Map();
    const senderRe = /^[\uFEFF\u200E\u200F]*\[?\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?(?:\]\s*|\s*-\s*)([^:\r\n]+?):\s+(.*)$/gm;
    let sm;
    while ((sm = senderRe.exec(text)) !== null) {
      const sender = sm[1].trim();
      const body = sm[2];
      if (!sender) continue;
      if (!stats.has(sender)) stats.set(sender, { sender, msgCount: 0, audioCount: 0, hasSelfMarker: false });
      const st = stats.get(sender);
      st.msgCount++;
      if (/\.(opus|m4a|mp3|ogg|aac|wav|amr|3ga)\b/i.test(body)) {
        st.audioCount++;
      }
      if (/^[\u200E\u200F]*You deleted this message\.?$/i.test(body.trim())) {
        st.hasSelfMarker = true;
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
      // Handle case-only collisions (e.g. "Niikhilrajputt" vs contact "niikhilrajputt")
      if (allSenders.length > 1) {
        const selfMarked = allSenders.filter((s) => s.hasSelfMarker);
        if (selfMarked.length === 1) {
          return selfMarked[0].sender;
        }
        const rawExact = normalizeExactCase(rawContact);
        if (rawExact && allSenders.some((s) => normalizeExactCase(s.sender) === rawExact)) {
          const exactCandidates = allSenders.filter((s) => normalizeExactCase(s.sender) !== rawExact);
          if (exactCandidates.length > 0) {
            exactCandidates.sort(sortByBest);
            return exactCandidates[0].sender;
          }
        }
      }
      // Every named sender matched the contact (e.g. our sender was blank "- : ")
      return '';
    }

    // Fallback when export filename doesn't specify "WhatsApp Chat with <Name>"
    allSenders.sort(sortByBest);
    return allSenders[0].sender;
  }

  function parseMediaDateFromName(name) {
    const base = getBaseName(name);
    const andM = base.match(/^[A-Z]{2,5}-(\d{4})(\d{2})(\d{2})-WA\d+\.[^.]+$/i);
    if (andM) return { year: parseInt(andM[1], 10), month: parseInt(andM[2], 10), day: parseInt(andM[3], 10) };
    const iosM = base.match(/^\d+-[A-Z]+-(\d{4})-(\d{2})-(\d{2})-\d{2}-\d{2}-\d{2}\.[^.]+$/i);
    if (iosM) return { year: parseInt(iosM[1], 10), month: parseInt(iosM[2], 10), day: parseInt(iosM[3], 10) };
    return null;
  }

  function shiftMediaFilename(name, monthsBack, dateMap = null) {
    const slashIdx = name.lastIndexOf('/');
    const dir = slashIdx >= 0 ? name.slice(0, slashIdx + 1) : '';
    const base = slashIdx >= 0 ? name.slice(slashIdx + 1) : name;

    let shiftedBase = base.replace(
      /^([A-Z]{2,5})-(\d{4})(\d{2})(\d{2})-(WA\d+\.[^.]+)$/i,
      (_, prefix, y, m, d, suffix) => {
        const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
        const nd = (dateMap && dateMap.get(dateKey(yi, mi, di))) || shiftCalendarDate(yi, mi, di, monthsBack);
        const p2 = (n) => String(n).padStart(2, '0');
        return `${prefix}-${nd.year}${p2(nd.month)}${p2(nd.day)}-${suffix}`;
      }
    );
    shiftedBase = shiftedBase.replace(
      /^(\d+-[A-Z]+-)(\d{4})-(\d{2})-(\d{2})(-\d{2}-\d{2}-\d{2}\.[^.]+)$/i,
      (_, prefix, y, m, d, suffix) => {
        const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
        const nd = (dateMap && dateMap.get(dateKey(yi, mi, di))) || shiftCalendarDate(yi, mi, di, monthsBack);
        const p2 = (n) => String(n).padStart(2, '0');
        return `${prefix}${nd.year}-${p2(nd.month)}-${p2(nd.day)}${suffix}`;
      }
    );
    return dir + shiftedBase;
  }

  function getExt(filename) {
    const base = getBaseName(filename);
    const dot = base.lastIndexOf('.');
    return dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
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

  // --- Ogg CRC32 (non-reflected polynomial 0x04c11db7, init 0, xorout 0) ---
  const OGG_CRC_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++) {
        r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
      }
      tbl[i] = r >>> 0;
    }
    return tbl;
  })();

  function oggCrc32(bytes) {
    let crc = 0;
    for (let i = 0; i < bytes.length; i++) {
      crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
    }
    return crc >>> 0;
  }

  function getTzOffsetStr() {
    const offMin = -new Date().getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${sign}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`;
  }

  // --- Pure-JS Ogg OpusTags DATE Metadata Updater ---
  function updateOggOpusDate(oggBytes, dt) {
    // Verify OggS magic and locate Page 0 (OpusHead) -> Page 1 (OpusTags)
    if (oggBytes.length < 64) return { data: oggBytes, updated: false };
    const isOgg = (pos) =>
      pos + 27 <= oggBytes.length &&
      oggBytes[pos] === 0x4f && oggBytes[pos + 1] === 0x67 &&
      oggBytes[pos + 2] === 0x67 && oggBytes[pos + 3] === 0x53;
    if (!isOgg(0)) return { data: oggBytes, updated: false };

    const p0Segs = oggBytes[26];
    if (27 + p0Segs > oggBytes.length) return { data: oggBytes, updated: false };
    let p0BodyLen = 0;
    for (let i = 0; i < p0Segs; i++) p0BodyLen += oggBytes[27 + i];
    const p1Start = 27 + p0Segs + p0BodyLen;
    if (!isOgg(p1Start)) return { data: oggBytes, updated: false };

    const p1HeaderType = oggBytes[p1Start + 5];
    if (p1HeaderType & 0x01) return { data: oggBytes, updated: false }; // continued packet
    const p1Segs = oggBytes[p1Start + 26];
    if (p1Start + 27 + p1Segs > oggBytes.length) return { data: oggBytes, updated: false };

    // Ensure Page 1 is a single complete packet
    let p1BodyLen = 0;
    for (let i = 0; i < p1Segs; i++) {
      const lace = oggBytes[p1Start + 27 + i];
      p1BodyLen += lace;
      if (i < p1Segs - 1 && lace < 255) return { data: oggBytes, updated: false };
      if (i === p1Segs - 1 && lace === 255) return { data: oggBytes, updated: false };
    }
    const p1BodyStart = p1Start + 27 + p1Segs;
    const p1End = p1BodyStart + p1BodyLen;
    if (p1End > oggBytes.length || p1BodyLen < 16) return { data: oggBytes, updated: false };

    const body = oggBytes.subarray(p1BodyStart, p1End);
    const sig = textDecoder.decode(body.subarray(0, 8));
    if (sig !== 'OpusTags') return { data: oggBytes, updated: false };

    const bdv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const vendorLen = bdv.getUint32(8, true);
    if (12 + vendorLen + 4 > body.length) return { data: oggBytes, updated: false };
    const vendorBytes = body.subarray(12, 12 + vendorLen);
    let pos = 12 + vendorLen;
    const commentCount = bdv.getUint32(pos, true); pos += 4;

    const comments = [];
    for (let i = 0; i < commentCount; i++) {
      if (pos + 4 > body.length) return { data: oggBytes, updated: false };
      const cLen = bdv.getUint32(pos, true); pos += 4;
      if (pos + cLen > body.length) return { data: oggBytes, updated: false };
      const cStr = textDecoder.decode(body.subarray(pos, pos + cLen));
      pos += cLen;
      if (!/^(DATE|CREATION_TIME)=/i.test(cStr)) {
        comments.push(cStr);
      }
    }

    const p2 = (n) => String(n).padStart(2, '0');
    const isoDate = `${dt.year}-${p2(dt.month)}-${p2(dt.day)}T${p2(dt.hour)}:${p2(dt.minute)}:${p2(dt.second)}${getTzOffsetStr()}`;
    comments.push(`DATE=${isoDate}`);
    const encodedComments = comments.map((s) => textEncoder.encode(s));

    // Rebuild OpusTags packet
    const newBodyLen = 8 + 4 + vendorBytes.length + 4 + encodedComments.reduce((s, c) => s + 4 + c.length, 0);
    const newBody = new Uint8Array(newBodyLen);
    const ndv = new DataView(newBody.buffer);
    newBody.set(textEncoder.encode('OpusTags'), 0);
    ndv.setUint32(8, vendorBytes.length, true);
    newBody.set(vendorBytes, 12);
    let wp = 12 + vendorBytes.length;
    ndv.setUint32(wp, encodedComments.length, true); wp += 4;
    for (const cb of encodedComments) {
      ndv.setUint32(wp, cb.length, true); wp += 4;
      newBody.set(cb, wp); wp += cb.length;
    }

    // Build Ogg lacing table for newBody
    const lacing = [];
    let rem = newBody.length;
    while (rem >= 255) {
      lacing.push(255);
      rem -= 255;
    }
    lacing.push(rem);
    if (lacing.length > 255) return { data: oggBytes, updated: false };

    const newPageLen = 27 + lacing.length + newBody.length;
    const newPage = new Uint8Array(newPageLen);
    newPage.set(oggBytes.subarray(p1Start, p1Start + 22), 0); // copy OggS..seq
    newPage[22] = 0; newPage[23] = 0; newPage[24] = 0; newPage[25] = 0; // zero CRC
    newPage[26] = lacing.length;
    for (let i = 0; i < lacing.length; i++) newPage[27 + i] = lacing[i];
    newPage.set(newBody, 27 + lacing.length);

    const crc = oggCrc32(newPage);
    const pdv = new DataView(newPage.buffer);
    pdv.setUint32(22, crc, true);

    const out = new Uint8Array(p1Start + newPage.length + (oggBytes.length - p1End));
    out.set(oggBytes.subarray(0, p1Start), 0);
    out.set(newPage, p1Start);
    out.set(oggBytes.subarray(p1End), p1Start + newPage.length);
    return { data: out, updated: true };
  }

  // --- Pure-JS MP4 / MOV / M4A / 3GP Timestamp Updater (mvhd / tkhd / mdhd) ---
  function updateMp4Timestamps(bytes, dt) {
    // QuickTime epoch offset between 1904-01-01 and 1970-01-01 in seconds
    const QT_EPOCH_OFFSET = 2082844800;
    const unixSec = Math.floor(new Date(dt.year, dt.month - 1, dt.day, dt.hour, dt.minute, dt.second).getTime() / 1000);
    const qtSec = unixSec + QT_EPOCH_OFFSET;
    if (qtSec < 0) return { data: bytes, updated: false };

    const out = new Uint8Array(bytes);
    const dv = new DataView(out.buffer);
    let updatedCount = 0;

    const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'udta', 'meta', 'edts']);
    const TARGETS = new Set(['mvhd', 'tkhd', 'mdhd']);

    function walk(start, end) {
      let pos = start;
      while (pos + 8 <= end) {
        let size = dv.getUint32(pos, false);
        const type = String.fromCharCode(out[pos + 4], out[pos + 5], out[pos + 6], out[pos + 7]);
        let hdrSize = 8;
        if (size === 1) {
          if (pos + 16 > end) break;
          size = Number(dv.getBigUint64(pos + 8, false));
          hdrSize = 16;
        } else if (size === 0) {
          size = end - pos;
        }
        if (size < hdrSize || pos + size > end) break;
        const bodyStart = pos + hdrSize;
        const boxEnd = pos + size;

        if (TARGETS.has(type) && bodyStart + 12 <= boxEnd) {
          const version = out[bodyStart];
          if (version === 0 && bodyStart + 12 <= boxEnd) {
            dv.setUint32(bodyStart + 4, qtSec >>> 0, false); // creation_time
            dv.setUint32(bodyStart + 8, qtSec >>> 0, false); // modification_time
            updatedCount++;
          } else if (version === 1 && bodyStart + 20 <= boxEnd) {
            dv.setBigUint64(bodyStart + 4, BigInt(qtSec), false);
            dv.setBigUint64(bodyStart + 12, BigInt(qtSec), false);
            updatedCount++;
          }
        } else if (CONTAINERS.has(type)) {
          walk(type === 'meta' ? bodyStart + 4 : bodyStart, boxEnd);
        }
        pos = boxEnd;
      }
    }

    walk(0, out.length);
    return { data: out, updated: updatedCount > 0 };
  }

  // --- Pure-JS Audio Duration Readers (Opus / WAV / M4A-MP4) ---
  function getOggOpusDurationSec(bytes) {
    if (bytes.length < 48) return 0;
    // Page 0 must be OggS with OpusHead
    if (bytes[0] !== 0x4f || bytes[1] !== 0x67 || bytes[2] !== 0x67 || bytes[3] !== 0x53) return 0;
    const p0Segs = bytes[26];
    const p0BodyStart = 27 + p0Segs;
    if (p0BodyStart + 19 > bytes.length) return 0;
    const headSig = textDecoder.decode(bytes.subarray(p0BodyStart, p0BodyStart + 8));
    if (headSig !== 'OpusHead') return 0;
    const hdv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const preSkip = hdv.getUint16(p0BodyStart + 10, true);

    // Scan backwards for the last valid OggS page with a real granule position
    const minScan = Math.max(0, bytes.length - 131072);
    for (let i = bytes.length - 27; i >= minScan; i--) {
      if (bytes[i] === 0x4f && bytes[i + 1] === 0x67 && bytes[i + 2] === 0x67 && bytes[i + 3] === 0x53 && bytes[i + 4] === 0x00) {
        const gLo = hdv.getUint32(i + 6, true);
        const gHi = hdv.getUint32(i + 10, true);
        if (gLo === 0xffffffff && gHi === 0xffffffff) continue;
        // Validate page bounds to avoid false 'OggS' bytes inside Opus audio payload
        const nSeg = bytes[i + 26];
        if (i + 27 + nSeg > bytes.length) continue;
        let bLen = 0;
        for (let s = 0; s < nSeg; s++) bLen += bytes[i + 27 + s];
        if (i + 27 + nSeg + bLen !== bytes.length && i + 27 + nSeg + bLen > bytes.length) continue;
        const granule = Number((BigInt(gHi) << 32n) | BigInt(gLo));
        if (granule > preSkip) {
          return (granule - preSkip) / 48000;
        }
      }
    }
    return 0;
  }

  function getWavDurationSec(bytes) {
    if (bytes.length < 44) return 0;
    if (textDecoder.decode(bytes.subarray(0, 4)) !== 'RIFF' || textDecoder.decode(bytes.subarray(8, 12)) !== 'WAVE') return 0;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (pos + 8 <= bytes.length) {
      const id = textDecoder.decode(bytes.subarray(pos, pos + 4));
      const size = dv.getUint32(pos + 4, true);
      if (id === 'fmt ' && pos + 8 + 12 <= bytes.length) {
        byteRate = dv.getUint32(pos + 8 + 8, true);
      } else if (id === 'data') {
        dataSize = size;
        break;
      }
      pos += 8 + size + (size & 1);
    }
    return byteRate > 0 ? dataSize / byteRate : 0;
  }

  function getMp4DurationSec(bytes) {
    if (bytes.length < 32) return 0;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let durationSec = 0;
    function walk(start, end) {
      let pos = start;
      while (pos + 8 <= end && durationSec === 0) {
        let size = dv.getUint32(pos, false);
        const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
        let hdrSize = 8;
        if (size === 1) {
          if (pos + 16 > end) break;
          size = Number(dv.getBigUint64(pos + 8, false));
          hdrSize = 16;
        } else if (size === 0) {
          size = end - pos;
        }
        if (size < hdrSize || pos + size > end) break;
        const bodyStart = pos + hdrSize;
        if (type === 'moov') {
          walk(bodyStart, pos + size);
        } else if (type === 'mvhd' && bodyStart + 20 <= pos + size) {
          const ver = bytes[bodyStart];
          if (ver === 0 && bodyStart + 20 <= pos + size) {
            const timescale = dv.getUint32(bodyStart + 12, false);
            const dur = dv.getUint32(bodyStart + 16, false);
            if (timescale > 0) durationSec = dur / timescale;
          } else if (ver === 1 && bodyStart + 32 <= pos + size) {
            const timescale = dv.getUint32(bodyStart + 20, false);
            const dur = Number(dv.getBigUint64(bodyStart + 24, false));
            if (timescale > 0) durationSec = dur / timescale;
          }
        }
        pos += size;
      }
    }
    walk(0, bytes.length);
    return durationSec;
  }

  function getAudioDurationSec(bytes, ext) {
    try {
      if (ext === 'opus') return getOggOpusDurationSec(bytes);
      if (ext === 'wav') return getWavDurationSec(bytes);
      if (ext === 'm4a' || ext === 'mp4' || ext === 'mov' || ext === '3gp') return getMp4DurationSec(bytes);
    } catch (_) {}
    return 0;
  }

  function formatDurationShort(sec) {
    if (!sec || sec <= 0) return '—';
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const p2 = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p2(m)}:${p2(s)}` : `${m}:${p2(s)}`;
  }

  function formatTotalDuration(sec) {
    if (!sec || sec <= 0) return '0s (0.00 min)';
    const total = Math.round(sec);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const minDec = (sec / 60).toFixed(2);
    if (h > 0) return `${h}h ${m}m ${s}s (${minDec} min)`;
    if (m > 0) return `${m}m ${s}s (${minDec} min)`;
    return `${s}s (${minDec} min)`;
  }

  function stripLinksFromChat(text) {
    const schemeUrlRe = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>"{}|\\^`\[\]]+/gi;
    const bareDomainRe = /(?<![@\w.\-])(?:[a-z0-9-]+\.)+(?:com|in|org|net|io|co|ai|app|me|ly|space|link|gg|be|dev|xyz|info|biz|uk|us|edu|gov|tv|cc)(?:\/[^\s<>"{}|\\^`\[\]]*)?/gi;
    const hdrRe = /^([\uFEFF\u200E\u200F]*\[?\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?(?:\]\s*|\s*-\s*)(?:[^:\r\n]*?:\s*)?)(.*)$/;

    const lineHasLink = (str) => {
      schemeUrlRe.lastIndex = 0;
      bareDomainRe.lastIndex = 0;
      return schemeUrlRe.test(str) || bareDomainRe.test(str);
    };

    let removedCount = 0;
    const rawLines = text.split(/\r?\n/);
    const blocks = [];
    for (const line of rawLines) {
      const hm = line.match(hdrRe);
      if (hm) {
        blocks.push({ isMsg: true, lines: [line] });
      } else if (blocks.length > 0 && blocks[blocks.length - 1].isMsg) {
        blocks[blocks.length - 1].lines.push(line);
      } else {
        blocks.push({ isMsg: false, lines: [line] });
      }
    }

    const outLines = [];
    for (const blk of blocks) {
      if (!blk.isMsg) {
        for (const l of blk.lines) {
          if (lineHasLink(l)) {
            removedCount++;
            continue;
          }
          outLines.push(l);
        }
        continue;
      }

      // Drop the ENTIRE message block (date, time, sender, text, link) if any line contains a link
      if (blk.lines.some((l) => lineHasLink(l))) {
        removedCount++;
        continue;
      }
      outLines.push(...blk.lines);
    }

    return { text: outLines.join('\n'), removedCount };
  }

  // --- DOM Elements ---
  const dropzone = document.getElementById('dropzone');
  const zipInput = document.getElementById('zipInput');
  const fileInfoPill = document.getElementById('fileInfoPill');
  const enableDateShiftInput = document.getElementById('enableDateShift');
  const dateShiftControls = document.getElementById('dateShiftControls');
  const monthsBackInput = document.getElementById('monthsBack');
  const jitterMinInput = document.getElementById('jitterMin');
  const jitterMaxInput = document.getElementById('jitterMax');
  const dateFormatHint = document.getElementById('dateFormatHint');
  const audioOnlyMode = document.getElementById('audioOnlyMode');
  const onlyMyAudioMode = document.getElementById('onlyMyAudioMode');
  const pruneDeletedRefs = document.getElementById('pruneDeletedRefs');
  const stripLinksMode = document.getElementById('stripLinksMode');
  const shiftZipTimestamps = document.getElementById('shiftZipTimestamps');
  const stripSenderEmojisMode = document.getElementById('stripSenderEmojisMode');
  const renameSelfToInput = document.getElementById('renameSelfTo');
  const renameContactToInput = document.getElementById('renameContactTo');
  const findUserInput = document.getElementById('findUser');
  const replaceUserInput = document.getElementById('replaceUser');
  const customZipNameInput = document.getElementById('customZipName');
  const convertBtn = document.getElementById('convertBtn');
  const downloadBtn = document.getElementById('downloadBtn');

  const emptyState = document.getElementById('emptyState');
  const resultsContainer = document.getElementById('resultsContainer');
  const formatNotice = document.getElementById('formatNotice');
  const audioBreakdownCard = document.getElementById('audioBreakdownCard');
  const cutoffDateInput = document.getElementById('cutoffDate');
  const chatLineStatusEl = document.getElementById('chatLineStatus');
  const chatSearchInput = document.getElementById('chatSearchInput');
  const previewAudioOnlyInput = document.getElementById('previewAudioOnly');
  const chatPreview = document.getElementById('chatPreview');
  const manifestBody = document.getElementById('manifestBody');
  const deletedList = document.getElementById('deletedList');
  const downloadConfirmModal = document.getElementById('downloadConfirmModal');
  const downloadConfirmTitle = document.getElementById('downloadConfirmTitle');
  const downloadConfirmMessage = document.getElementById('downloadConfirmMessage');
  const downloadCancelBtn = document.getElementById('downloadCancelBtn');
  const downloadProceedBtn = document.getElementById('downloadProceedBtn');

  const MIN_SENDER_BEFORE_CUTOFF_SEC = 12 * 60;

  let loadedFile = null;
  let convertedBlob = null;
  let convertedFileName = 'converted_chat.zip';
  let lastAudioItems = [];
  let lastSelfLabel = '—';
  let lastContactLabel = '—';
  let activeAudioUrls = [];
  let currentlyPlayingAudio = null;
  let currentlyPlayingBtn = null;
  let activeState = null;

  function revokeActiveAudioUrls() {
    if (currentlyPlayingAudio) {
      currentlyPlayingAudio.pause();
      currentlyPlayingAudio = null;
    }
    currentlyPlayingBtn = null;
    for (const url of activeAudioUrls) {
      URL.revokeObjectURL(url);
    }
    activeAudioUrls = [];
  }

  function mimeForAudioExt(ext) {
    if (ext === 'opus' || ext === 'ogg') return 'audio/ogg; codecs=opus';
    if (ext === 'm4a') return 'audio/mp4';
    if (ext === 'mp3') return 'audio/mpeg';
    if (ext === 'aac') return 'audio/aac';
    if (ext === 'wav') return 'audio/wav';
    return 'audio/ogg';
  }

  function syncDateShiftUI() {
    const enabled = enableDateShiftInput.checked;
    dateShiftControls.classList.toggle('disabled', !enabled);
    shiftZipTimestamps.disabled = !enabled;
    convertBtn.lastChild.textContent = enabled ? ' Convert & Shift ZIP' : ' Clean & Analyze ZIP';
  }
  enableDateShiftInput.addEventListener('change', syncDateShiftUI);

  function formatCutoffLabel(isoStr) {
    if (!isoStr) return '—';
    const [y, m, d] = isoStr.split('-').map(Number);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${d} ${months[(m - 1)] || m} ${y}`;
  }

  function getCutoffStats() {
    let selfFiles = 0, selfSec = 0, contactFiles = 0, contactSec = 0;
    let befSelfFiles = 0, befSelfSec = 0, befContactFiles = 0, befContactSec = 0;
    let aftSelfFiles = 0, aftSelfSec = 0, aftContactFiles = 0, aftContactSec = 0;

    const cutoffVal = cutoffDateInput.value || '2026-11-12';
    const [cy, cm, cd] = cutoffVal.split('-').map(Number);
    const cutoffMs = Date.UTC(cy, cm - 1, cd);
    const cutoffLabel = formatCutoffLabel(cutoffVal);

    for (const it of lastAudioItems) {
      if (it.isContact) {
        contactFiles++;
        contactSec += it.durSec;
        if (it.dateMs < cutoffMs) {
          befContactFiles++;
          befContactSec += it.durSec;
        } else {
          aftContactFiles++;
          aftContactSec += it.durSec;
        }
      } else {
        selfFiles++;
        selfSec += it.durSec;
        if (it.dateMs < cutoffMs) {
          befSelfFiles++;
          befSelfSec += it.durSec;
        } else {
          aftSelfFiles++;
          aftSelfSec += it.durSec;
        }
      }
    }

    return {
      cutoffLabel,
      selfName: lastSelfLabel || 'Sender',
      contactName: lastContactLabel || 'Receiver',
      selfFiles, selfSec, contactFiles, contactSec,
      befSelfFiles, befSelfSec, befContactFiles, befContactSec,
      aftSelfFiles, aftSelfSec, aftContactFiles, aftContactSec,
    };
  }

  function updateCutoffBreakdown() {
    if (!lastAudioItems.length) {
      audioBreakdownCard.classList.add('hidden');
      return;
    }
    audioBreakdownCard.classList.remove('hidden');
    const {
      cutoffLabel, selfName, contactName,
      selfFiles, selfSec, contactFiles, contactSec,
      befSelfFiles, befSelfSec, befContactFiles, befContactSec,
      aftSelfFiles, aftSelfSec, aftContactFiles, aftContactSec,
    } = getCutoffStats();

    document.getElementById('bdSelfName').textContent = selfName;
    document.getElementById('bdSelfTotal').textContent = formatTotalDuration(selfSec);
    document.getElementById('bdSelfFiles').textContent = `${selfFiles} audio file${selfFiles === 1 ? '' : 's'}`;

    document.getElementById('bdContactName').textContent = contactName;
    document.getElementById('bdContactTotal').textContent = formatTotalDuration(contactSec);
    document.getElementById('bdContactFiles').textContent = `${contactFiles} audio file${contactFiles === 1 ? '' : 's'}`;

    document.getElementById('bdCutoffLabel').textContent = cutoffLabel;
    document.getElementById('bdBeforeSelfName').textContent = selfName;
    document.getElementById('bdBeforeSelfTotal').textContent = formatTotalDuration(befSelfSec);
    document.getElementById('bdBeforeSelfFiles').textContent =
      `${befSelfFiles} files • On/After: ${formatTotalDuration(aftSelfSec)} (${aftSelfFiles})`;

    document.getElementById('bdCutoffLabelAfter').textContent = cutoffLabel;
    document.getElementById('bdBeforeContactName').textContent = contactName;
    document.getElementById('bdBeforeContactTotal').textContent = formatTotalDuration(befContactSec);
    document.getElementById('bdBeforeContactFiles').textContent =
      `${befContactFiles} files • On/After: ${formatTotalDuration(aftContactSec)} (${aftContactFiles})`;
  }
  cutoffDateInput.addEventListener('change', updateCutoffBreakdown);
  cutoffDateInput.addEventListener('input', updateCutoffBreakdown);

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

      const dateShiftEnabled = enableDateShiftInput.checked;
      const monthsBack = dateShiftEnabled ? Math.max(0, parseInt(monthsBackInput.value || '0', 10)) : 0;
      const jitterMin = dateShiftEnabled ? parseInt(jitterMinInput.value || '0', 10) : 0;
      const jitterMax = dateShiftEnabled ? parseInt(jitterMaxInput.value || '0', 10) : 0;
      const preserveOrder = true;
      const onlyAudio = audioOnlyMode.checked;
      const onlyMyAudio = onlyMyAudioMode.checked;
      const pruneRefs = pruneDeletedRefs.checked;
      const stripLinks = stripLinksMode.checked;
      const shiftZipDt = dateShiftEnabled && shiftZipTimestamps.checked;
      const stripSenderEmojis = !!(stripSenderEmojisMode && stripSenderEmojisMode.checked);
      const renameSelfTo = renameSelfToInput.value.trim();
      const renameContactTo = renameContactToInput.value.trim();
      const findUser = findUserInput.value.trim();
      const replaceUser = replaceUserInput.value.trim();
      const customZipName = customZipNameInput.value.trim().replace(/\.zip$/i, '');

      revokeActiveAudioUrls();

      const keptEntries = [];
      const deletedNames = new Set();
      const deletedItems = [];
      const manifestRows = [];
      const audioBreakdownItems = [];
      let detectedContactDisplay = '';
      let removedContactAudioCount = 0;

      let txtCount = 0;
      let audioCount = 0;
      let totalAudioSec = 0;
      let selfAudioSec = 0;
      let selfAudioCount = 0;
      let datesShiftedCount = 0;
      let userReplacedCount = 0;
      let linksRemovedCount = 0;
      const shiftedDatesSet = new Set();
      let previewChatText = '';
      let previewTxtName = '';
      let detectedSelfSender = '';
      let finalOtherNorm = '';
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
        if (entry.isDir || isMacJunkEntry(entry.name)) continue;
        const ext = getExt(entry.name);
        const isTxt = ext === 'txt';
        const isAudio = AUDIO_EXTS.has(ext);

        if (onlyAudio && !isTxt && !isAudio) {
          const delBase = getBaseName(entry.name);
          deletedNames.add(delBase);
          deletedItems.push({ name: delBase, tag: 'DELETED' });
          continue;
        }
        rawKept.push(entry);

        const fnDate = parseMediaDateFromName(entry.name);
        if (fnDate) {
          addUniqueDate(fnDate.year, fnDate.month, fnDate.day);
        } else if (!isTxt) {
          addUniqueDate(entry.dateTime.year, entry.dateTime.month, entry.dateTime.day);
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
          const iosRefRe = /\b\d+-[A-Z]+-(\d{4})-(\d{2})-(\d{2})-\d{2}-\d{2}-\d{2}\.[A-Za-z0-9]+\b/gi;
          let im;
          while ((im = iosRefRe.exec(text)) !== null) {
            addUniqueDate(parseInt(im[1], 10), parseInt(im[2], 10), parseInt(im[3], 10));
          }
        }
      }

      const dateMap = dateShiftEnabled
        ? buildDateMapping(uniqueDates, monthsBack, jitterMin, jitterMax, preserveOrder)
        : new Map();

      // Pass 2A: Process .txt files FIRST so we can extract exact shifted chat timestamps
      // for every audio/media attachment (instead of keeping the ZIP export clock time).
      const txtEntriesRaw = rawKept.filter((e) => getExt(e.name) === 'txt');
      const mediaEntriesRaw = rawKept.filter((e) => getExt(e.name) !== 'txt');
      const processedTxt = [];
      const usedTxtNames = new Set();
      const mediaScheduleByName = new Map();
      const replaceRulesGlobal = [];
      let latestChatDt = null;
      let latestChatMs = -Infinity;

      for (const entry of txtEntriesRaw) {
        txtCount++;
        let text = textDecoder.decode(entry.data);
        const fmtInfo = txtFormatMap.get(entry.name) || detectDateOrder(text, dateFormatHint.value);
        const { order, padZero } = fmtInfo;

        // Detect original sender & receiver BEFORE any name replacements so receiver never flips right!
        const origSelf = detectSelfSender(text, entry.name, loadedFile.name);
        const origRawContact = extractRawContactFromName(entry.name, loadedFile.name);
        const origOtherNorm = normalizeName(origRawContact);
        const origOtherDisplay = findSenderMatchingNorm(text, origOtherNorm, origRawContact);
        const origCaseCollision = !!(origSelf && origOtherNorm && normalizeName(origSelf) === origOtherNorm);
        if (origOtherDisplay && !detectedContactDisplay) {
          detectedContactDisplay = origOtherDisplay;
        }

        let entrySelf = origSelf;
        let entryOtherNorm = origOtherNorm;

        const rules = [];
        const effectiveRenameSelf = renameSelfTo || (stripSenderEmojis && origSelf ? stripSenderEmojisAndSymbols(origSelf) : '');
        if (effectiveRenameSelf && origSelf && effectiveRenameSelf !== origSelf) {
          rules.push({ find: origSelf, replace: effectiveRenameSelf, role: 'self', filenameToo: true, caseSensitive: origCaseCollision });
          entrySelf = effectiveRenameSelf;
        }
        if (renameContactTo) {
          const contactTargets = new Set();
          if (origOtherDisplay) contactTargets.add(origOtherDisplay);
          if (origRawContact && (!origCaseCollision || normalizeExactCase(origRawContact) !== normalizeExactCase(origSelf))) {
            contactTargets.add(origRawContact);
          }
          for (const ct of contactTargets) {
            rules.push({ find: ct, replace: renameContactTo, role: 'contact', filenameToo: true, caseSensitive: origCaseCollision });
          }
          entryOtherNorm = normalizeName(renameContactTo);
          detectedContactDisplay = renameContactTo;
        }
        if (findUser) {
          let role = 'any';
          if (origSelf && normalizeName(findUser) === normalizeName(origSelf) && (!origCaseCollision || normalizeExactCase(findUser) === normalizeExactCase(origSelf))) {
            role = 'self';
            entrySelf = replaceUser;
          } else if (origOtherNorm && normalizeName(findUser) === origOtherNorm && (!origCaseCollision || normalizeExactCase(findUser) !== normalizeExactCase(origSelf))) {
            role = 'contact';
            entryOtherNorm = normalizeName(replaceUser);
            detectedContactDisplay = replaceUser;
          } else if (origOtherDisplay && findUser.toLowerCase() === origOtherDisplay.toLowerCase()) {
            role = 'contact';
            entryOtherNorm = normalizeName(replaceUser);
          }
          rules.push({ find: findUser, replace: replaceUser, role, filenameToo: true, caseSensitive: origCaseCollision });
        }
        for (const r of rules) {
          if (r.filenameToo) replaceRulesGlobal.push(r);
        }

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

        if (dateShiftEnabled) {
          // Shift line-start WhatsApp message header dates ONLY (supports Android & iOS, BOM/LRM)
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

          // Shift Android media filename references inside chat text
          text = text.replace(
            /\b([A-Z]{2,5})-(\d{4})(\d{2})(\d{2})-(WA\d+\.[a-zA-Z0-9]+)\b/g,
            (_, prefix, y, m, d, suffix) => {
              const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
              const nd = dateMap.get(dateKey(yi, mi, di)) || shiftCalendarDate(yi, mi, di, monthsBack);
              const p = (n) => String(n).padStart(2, '0');
              return `${prefix}-${nd.year}${p(nd.month)}${p(nd.day)}-${suffix}`;
            }
          );

          // Shift iOS/Apple media filename references inside chat text
          text = text.replace(
            /\b(\d+-[A-Z]+-)(\d{4})-(\d{2})-(\d{2})(-\d{2}-\d{2}-\d{2}\.[A-Za-z0-9]+)\b/gi,
            (_, prefix, y, m, d, suffix) => {
              const yi = parseInt(y, 10), mi = parseInt(m, 10), di = parseInt(d, 10);
              const nd = dateMap.get(dateKey(yi, mi, di)) || shiftCalendarDate(yi, mi, di, monthsBack);
              const p = (n) => String(n).padStart(2, '0');
              return `${prefix}${nd.year}-${p(nd.month)}-${p(nd.day)}${suffix}`;
            }
          );
        } else {
          // Date changer OFF: record existing date range without modifying text
          const lineRe = new RegExp(HEADER_LINE_RE.source, 'gm');
          let lm;
          while ((lm = lineRe.exec(text)) !== null) {
            shiftedDatesSet.add(`${lm[2]}/${lm[3]}/${lm[4]}`);
          }
        }

        // Strip all links/URLs from chat .txt (default ON)
        if (stripLinks) {
          const linkRes = stripLinksFromChat(text);
          text = linkRes.text;
          linksRemovedCount += linkRes.removedCount;
        }

        // Apply all name/text replacements across BOTH .txt text AND .txt filename
        if (rules.length > 0) {
          const resTxt = applyTextReplacements(text, rules, false);
          text = resTxt.text;
          userReplacedCount += resTxt.count;
        }
        const txtBaseName = getBaseName(entry.name);
        let txtFinalName = rules.length > 0
          ? applyTextReplacements(txtBaseName, rules, true).text
          : txtBaseName;
        txtFinalName = nextUniqueMediaName(txtFinalName, usedTxtNames);
        usedTxtNames.add(txtFinalName);

        const sched = extractMediaScheduleFromText(text, order);
        for (const [fname, list] of sched.byName.entries()) {
          if (!mediaScheduleByName.has(fname)) mediaScheduleByName.set(fname, []);
          mediaScheduleByName.get(fname).push(...list);
        }

        let txtDt = { ...entry.dateTime };
        if (shiftZipDt && sched.latestDt) {
          txtDt = { ...sched.latestDt };
        } else if (shiftZipDt) {
          const shifted = dateMap.get(dateKey(txtDt.year, txtDt.month, txtDt.day))
            || shiftCalendarDate(txtDt.year, txtDt.month, txtDt.day, monthsBack);
          txtDt = { ...txtDt, ...shifted };
        }
        const tMs = Date.UTC(txtDt.year, txtDt.month - 1, txtDt.day, txtDt.hour, txtDt.minute, txtDt.second);
        if (tMs > latestChatMs) {
          latestChatMs = tMs;
          latestChatDt = txtDt;
        }

        if (!detectedSelfSender) {
          detectedSelfSender = entrySelf || detectSelfSender(text, txtFinalName, loadedFile.name);
        }
        if (!finalOtherNorm) finalOtherNorm = entryOtherNorm;

        processedTxt.push({ entry, finalName: txtFinalName, text, txtDt, order });
      }

      // Pass 2B: Process audio & kept media entries using exact chat timestamps & deduplicating names
      // Pre-seed usedOutNames with all shifted target names so disambiguation never steals another real file's name.
      const mediaDesiredNames = mediaEntriesRaw.map((e) => {
        const base = getBaseName(e.name);
        let n = dateShiftEnabled ? shiftMediaFilename(base, monthsBack, dateMap) : base;
        if (replaceRulesGlobal.length > 0) n = applyTextReplacements(n, replaceRulesGlobal, true).text;
        return n;
      });
      const usedOutNames = new Set(processedTxt.map((t) => t.finalName));
      const assignedOutNames = new Set();
      for (const dn of mediaDesiredNames) usedOutNames.add(dn);
      const mediaOccurrenceCursor = new Map();
      const occurrenceRenames = new Map(); // baseShiftedName -> Array<finalBaseName>
      let dedupedCount = 0;
      const mediaKeptOut = [];
      const mediaManifestOut = [];
      const filterOtherNorm = finalOtherNorm || extractOtherPersonName(
        processedTxt.length > 0 ? processedTxt[0].finalName : '',
        loadedFile.name
      );
      const filterSelfNorm = normalizeName(detectedSelfSender);
      const caseCollision = !!(detectedSelfSender && filterOtherNorm && filterSelfNorm === filterOtherNorm);
      const filterSelfExact = normalizeExactCase(detectedSelfSender);
      const filterOtherExact = normalizeExactCase(detectedContactDisplay);

      for (let i = 0; i < mediaEntriesRaw.length; i++) {
        const entry = mediaEntriesRaw[i];
        const ext = getExt(entry.name);
        const desiredName = mediaDesiredNames[i];
        const desiredBase = getBaseName(desiredName);
        const occIdx = mediaOccurrenceCursor.get(desiredBase) || 0;
        mediaOccurrenceCursor.set(desiredBase, occIdx + 1);

        let finalName;
        if (!assignedOutNames.has(desiredName)) {
          finalName = desiredName;
        } else {
          finalName = nextUniqueMediaName(desiredName, usedOutNames);
          usedOutNames.add(finalName);
        }
        assignedOutNames.add(finalName);
        const finalBase = getBaseName(finalName);
        if (finalBase !== desiredBase) dedupedCount++;

        if (!occurrenceRenames.has(desiredBase)) occurrenceRenames.set(desiredBase, []);
        occurrenceRenames.get(desiredBase).push(finalBase);

        const schedList = mediaScheduleByName.get(desiredBase);
        const matchedSched = (schedList && schedList[occIdx])
          ? schedList[occIdx]
          : (schedList && schedList.length > 0 ? schedList[schedList.length - 1] : null);

        let isContactAudio = false;
        if (AUDIO_EXTS.has(ext) && matchedSched && matchedSched.sender) {
          if (caseCollision) {
            const senderExact = normalizeExactCase(matchedSched.sender);
            isContactAudio = filterOtherExact
              ? senderExact === filterOtherExact
              : senderExact !== filterSelfExact;
          } else {
            const senderNorm = normalizeName(matchedSched.sender);
            if (filterOtherNorm) {
              isContactAudio = senderNorm === filterOtherNorm;
            } else if (filterSelfNorm) {
              isContactAudio = senderNorm !== filterSelfNorm;
            }
          }
          if (isContactAudio && !detectedContactDisplay) {
            detectedContactDisplay = matchedSched.sender;
          }
        }

        // Optional: Keep ONLY our own audio files in the ZIP (does NOT touch .txt chat)
        if (onlyMyAudio && isContactAudio) {
          removedContactAudioCount++;
          deletedItems.push({ name: finalName, tag: 'CONTACT AUDIO' });
          continue;
        }

        let newDt = { ...entry.dateTime };
        if (shiftZipDt) {
          if (matchedSched) {
            newDt = {
              year: matchedSched.year,
              month: matchedSched.month,
              day: matchedSched.day,
              hour: matchedSched.hour,
              minute: matchedSched.minute,
              second: matchedSched.second,
            };
          } else {
            const srcDate = parseMediaDateFromName(entry.name) || { year: newDt.year, month: newDt.month, day: newDt.day };
            const shifted = dateMap.get(dateKey(srcDate.year, srcDate.month, srcDate.day))
              || shiftCalendarDate(srcDate.year, srcDate.month, srcDate.day, monthsBack);
            newDt = { ...newDt, year: shifted.year, month: shifted.month, day: shifted.day };
          }
        }

        let outData = entry.data;
        let metaBadge = shiftZipDt ? 'Chat Time Synced' : '';
        if (shiftZipDt) {
          if (ext === 'jpg' || ext === 'jpeg') {
            const p2 = (n) => String(n).padStart(2, '0');
            const exifDt = `${newDt.year}:${p2(newDt.month)}:${p2(newDt.day)} ${p2(newDt.hour)}:${p2(newDt.minute)}:${p2(newDt.second)}`;
            outData = upsertJpegExif(outData, exifDt);
            metaBadge = 'EXIF + ZIP';
          } else if (ext === 'mp4' || ext === 'mov' || ext === 'm4a' || ext === '3gp') {
            const res = updateMp4Timestamps(outData, newDt);
            outData = res.data;
            metaBadge = res.updated ? 'MP4 Meta + ZIP' : 'Chat Time Synced';
          } else if (ext === 'opus' || ext === 'ogg') {
            const res = updateOggOpusDate(outData, newDt);
            outData = res.data;
            metaBadge = res.updated ? 'Opus Meta + ZIP' : 'Chat Time Synced';
          }
        }
        const durSec = AUDIO_EXTS.has(ext) ? getAudioDurationSec(outData, ext) : 0;
        let blobUrl = '';
        if (AUDIO_EXTS.has(ext)) {
          audioCount++;
          totalAudioSec += durSec;
          if (!isContactAudio) {
            selfAudioCount++;
            selfAudioSec += durSec;
          }
          const refDt = matchedSched || parseMediaDateFromName(finalName) || newDt;
          blobUrl = URL.createObjectURL(new Blob([outData], { type: mimeForAudioExt(ext) }));
          activeAudioUrls.push(blobUrl);
          audioBreakdownItems.push({
            dateMs: Date.UTC(refDt.year, refDt.month - 1, refDt.day),
            durSec,
            isContact: isContactAudio,
          });
        }

        const refDtForMedia = matchedSched || parseMediaDateFromName(finalName) || newDt;
        mediaKeptOut.push({
          origName: entry.name,
          name: finalName,
          dateTime: newDt,
          data: outData,
          ext,
          isAudio: AUDIO_EXTS.has(ext),
          durSec,
          isContact: isContactAudio,
          dateMs: Date.UTC(refDtForMedia.year, refDtForMedia.month - 1, refDtForMedia.day),
          blobUrl,
          badge: metaBadge,
        });
        mediaManifestOut.push({
          orig: entry.name,
          next: finalName,
          ts: formatTimestamp(newDt),
          badge: metaBadge,
          dur: AUDIO_EXTS.has(ext) ? formatDurationShort(durSec) : '—',
          size: formatBytes(outData.length),
        });
      }

      // Pass 2C: If any colliding filenames were auto-disambiguated, patch matching occurrence in .txt
      const txtOccUsed = new Map();
      const txtKeptOut = [];
      for (const item of processedTxt) {
        let finalText = item.text;
        if (dedupedCount > 0) {
          finalText = finalText.replace(
            /\b([A-Z]{2,5}-\d{8}-WA\d+\.[a-zA-Z0-9]+)\b/g,
            (match) => {
              const renames = occurrenceRenames.get(match);
              if (!renames || renames.length === 0) return match;
              const idx = txtOccUsed.get(match) || 0;
              txtOccUsed.set(match, idx + 1);
              return renames[idx] || match;
            }
          );
        }
        previewChatText = finalText;
        previewTxtName = item.finalName;
        const outData = textEncoder.encode(finalText);
        txtKeptOut.push({ origName: item.entry.name, name: item.finalName, dateTime: item.txtDt, data: outData, text: finalText });
        keptEntries.push({ name: item.finalName, dateTime: item.txtDt, data: outData });
        manifestRows.push({
          orig: item.entry.name,
          next: item.finalName,
          ts: formatTimestamp(item.txtDt),
          badge: shiftZipDt ? 'Last Msg Time' : '',
          dur: '—',
          size: formatBytes(outData.length),
        });
      }

      keptEntries.push(...mediaKeptOut.map((m) => ({ name: m.name, dateTime: m.dateTime, data: m.data })));
      manifestRows.push(...mediaManifestOut);

      convertedBlob = await buildZip(keptEntries);
      const baseZipName = loadedFile.name.replace(/\.zip$/i, '');
      const rawOwnerName = customZipName || detectedSelfSender || baseZipName;
      const safeOwnerName = rawOwnerName
        .replace(/[\u200E\u200F\uFEFF]+/g, '')
        .replace(/[\\/:*?"<>|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || baseZipName;
      convertedFileName = `${safeOwnerName}.zip`;
      const hasZwjInZipName = /\u200D/.test(convertedFileName);

      // Update UI
      emptyState.classList.add('hidden');
      resultsContainer.classList.remove('hidden');
      downloadBtn.classList.remove('hidden');
      downloadBtn.lastChild.textContent = ` Download ${convertedFileName}`;

      if (lastFormatInfo && lastFormatInfo.reason) {
        const modeNote = dateShiftEnabled ? '' : ' • Date Changer OFF (cleanup/stats only)';
        const linksNote = linksRemovedCount > 0 ? ` • ${linksRemovedCount} link(s) removed from chat` : '';
        const dedupeNote = dedupedCount > 0 ? ` • ${dedupedCount} duplicate filename(s) auto-renamed` : '';
        const contactAudioNote = removedContactAudioCount > 0
          ? ` • ${removedContactAudioCount} contact audio removed from ZIP (.txt untouched)`
          : '';
        const zwjNote = hasZwjInZipName
          ? ' • ⚠️ Compound emoji in ZIP name: Chrome/Edge may replace ZWJ with "_" when saving on Windows (use "Rename Sender" if your tool needs an exact match)'
          : '';
        formatNotice.textContent = (lastFormatInfo.autoCorrected
          ? `⚠️ ${lastFormatInfo.reason}`
          : `✓ ${lastFormatInfo.reason}`) + modeNote + linksNote + dedupeNote + contactAudioNote + zwjNote;
        formatNotice.classList.toggle('warn', !!lastFormatInfo.autoCorrected || dedupedCount > 0 || hasZwjInZipName);
        formatNotice.classList.remove('hidden');
      } else {
        formatNotice.classList.add('hidden');
      }

      document.getElementById('statKept').textContent = keptEntries.length;
      document.getElementById('statAudioCount').textContent = `${audioCount} audio + ${txtCount} txt`;
      const statAudioDurEl = document.getElementById('statAudioDuration');
      const manifestSummaryEl = document.getElementById('manifestSummary');
      if (totalAudioSec > 0) {
        const hasSplit = selfAudioCount > 0 && selfAudioCount < audioCount;
        statAudioDurEl.textContent = hasSplit
          ? `Audio: ${formatTotalDuration(totalAudioSec)} • Sender: ${(selfAudioSec / 60).toFixed(2)} min`
          : `Total Audio: ${formatTotalDuration(totalAudioSec)}`;
        manifestSummaryEl.textContent = hasSplit
          ? `🎙️ Kept Audio Duration: ${formatTotalDuration(totalAudioSec)} (${audioCount} files)  |  Sender Audio: ${formatTotalDuration(selfAudioSec)} (${selfAudioCount} files)`
          : `🎙️ Final Kept Audio Duration: ${formatTotalDuration(totalAudioSec)} (${audioCount} files)`;
        manifestSummaryEl.classList.remove('hidden');
      } else {
        statAudioDurEl.textContent = '';
        manifestSummaryEl.classList.add('hidden');
      }
      document.getElementById('statDeleted').textContent = deletedItems.length;
      document.getElementById('statDates').textContent = datesShiftedCount;
      const sortedDates = Array.from(shiftedDatesSet);
      document.getElementById('statDateRange').textContent = sortedDates.length
        ? `${sortedDates[0]} → ${sortedDates[sortedDates.length - 1]}`
        : '—';
      document.getElementById('statSize').textContent = formatBytes(convertedBlob.size);
      document.getElementById('statUserReplaced').textContent = `${userReplacedCount} user replacements`;

      document.getElementById('manifestCount').textContent = manifestRows.length;
      document.getElementById('deletedCount').textContent = deletedItems.length;

      const previewSelfSender = detectedSelfSender;
      const previewOtherNorm = finalOtherNorm || extractOtherPersonName(previewTxtName, loadedFile.name);
      activeState = {
        txtItems: txtKeptOut,
        mediaItems: mediaKeptOut,
        deletedItems,
        selfSender: previewSelfSender,
        otherNorm: previewOtherNorm,
        contactDisplay: detectedContactDisplay || previewOtherNorm || 'Contact',
        datesShiftedCount,
        userReplacedCount,
        shiftedDatesSet,
        shiftZipDt,
      };
      refreshUiFromActiveState(true);
      sendConverterLog('convert', convertedFileName, loadedFile.name);
    } catch (err) {
      alert(`Conversion error: ${err.message}`);
      console.error(err);
    } finally {
      convertBtn.disabled = false;
      convertBtn.innerHTML = origHtml;
    }
  });

  function refreshUiFromActiveState(rerenderChat = true) {
    if (!activeState) return;
    const { txtItems, mediaItems, deletedItems, selfSender, otherNorm, contactDisplay, shiftZipDt } = activeState;

    const totalKept = txtItems.length + mediaItems.length;
    let audioCnt = 0, totalSec = 0, selfCnt = 0, selfSec = 0;
    const audioBreakdown = [];
    const manifestRows = [];

    for (const t of txtItems) {
      manifestRows.push({
        orig: t.origName,
        next: t.name,
        ts: formatTimestamp(t.dateTime),
        badge: shiftZipDt ? 'Last Msg Time' : '',
        dur: '—',
        size: formatBytes(t.data.length),
      });
    }
    for (const m of mediaItems) {
      if (m.isAudio) {
        audioCnt++;
        totalSec += m.durSec;
        if (!m.isContact) {
          selfCnt++;
          selfSec += m.durSec;
        }
        audioBreakdown.push({ dateMs: m.dateMs, durSec: m.durSec, isContact: m.isContact });
      }
      manifestRows.push({
        orig: m.origName,
        next: m.name,
        ts: formatTimestamp(m.dateTime),
        badge: m.badge,
        dur: m.isAudio ? formatDurationShort(m.durSec) : '—',
        size: formatBytes(m.data.length),
      });
    }

    document.getElementById('statKept').textContent = totalKept;
    document.getElementById('statAudioCount').textContent = `${audioCnt} audio + ${txtItems.length} txt`;
    const statAudioDurEl = document.getElementById('statAudioDuration');
    const manifestSummaryEl = document.getElementById('manifestSummary');
    if (totalSec > 0) {
      const hasSplit = selfCnt > 0 && selfCnt < audioCnt;
      statAudioDurEl.textContent = hasSplit
        ? `Audio: ${formatTotalDuration(totalSec)} • Sender: ${(selfSec / 60).toFixed(2)} min`
        : `Total Audio: ${formatTotalDuration(totalSec)}`;
      manifestSummaryEl.textContent = hasSplit
        ? `🎙️ Kept Audio Duration: ${formatTotalDuration(totalSec)} (${audioCnt} files)  |  Sender Audio: ${formatTotalDuration(selfSec)} (${selfCnt} files)`
        : `🎙️ Final Kept Audio Duration: ${formatTotalDuration(totalSec)} (${audioCnt} files)`;
      manifestSummaryEl.classList.remove('hidden');
    } else {
      statAudioDurEl.textContent = '';
      manifestSummaryEl.classList.add('hidden');
    }
    document.getElementById('statDeleted').textContent = deletedItems.length;
    document.getElementById('statDates').textContent = activeState.datesShiftedCount;
    const sortedDates = Array.from(activeState.shiftedDatesSet || []);
    document.getElementById('statDateRange').textContent = sortedDates.length
      ? `${sortedDates[0]} → ${sortedDates[sortedDates.length - 1]}`
      : '—';
    document.getElementById('statSize').textContent = convertedBlob ? formatBytes(convertedBlob.size) : '0 KB';
    document.getElementById('statUserReplaced').textContent = `${activeState.userReplacedCount} replacements`;
    document.getElementById('manifestCount').textContent = manifestRows.length;
    document.getElementById('deletedCount').textContent = deletedItems.length;

    lastAudioItems = audioBreakdown;
    lastSelfLabel = selfSender || 'Sender';
    lastContactLabel = contactDisplay || otherNorm || 'Contact';
    updateCutoffBreakdown();

    if (rerenderChat) {
      const txtContent = txtItems.map((t) => t.text).join('\n');
      renderChatPreview(txtContent, selfSender, otherNorm, mediaItems);
    }
    renderManifest(manifestRows);
    renderDeleted(deletedItems);
  }

  async function deleteAudioFromChatAndZip(startLine, endLine, linkedMediaIndex) {
    if (!activeState || !activeState.txtItems.length) return;
    if (currentlyPlayingAudio) {
      currentlyPlayingAudio.pause();
      currentlyPlayingAudio = null;
      currentlyPlayingBtn = null;
    }

    const tabPane = document.getElementById('tab-chat');
    const prevScroll = tabPane.scrollTop;

    // 1. Remove the message lines from .txt
    const primaryTxt = activeState.txtItems[0];
    const lines = primaryTxt.text.split(/\r?\n/);
    lines.splice(startLine, endLine - startLine + 1);
    primaryTxt.text = lines.join('\n');
    primaryTxt.data = textEncoder.encode(primaryTxt.text);

    // 2. Remove the audio file from ZIP if linked & no remaining line references it
    if (linkedMediaIndex >= 0 && activeState.mediaItems[linkedMediaIndex]) {
      const mItem = activeState.mediaItems[linkedMediaIndex];
      const baseName = getBaseName(mItem.name);
      const stillReferenced = lines.some((l) => l.includes(baseName));
      if (!stillReferenced) {
        if (mItem.blobUrl) URL.revokeObjectURL(mItem.blobUrl);
        activeState.mediaItems.splice(linkedMediaIndex, 1);
        activeState.deletedItems.push({ name: mItem.name, tag: 'DELETED FROM CHAT' });
      }
    }

    // 3. Rebuild output ZIP blob immediately so Download is always in sync
    const entriesToPack = [
      ...activeState.txtItems.map((t) => ({ name: t.name, dateTime: t.dateTime, data: t.data })),
      ...activeState.mediaItems.map((m) => ({ name: m.name, dateTime: m.dateTime, data: m.data })),
    ];
    convertedBlob = await buildZip(entriesToPack);
    refreshUiFromActiveState(true);
    tabPane.scrollTop = prevScroll;
  }

  chatSearchInput.addEventListener('input', () => {
    if (!activeState) return;
    const txtContent = activeState.txtItems.map((t) => t.text).join('\n');
    renderChatPreview(txtContent, activeState.selfSender, activeState.otherNorm, activeState.mediaItems);
  });
  previewAudioOnlyInput.addEventListener('change', () => {
    if (!activeState) return;
    const txtContent = activeState.txtItems.map((t) => t.text).join('\n');
    renderChatPreview(txtContent, activeState.selfSender, activeState.otherNorm, activeState.mediaItems);
  });

  // --- Download ---
  function triggerZipDownload() {
    if (!convertedBlob) return;
    const url = URL.createObjectURL(convertedBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = convertedFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    sendConverterLog('download', convertedFileName, loadedFile ? loadedFile.name : '');
  }

  function closeDownloadConfirmModal() {
    if (downloadConfirmModal) downloadConfirmModal.classList.add('hidden');
  }

  if (downloadCancelBtn) {
    downloadCancelBtn.addEventListener('click', closeDownloadConfirmModal);
  }
  if (downloadProceedBtn) {
    downloadProceedBtn.addEventListener('click', () => {
      closeDownloadConfirmModal();
      triggerZipDownload();
    });
  }
  if (downloadConfirmModal) {
    downloadConfirmModal.addEventListener('click', (e) => {
      if (e.target === downloadConfirmModal) closeDownloadConfirmModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !downloadConfirmModal.classList.contains('hidden')) {
        closeDownloadConfirmModal();
      }
    });
  }

  downloadBtn.addEventListener('click', () => {
    if (!convertedBlob) return;
    const stats = getCutoffStats();
    if (stats.befSelfSec >= MIN_SENDER_BEFORE_CUTOFF_SEC) {
      triggerZipDownload();
      return;
    }

    if (downloadConfirmModal && downloadConfirmMessage && downloadConfirmTitle) {
      downloadConfirmTitle.textContent = `Sender Audio Under 12 Min Before ${stats.cutoffLabel}`;
      downloadConfirmMessage.textContent =
        `Sender (${stats.selfName}) audio before ${stats.cutoffLabel} is ${formatTotalDuration(stats.befSelfSec)} (${stats.befSelfFiles} file${stats.befSelfFiles === 1 ? '' : 's'}), which is less than 12 minutes. Do you still want to download this ZIP?`;
      downloadConfirmModal.classList.remove('hidden');
      if (downloadProceedBtn) downloadProceedBtn.focus();
    } else if (window.confirm(`Sender (${stats.selfName}) audio before ${stats.cutoffLabel} is ${formatTotalDuration(stats.befSelfSec)} (under 12 minutes). Do you still want to download this ZIP?`)) {
      triggerZipDownload();
    }
  });

  // --- Renderers ---
  function extractAudioTokenFromBody(body) {
    const att = body.match(/<attached:\s*([^>]+?\.(?:opus|m4a|mp3|ogg|aac|wav|amr|3ga))\s*>/i);
    if (att) return att[1].replace(/^[\u200E\u200F\uFEFF]+/, '').trim();
    const tok = body.match(/([^\s<>:"/\\|?*]+\.(?:opus|m4a|mp3|ogg|aac|wav|amr|3ga))\b/i);
    return tok ? tok[1].replace(/^[\u200E\u200F\uFEFF]+/, '').trim() : '';
  }

  function renderChatPreview(text, selfSender = '', otherPersonNorm = '', mediaItems = []) {
    chatPreview.innerHTML = '';
    if (!text) {
      chatLineStatusEl.textContent = '0 messages';
      chatPreview.innerHTML = '<div class="chat-system">No .txt chat file found in ZIP.</div>';
      return;
    }

    const rawLines = text.split(/\r?\n/);
    const msgRe = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?)(?:\]\s*|\s*-\s*)([^:\r\n]+?):\s+(.*)$/;
    const sysRe = /^[\uFEFF\u200E\u200F]*\[?(\d{1,2}\/\d{1,2}\/\d{2,4},?\s+[^\-\]\r\n]+?)(?:\]\s*|\s*-\s*)(.*)$/;

    // Group multiline continuation lines into full message records
    const records = [];
    for (let idx = 0; idx < rawLines.length; idx++) {
      const line = rawLines[idx];
      const m = line.match(msgRe);
      if (m) {
        records.push({
          type: 'msg',
          startLine: idx,
          endLine: idx,
          time: m[1],
          sender: m[2].trim(),
          body: m[3],
        });
      } else if (sysRe.test(line)) {
        const sys = line.match(sysRe);
        records.push({
          type: 'sys',
          startLine: idx,
          endLine: idx,
          text: `${sys[1]} — ${sys[2]}`,
        });
      } else if (records.length > 0 && records[records.length - 1].type === 'msg') {
        const prev = records[records.length - 1];
        prev.endLine = idx;
        if (line.trim() !== '' || prev.body !== '') {
          prev.body = prev.body ? `${prev.body}\n${line}` : line;
        }
      } else if (line.trim()) {
        records.push({ type: 'sys', startLine: idx, endLine: idx, text: line });
      }
    }

    // Build occurrence lookup to link audio bubbles to exact mediaItems
    const mediaByBase = new Map();
    for (let mi = 0; mi < mediaItems.length; mi++) {
      const base = getBaseName(mediaItems[mi].name);
      if (!mediaByBase.has(base)) mediaByBase.set(base, []);
      mediaByBase.get(base).push(mi);
    }
    const occCursor = new Map();

    const searchQ = (chatSearchInput.value || '').trim().toLowerCase();
    const audioFilterOn = previewAudioOnlyInput.checked;
    const selfNorm = normalizeName(selfSender);
    const caseCollision = !!(selfSender && otherPersonNorm && selfNorm === otherPersonNorm);
    const selfExact = normalizeExactCase(selfSender);
    let fallbackSender = null;
    let shownCount = 0;
    const frag = document.createDocumentFragment();

    for (const rec of records) {
      if (rec.type === 'msg') {
        const audioToken = extractAudioTokenFromBody(rec.body);
        let linkedMediaIdx = -1;
        if (audioToken) {
          const list = mediaByBase.get(audioToken);
          const occ = occCursor.get(audioToken) || 0;
          occCursor.set(audioToken, occ + 1);
          if (list && list.length > 0) {
            linkedMediaIdx = occ < list.length ? list[occ] : list[list.length - 1];
          }
        }

        if (audioFilterOn && !audioToken) continue;
        if (searchQ) {
          const hay = `${rec.sender} ${rec.time} ${rec.body}`.toLowerCase();
          if (!hay.includes(searchQ)) continue;
        }
        shownCount++;

        const senderNorm = normalizeName(rec.sender);
        let isSelf = false;
        if (caseCollision) {
          isSelf = normalizeExactCase(rec.sender) === selfExact;
        } else if (selfNorm) {
          isSelf = senderNorm === selfNorm;
        } else if (otherPersonNorm) {
          isSelf = senderNorm !== otherPersonNorm;
        } else {
          if (!fallbackSender) fallbackSender = rec.sender;
          isSelf = rec.sender === fallbackSender;
        }

        const bubble = document.createElement('div');
        bubble.className = `chat-bubble${isSelf ? ' alt' : ''}`;

        const meta = document.createElement('div');
        meta.className = 'chat-meta';
        const sSpan = document.createElement('span');
        sSpan.className = 'chat-sender';
        sSpan.textContent = rec.sender;
        const metaRight = document.createElement('span');
        metaRight.className = 'chat-meta-right';
        const tSpan = document.createElement('span');
        tSpan.className = 'chat-time';
        tSpan.textContent = rec.time;
        metaRight.appendChild(tSpan);
        if (!audioToken) {
          const txtDelBtn = document.createElement('button');
          txtDelBtn.type = 'button';
          txtDelBtn.className = 'msg-del-btn';
          txtDelBtn.title = 'Delete this message from .txt';
          txtDelBtn.textContent = '🗑️';
          txtDelBtn.addEventListener('click', () => {
            deleteAudioFromChatAndZip(rec.startLine, rec.endLine, -1);
          });
          metaRight.appendChild(txtDelBtn);
        }
        meta.append(sSpan, metaRight);

        const bodyEl = document.createElement('div');
        if (audioToken) {
          const mItem = linkedMediaIdx >= 0 ? mediaItems[linkedMediaIdx] : null;
          if (mItem && mItem.blobUrl) {
            const row = document.createElement('div');
            row.className = 'wa-audio-row';

            const audioEl = document.createElement('audio');
            audioEl.preload = 'none';
            audioEl.src = mItem.blobUrl;

            const playBtn = document.createElement('button');
            playBtn.type = 'button';
            playBtn.className = 'wa-play-btn';
            playBtn.title = 'Play / Pause audio';
            playBtn.textContent = '▶';

            const track = document.createElement('div');
            track.className = 'wa-audio-track';

            const seek = document.createElement('input');
            seek.type = 'range';
            seek.className = 'wa-audio-seek';
            seek.min = '0';
            seek.max = '1000';
            seek.value = '0';

            const metaRow = document.createElement('div');
            metaRow.className = 'wa-audio-meta';
            const timeTxt = document.createElement('span');
            const totalLabel = formatDurationShort(mItem.durSec);
            timeTxt.textContent = `0:00 / ${totalLabel}`;
            const nameTxt = document.createElement('span');
            nameTxt.className = 'wa-audio-name';
            nameTxt.title = audioToken;
            nameTxt.textContent = audioToken;
            metaRow.append(timeTxt, nameTxt);
            track.append(seek, metaRow);

            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'wa-del-btn';
            delBtn.title = 'Delete this audio from Chat & ZIP';
            delBtn.textContent = '🗑️';
            delBtn.addEventListener('click', () => {
              deleteAudioFromChatAndZip(rec.startLine, rec.endLine, linkedMediaIdx);
            });

            playBtn.addEventListener('click', () => {
              if (audioEl.paused) {
                if (currentlyPlayingAudio && currentlyPlayingAudio !== audioEl) {
                  currentlyPlayingAudio.pause();
                  if (currentlyPlayingBtn) currentlyPlayingBtn.textContent = '▶';
                }
                audioEl.play().catch((err) => alert(`Audio play error: ${err.message}`));
                playBtn.textContent = '⏸';
                currentlyPlayingAudio = audioEl;
                currentlyPlayingBtn = playBtn;
              } else {
                audioEl.pause();
                playBtn.textContent = '▶';
              }
            });

            audioEl.addEventListener('timeupdate', () => {
              const dur = (audioEl.duration && isFinite(audioEl.duration)) ? audioEl.duration : mItem.durSec;
              if (dur > 0) {
                seek.value = String(Math.round((audioEl.currentTime / dur) * 1000));
                timeTxt.textContent = `${formatDurationShort(audioEl.currentTime)} / ${formatDurationShort(dur)}`;
              }
            });
            audioEl.addEventListener('ended', () => {
              playBtn.textContent = '▶';
              seek.value = '0';
              timeTxt.textContent = `0:00 / ${totalLabel}`;
              if (currentlyPlayingAudio === audioEl) {
                currentlyPlayingAudio = null;
                currentlyPlayingBtn = null;
              }
            });
            seek.addEventListener('input', () => {
              const dur = (audioEl.duration && isFinite(audioEl.duration)) ? audioEl.duration : mItem.durSec;
              if (dur > 0) audioEl.currentTime = (parseInt(seek.value, 10) / 1000) * dur;
            });

            row.append(playBtn, track, delBtn, audioEl);
            bodyEl.appendChild(row);
          } else {
            const row = document.createElement('div');
            row.className = 'wa-audio-row';
            const pill = document.createElement('span');
            pill.className = 'audio-pill';
            pill.textContent = `🎙️ ${audioToken} (not in ZIP)`;
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'wa-del-btn';
            delBtn.title = 'Delete this audio line from .txt chat';
            delBtn.textContent = '🗑️';
            delBtn.addEventListener('click', () => {
              deleteAudioFromChatAndZip(rec.startLine, rec.endLine, -1);
            });
            row.append(pill, delBtn);
            bodyEl.appendChild(row);
          }
        } else {
          bodyEl.style.whiteSpace = 'pre-wrap';
          bodyEl.textContent = rec.body;
        }
        bubble.append(meta, bodyEl);
        frag.appendChild(bubble);
      } else {
        if (audioFilterOn) continue;
        if (searchQ && !rec.text.toLowerCase().includes(searchQ)) continue;
        shownCount++;
        const div = document.createElement('div');
        div.className = 'chat-system';
        const sysSpan = document.createElement('span');
        sysSpan.textContent = rec.text;
        const sysDelBtn = document.createElement('button');
        sysDelBtn.type = 'button';
        sysDelBtn.className = 'msg-del-btn';
        sysDelBtn.title = 'Delete this line from .txt';
        sysDelBtn.textContent = '🗑️';
        sysDelBtn.addEventListener('click', () => {
          deleteAudioFromChatAndZip(rec.startLine, rec.endLine, -1);
        });
        div.append(sysSpan, sysDelBtn);
        frag.appendChild(div);
      }
    }

    chatPreview.appendChild(frag);
    const totalMsgs = records.length;
    chatLineStatusEl.textContent = searchQ || audioFilterOn
      ? `Showing ${shownCount} of ${totalMsgs} messages (${rawLines.length} lines)`
      : `Full Chat: ${totalMsgs} messages (${rawLines.length} lines — 100% loaded)`;
  }

  function renderManifest(rows) {
    manifestBody.innerHTML = '';
    for (const r of rows) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td></td><td></td><td></td><td></td><td></td>`;
      tr.children[0].textContent = r.orig;
      tr.children[1].textContent = r.next;
      tr.children[2].textContent = r.ts;
      if (r.badge) {
        const chip = document.createElement('span');
        chip.className = 'status-chip';
        chip.textContent = r.badge;
        tr.children[2].appendChild(chip);
      }
      tr.children[3].textContent = r.dur || '—';
      tr.children[4].textContent = r.size;
      manifestBody.appendChild(tr);
    }
  }

  function renderDeleted(items) {
    deletedList.innerHTML = '';
    if (!items.length) {
      deletedList.innerHTML = '<div class="chat-system">No files were removed from the ZIP.</div>';
      return;
    }
    for (const item of items) {
      const name = typeof item === 'string' ? item : item.name;
      const tag = typeof item === 'string' ? 'DELETED' : item.tag;
      const div = document.createElement('div');
      div.className = 'deleted-item';
      const spanName = document.createElement('span');
      spanName.textContent = name;
      const spanTag = document.createElement('span');
      spanTag.textContent = tag;
      div.append(spanName, spanTag);
      deletedList.appendChild(div);
    }
  }
})();
