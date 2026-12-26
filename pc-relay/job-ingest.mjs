// Job-board upload ingest (Operator 2026-12-25 01:11): PDF/MD/TXT ->
// job postings. Pure extraction/triage; relay owns storage + board.
import zlib from 'node:zlib';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const fp = s => String(s || '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();

export function sniffUpload(filename, buf) {
  const ext = String(filename || '').toLowerCase().split('.').pop();
  if (!['pdf', 'md', 'markdown', 'txt'].includes(ext))
    return { ok: false, error: 'only PDF, MD or TXT files' };
  if (!buf?.length) return { ok: false, error: 'empty file' };
  if (buf.length > MAX_UPLOAD_BYTES)
    return { ok: false, error: 'file over 10MiB cap' };
  const isPdf = buf.subarray(0, 5).toString('latin1') === '%PDF-';
  if (ext === 'pdf' && !isPdf)
    return { ok: false, error: 'not a PDF (bad magic)' };
  if (ext !== 'pdf' && isPdf)
    return { ok: false, error: 'PDF content with non-PDF name' };
  if (ext !== 'pdf' && buf.includes(0))
    return { ok: false, error: 'binary content in text file' };
  return { ok: true, kind: ext === 'pdf' ? 'pdf' : 'text' };
}

// PDF text-layer extraction. Two encoding classes in the wild:
// (a) literal (...) Tj/TJ strings (LaTeX, simple generators);
// (b) CID/Type0 fonts with hex <XXXX> Tj strings whose codes only
// mean anything through the font's /ToUnicode CMap (Chromium/Skia
// print-to-PDF, most office suites). Class (b) yielded 4 chars for
// Operator's Roost-second-pass PDF 2026-12-25 23:46 PST and the upload
// silently created 0 jobs, so pdfText now parses indirect objects,
// per-page font resources and ToUnicode bfchar/bfrange maps, and
// decodes hex/literal strings through the active font. Scanned/
// image PDFs still yield little text, reported honestly via chars.
export const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_INFLATED_BYTES = 32 * 1024 * 1024;
export const MAX_PDF_STREAMS = 2000;
export const MAX_PDF_TEXT_CHARS = 2 * 1024 * 1024;

function inflateCapped(data) {
  // Bounded inflate: a 51KB PDF inflating to 52MB must refuse
  // cleanly, never balloon relay memory (upload-verify
  // 2026-12-25; Ten pdf-caps packet). maxOutputLength makes
  // zlib throw past the cap instead of allocating it all.
  try {
    return zlib.inflateSync(data,
      { maxOutputLength: MAX_PDF_STREAM_BYTES });
  } catch (e) {
    if (e?.code === 'ERR_BUFFER_TOO_LARGE'
        || /too large|maxOutputLength/i.test(String(e?.message)))
      throw new Error('PDF stream over decompression cap '
        + '(8MiB per stream)');
    /* uncompressed stream: fall through with raw bytes */
    if (data.length > MAX_PDF_STREAM_BYTES)
      throw new Error('PDF stream over decompression cap '
        + '(8MiB per stream)');
    return data;
  }
}

// Indirect objects: id -> {dict, stream(latin1 string|null)}.
// Stream bytes are located by /Length when present (binary data
// can contain the bytes "endstream"), else by endstream search.
function pdfObjects(buf) {
  const raw = buf.toString('latin1');
  const objs = new Map();
  let streams = 0, inflated = 0;
  for (const m of raw.matchAll(/(\d+)\s+\d+\s+obj\b/g)) {
    const id = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endObj = raw.indexOf('endobj', bodyStart);
    if (endObj < 0) continue;
    let body = raw.slice(bodyStart, endObj);
    let stream = null;
    const si = body.search(/\bstream\r?\n/);
    if (si >= 0) {
      if (++streams > MAX_PDF_STREAMS)
        throw new Error('PDF has too many streams (decompression cap)');
      const dataStart = si + body.slice(si).match(/\bstream\r?\n/)[0].length;
      const lenM = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(body.slice(0, si));
      let data;
      if (lenM && dataStart + Number(lenM[1]) <= body.length)
        data = Buffer.from(
          body.slice(dataStart, dataStart + Number(lenM[1])), 'latin1');
      else {
        const ei = body.lastIndexOf('endstream');
        data = Buffer.from(body.slice(dataStart,
          ei > dataStart ? ei : body.length).replace(/\r?\n$/, ''),
          'latin1');
      }
      const out = inflateCapped(data);
      inflated += out.length;
      if (inflated > MAX_PDF_INFLATED_BYTES)
        throw new Error('PDF over total decompression cap (32MiB)');
      stream = out.toString('latin1');
      body = body.slice(0, si);
    }
    objs.set(id, { dict: body, stream });
  }
  return objs;
}

const utf16be = hex => {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4)
    out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
};
// /ToUnicode CMap -> {width (bytes per code), map code->string}.
// bfchar pairs, bfrange ranges and bfrange array form.
function parseToUnicode(cmap) {
  const map = new Map();
  let width = 2;
  const cs = /begincodespacerange([\s\S]*?)endcodespacerange/
    .exec(cmap);
  const first = cs && /<([0-9A-Fa-f]+)>/.exec(cs[1]);
  if (first) width = Math.max(1, first[1].length / 2);
  for (const sec of cmap.matchAll(
      /beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of sec[1].matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g))
      map.set(parseInt(m[1], 16), utf16be(m[2]));
  for (const sec of cmap.matchAll(
      /beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of sec[1].matchAll(
        /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const lo = parseInt(m[1], 16), hi = parseInt(m[2], 16);
      if (hi - lo > 65536) continue;
      if (m[3] != null) {
        // Range target increments its last UTF-16 code unit.
        const base = m[3];
        for (let c = lo; c <= hi; c++) {
          const v = (parseInt(base.slice(-4), 16) + (c - lo))
            .toString(16).padStart(4, '0');
          map.set(c, utf16be(base.slice(0, -4) + v));
        }
      } else {
        const vals = [...m[4].matchAll(/<([0-9A-Fa-f]+)>/g)]
          .map(x => x[1]);
        vals.forEach((v, i) => map.set(lo + i, utf16be(v)));
      }
    }
  }
  return { width, map };
}

function decodeCodes(bytes, font) {
  // bytes: latin1 string of raw code bytes.
  let out = '';
  for (let i = 0; i + font.width <= bytes.length; i += font.width) {
    let code = 0;
    for (let k = 0; k < font.width; k++)
      code = code * 256 + bytes.charCodeAt(i + k);
    out += font.map.get(code) ?? '';
  }
  return out;
}
const hexBytes = hex => {
  const h = hex.length % 2 ? hex + '0' : hex;
  let out = '';
  for (let i = 0; i < h.length; i += 2)
    out += String.fromCharCode(parseInt(h.slice(i, i + 2), 16));
  return out;
};

// One content stream -> text lines. Tracks the active font (Tf),
// line position (Tm/Td/TD/T*) so Chromium's per-fragment Tj runs
// rejoin into lines: same-y fragments join with a space when
// neither side carries one, y moves break the line.
function contentText(s, fonts) {
  const parts = [];
  let font = null, fontSize = 10;
  let lineX = 0, lineY = null, curX = 0, curY = null;
  let lastY = null, lastEndX = null, lineStart = true;
  const show = str => {
    if (!str) return;
    if (!lineStart && curY != null && lastY != null
        && Math.abs(curY - lastY) > 1) parts.push('\n');
    else if (!lineStart && parts.length
        && !/\s$/.test(parts[parts.length - 1])
        && !/^\s/.test(str)) {
      // Same line: a space only for a real gap. Letter-spaced
      // table text arrives as one Tj per character a glyph-width
      // apart (no space); a jump to a new cell/column or a wide
      // gap is a word break. Unknown geometry defaults to space.
      const gap = lastEndX == null ? null : curX - lastEndX;
      if (gap == null || gap > fontSize * 0.35
          || gap < -fontSize) parts.push(' ');
    }
    parts.push(str);
    lineStart = false;
    if (curY != null) lastY = curY;
    lastEndX = curX + str.length * fontSize * 0.5;
    curX = lastEndX;
  };
  const decodeStr = raw => font
    ? decodeCodes(raw, font) : unescapePdf(raw);
  const token = /\/(\w+)\s+([\d.]+)\s+Tf|(-?[\d.]+)\s+(-?[\d.]+)\s+(Td|TD)\b|(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+Tm\b|\bT\*|<([0-9A-Fa-f\s]+)>\s*Tj|\(((?:\\.|[^()\\])*)\)\s*(?:Tj|'|")|\[((?:\\.|[^\]])*)\]\s*TJ|\bET\b/g;
  for (const m of s.matchAll(token)) {
    if (m[1]) {
      font = fonts.get(m[1]) || null;
      fontSize = Number(m[2]) || fontSize;
      continue;
    }
    if (m[5]) { // Td/TD: offset from the line origin (Tm)
      curX = lineX + Number(m[3]);
      curY = (lineY ?? 0) + Number(m[4]);
      continue;
    }
    if (m[11] != null) { // Tm: e/f are the line origin
      lineX = curX = Number(m[10]);
      lineY = curY = Number(m[11]);
      continue;
    }
    if (m[0] === 'T*') {
      parts.push('\n'); lineStart = true; lastEndX = null;
      continue;
    }
    if (m[0] === 'ET') continue;
    if (m[12] != null) { // <hex> Tj
      const bytes = hexBytes(m[12].replace(/\s+/g, ''));
      show(font ? decodeCodes(bytes, font)
        : bytes.replace(/[^\x20-\x7e]/g, ''));
      continue;
    }
    if (m[13] != null) { // (literal) Tj/'/"
      show(font ? decodeCodes(unescapePdfBytes(m[13]), font)
        : unescapePdf(m[13]));
      continue;
    }
    if (m[14] != null) { // [ ... ] TJ, kerning numbers = gaps
      let seg = '';
      for (const t of m[14].matchAll(
          /<([0-9A-Fa-f\s]+)>|\(((?:\\.|[^()\\])*)\)|-?\d+(?:\.\d+)?/g)) {
        if (t[1] != null) {
          const bytes = hexBytes(t[1].replace(/\s+/g, ''));
          seg += font ? decodeCodes(bytes, font)
            : bytes.replace(/[^\x20-\x7e]/g, '');
        } else if (t[2] != null) seg += decodeStr(
          font ? unescapePdfBytes(t[2]) : t[2]);
        else if (Number(t[0]) <= -180 && seg && !seg.endsWith(' '))
          seg += ' ';
      }
      show(seg);
    }
  }
  return parts.join('');
}
// Literal-string escapes -> raw bytes (before CID decoding).
const unescapePdfBytes = s => s
  .replace(/\\([nrtbf()\\])/g,
    (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c))
  .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

export function pdfText(buf) {
  const objs = pdfObjects(buf);
  // Font object id -> ToUnicode decoder.
  const fontByObj = new Map();
  for (const [id, o] of objs) {
    const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(o.dict);
    const cmap = tu && objs.get(Number(tu[1]))?.stream;
    if (cmap) fontByObj.set(id, parseToUnicode(cmap));
  }
  // Pages in /Kids order when a Pages node names them.
  const pageIds = [];
  for (const [, o] of objs) {
    if (!/\/Type\s*\/Pages\b/.test(o.dict)) continue;
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(o.dict);
    if (kids) for (const k of kids[1].matchAll(/(\d+)\s+\d+\s+R/g))
      if (/\/Type\s*\/Page\b/.test(objs.get(Number(k[1]))?.dict || ''))
        pageIds.push(Number(k[1]));
  }
  if (!pageIds.length)
    for (const [id, o] of objs)
      if (/\/Type\s*\/Page\b/.test(o.dict)) pageIds.push(id);
  const pageFonts = id => {
    // /Resources /Font << /F4 4 0 R ... >>, inherited via /Parent.
    for (let cur = id, depth = 0; cur != null && depth < 8; depth++) {
      const dict = objs.get(cur)?.dict || '';
      const fm = /\/Font\s*<<([\s\S]*?)>>/.exec(dict);
      if (fm) {
        const fonts = new Map();
        for (const f of fm[1].matchAll(/\/(\w+)\s+(\d+)\s+\d+\s+R/g))
          if (fontByObj.has(Number(f[2])))
            fonts.set(f[1], fontByObj.get(Number(f[2])));
        if (fonts.size) return fonts;
      }
      const parent = /\/Parent\s+(\d+)\s+\d+\s+R/.exec(dict);
      cur = parent ? Number(parent[1]) : null;
    }
    return new Map();
  };
  let text = '', pages = 0;
  if (pageIds.length) {
    for (const id of pageIds) {
      const dict = objs.get(id).dict;
      const contents = [];
      const single = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(dict);
      const array = /\/Contents\s*\[([^\]]*)\]/.exec(dict);
      if (single) contents.push(Number(single[1]));
      else if (array)
        for (const c of array[1].matchAll(/(\d+)\s+\d+\s+R/g))
          contents.push(Number(c[1]));
      const fonts = pageFonts(id);
      let pageText = '';
      for (const cid of contents) {
        const stream = objs.get(cid)?.stream;
        if (stream) pageText += contentText(stream, fonts) + '\n';
      }
      if (pageText.trim()) pages++;
      text += pageText + '\n';
    }
  } else {
    // No page tree (minimal/hand-built PDFs): scan every stream
    // with no font map; literal strings still decode.
    for (const [, o] of objs) {
      if (!o.stream || !/(Tj|TJ|BT)/.test(o.stream)) continue;
      const t = contentText(o.stream, new Map());
      if (t.trim()) pages++;
      text += t + '\n';
    }
  }
  text = text.split('\n')
    .map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n');
  if (text.length > MAX_PDF_TEXT_CHARS)
    throw new Error('PDF extracted text over cap (2M chars)');
  return { text, pages };
}
// LaTeX ligature/quote glyphs arrive as octal escapes landing on
// control chars (\034 fi, \035 fl, \025 en-dash, \020/\021 quotes).
const LIGATURES = { '\x1c': 'fi', '\x1d': 'fl', '\x1e': 'ffi',
  '\x1f': 'ffl', '\x15': '–', '\x10': '“', '\x11': '”',
  '\x13': '‘', '\x14': '’' };
const unescapePdf = s => s.replace(/\\([nrtbf()\\])/g,
  (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c))
  .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))
  .replace(/[\x10-\x1f]/g, c => LIGATURES[c] ?? ' ');

