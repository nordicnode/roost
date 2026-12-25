// Job-board upload ingest (Mikey 2026-12-25 01:11): PDF/MD/TXT ->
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
export function pdfText(buf) {
  const raw = buf.toString('latin1');
  const parts = [];
  let pages = 0;
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let data = Buffer.from(m[1], 'latin1');
    try { data = zlib.inflateSync(data); } catch { /* uncompressed */ }
    const s = data.toString('latin1');
    if (!/(Tj|TJ|BT)/.test(s)) continue;
    pages++;
    for (const t of s.matchAll(/\((?:\\.|[^()\\])*\)\s*(?:Tj|'|")/g))
      parts.push(unescapePdf(t[0].slice(1, t[0].lastIndexOf(')'))));
    for (const t of s.matchAll(/\[((?:\\.|[^\]])*)\]\s*TJ/g)) {
      const seg = [...t[1].matchAll(/\((?:\\.|[^()\\])*\)/g)]
        .map(x => unescapePdf(x[0].slice(1, -1))).join('');
      if (seg) parts.push(seg);
    }
    parts.push('');
  }
  // One Tj/TJ run per line (live PDF proof 2026-12-25: space-join
  // merged 3 bullet lines into 1 truncated job). extractJobs is
  // line-based, so preserve line breaks.
  return { text: parts.map(p => p.replace(/[ \t]+/g, ' ')).join('\n'),
    pages };
}
const unescapePdf = s => s.replace(/\\([nrtbf()\\])/g,
  (_, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? c))
  .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

const P5 = /\b(critical|urgent|blocker|security|data loss|crash|broken|must fix|p5|highest priority)\b/i;
const P4 = /\b(important|bug|fail|error|missing|needs?|should|fix)\b/i;
const SKIP = /^(table of contents|contents|references|appendix|page \d+|https?:\/\/\S+)$/i;

// Project auto-classification for uploads (Mikey 10:22: no required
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
    if (SKIP.test(title)) return;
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
    if (jobs.length >= 100) break;
  }
  return jobs.slice(0, 100);
}

export function triageJobs(candidates, existing) {
  const existingFp = new Set((existing || []).map(j => fp(j.title)));
  const created = [], dupes = [];
  for (const c of candidates) {
    const key = fp(c.title);
    // Exact or near (one fingerprint contains the other, min length)
    const dupe = existingFp.has(key) || [...existingFp].some(e =>
      e.length > 20 && key.length > 20
      && (e.includes(key) || key.includes(e)));
    (dupe ? dupes : created).push(c);
    if (!dupe) existingFp.add(key);
  }
  return { created, dupes };
}
