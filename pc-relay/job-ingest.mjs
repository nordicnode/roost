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

// Minimal PDF text-layer extraction: inflate FlateDecode streams,
// pull Tj/TJ/'/" strings. Scanned/image PDFs yield little text and
// are reported honestly via chars count, never invented jobs.
export const MAX_PDF_STREAM_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_INFLATED_BYTES = 32 * 1024 * 1024;
export const MAX_PDF_STREAMS = 2000;
export const MAX_PDF_TEXT_CHARS = 2 * 1024 * 1024;
export function pdfText(buf) {
  const raw = buf.toString('latin1');
  const parts = [];
  let pages = 0, inflated = 0, streams = 0, chars = 0;
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    if (++streams > MAX_PDF_STREAMS)
      throw new Error('PDF has too many streams (decompression cap)');
    let data = Buffer.from(m[1], 'latin1');
    // Bounded inflate: a 51KB PDF inflating to 52MB must refuse
    // cleanly, never balloon relay memory (upload-verify
    // 2026-12-25; Ten pdf-caps packet). maxOutputLength makes
    // zlib throw past the cap instead of allocating it all.
    try {
      data = zlib.inflateSync(data,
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
    }
    inflated += data.length;
    if (inflated > MAX_PDF_INFLATED_BYTES)
      throw new Error('PDF over total decompression cap (32MiB)');
    const s = data.toString('latin1');
    if (!/(Tj|TJ|BT)/.test(s)) continue;
    pages++;
    for (const t of s.matchAll(/\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")/g))
      parts.push(unescapePdf(t[0].slice(1, t[0].lastIndexOf(')'))));
    for (const t of s.matchAll(/\[((?:\\.|[^\]])*)\]\s*TJ/g)) {
      // TJ kerning numbers are word gaps in LaTeX PDFs (Operator's
      // roost-r5.pdf 2026-12-25: gaps -300..-511, intra-word
      // kerning -32..+96, no literal spaces). Ignoring them
      // produced 33 garbled no-space fragment jobs. A number
      // <= -180 is a space; smaller adjustments join fragments.
      let seg = '';
      for (const tok of t[1].matchAll(/\((?:\\.|[^()\\])*\)|-?\d+(?:\.\d+)?/g)) {
        if (tok[0].startsWith('(')) seg += unescapePdf(tok[0].slice(1, -1));
        else if (Number(tok[0]) <= -180 && seg && !seg.endsWith(' ')) seg += ' ';
      }
      if (seg.trim()) parts.push(seg.trim());
    }
    parts.push('');
  }
  // One Tj/TJ run per line (live PDF proof 2026-12-25: space-join
  // merged 3 bullet lines into 1 truncated job). extractJobs is
  // line-based, so preserve line breaks.
  const text = parts.map(p => p.replace(/[ \t]+/g, ' ')).join('\n');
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