const P5 = /\b(critical|urgent|blocker|security|data loss|crash|broken|must fix|p5|highest priority)\b/i;
const P4 = /\b(important|bug|fail|error|missing|needs?|should|fix)\b/i;
const SKIP = /^(table of contents|contents|references|appendix|page \d+|https?:\/\/\S+)$/i;
const DOTTED_LEADER = /(\.\s*){4,}/; // PDF table-of-contents lines

// Project auto-classification for uploads (Operator 10:22: no required
// picker, optional override only). Explicit project wins for every
// candidate; otherwise infer per candidate from filename/title/
// detail keywords, ambiguous -> Roost (current focus). Relay
// jobs-api re-validates/infers on create as the backstop.
const normProject = v => { const slug = String(v ?? '').trim().toLowerCase()
  .replace(/^#/, '').replace(/[\s_]+/g, '-').replace(/-dev$/, '');
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug) ? slug : null; };
export function inferUploadProject(filename, title = '', detail = '') {
  const text = `${filename} ${title} ${detail}`.toLowerCase();
  if (/\bosdf\b|dwarf fortress|dfhack/.test(text)) return 'osdf';
  if (/\bbusker\b/.test(text)) return 'busker';
  return 'roost';
}
export function extractJobs(text, filename, opts = {}) {
  const override = opts.project != null && String(opts.project).trim()
    ? normProject(opts.project) : null;
  if (opts.project != null && String(opts.project).trim() && !override)
    throw new Error('project must be a slug (a-z, 0-9, -, max 40 chars)');
  const jobs = [], seen = new Set();
  let section = '';
  const push = (title, detail = '') => {
    title = title.replace(/\s+/g, ' ').trim()
      .replace(/^[-*#\d.)\s]+/, '').slice(0, 140);
    if (title.length < 12 || title.length > 140) return;
    if (SKIP.test(title) || DOTTED_LEADER.test(title)) return;
    // Prose-PDF quality gate: headings/TOC fragments ("Warm
    // worker route", "Fix first (...) 2") are not jobs. Short
    // candidates need an action verb; HAL review still decides.
    if (/\s\d{1,3}$/.test(title) && title.length < 45) return;
    if (title.length < 40 && !/\b(fix|add|remove|replace|implement|build|create|ensure|reject|validate|refuse|wire|land|prove)\b/i.test(title)) return;
    const key = fp(title);
    if (!key || seen.has(key)) return;
    seen.add(key);
    jobs.push({ title,
      detail: (detail || title).slice(0, 500),
      priority: P5.test(title + detail) ? 5
        : P4.test(title + detail) ? 4 : 3,
      project: override || inferUploadProject(filename, title, detail),
      source: `upload:${filename}${section ? '#' + section : ''}`,
      acceptance: 'Done when implemented/proven or honestly PARTIAL with evidence; report in #roost-dev.' });
  };
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const head = /^#{1,4}\s+(.+)/.exec(line);
    if (head) { section = head[1].trim().slice(0, 60); continue; }
    const bullet = /^(?:[-*+]|\d+[.)])\s+(?:\[[ x]\]\s*)?(.+)/.exec(line);
    if (bullet) { push(bullet[1]); continue; }
    if (/\b(TODO|FIXME|XXX)\b[:\s]/i.test(line)) { push(line); continue; }
    // Action sentences in prose/PDF text.
    for (const sent of line.split(/(?<=[.!])\s+/)) {
      if (/\b(must|should|needs? to|required|implement|add|fix|build|create|remove|replace|ensure)\b/i
          .test(sent) && sent.length >= 25 && sent.length <= 200)
        push(sent.replace(/[.!]+$/, ''), sent);
    }
    if (jobs.length >= 200) break;
  }
  // Cap proposals at 40 highest-priority: extractor proposes,
  // HAL reads the full source text in review and creates/merges
  // anything missing. 93 fragment candidates (r5 re-upload
  // simulation) is review spam, not a queue.
  return jobs.sort((a, b) => b.priority - a.priority).slice(0, 40);
}

const tokens = s => new Set(fp(s).split(' ').filter(w => w.length > 2));
// Dedupe against every existing job in any state (incl. wontfix/
// done/pending_review) by title AND aliases: HAL retro-review
// retitles garbled upload fragments and stores the original
// candidate title as an alias, so Operator re-uploading the same PDF
// creates 0 duplicates. Fuzzy token overlap catches the same
// finding re-extracted with slightly different wording.
export function triageJobs(candidates, existing) {
  const fps = [];
  for (const j of existing || []) {
    fps.push(fp(j.title));
    for (const a of j.aliases || []) fps.push(fp(a));
  }
  const existingFp = new Set(fps);
  const existingTok = fps.map(tokens);
  const created = [], dupes = [];
  for (const c of candidates) {
    const key = fp(c.title), ct = tokens(c.title);
    const dupe = existingFp.has(key) || [...existingFp].some(e =>
      e.length > 20 && key.length > 20
      && (e.includes(key) || key.includes(e)))
      || existingTok.some(et => {
        if (et.size < 4 || ct.size < 4) return false;
        const inter = [...ct].filter(w => et.has(w)).length;
        return inter / Math.min(ct.size, et.size) >= 0.75;
      });
    (dupe ? dupes : created).push(c);
    if (!dupe) { existingFp.add(key); existingTok.push(ct); }
  }
  return { created, dupes };
}
