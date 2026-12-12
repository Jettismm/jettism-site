/**
 * Jettism Idea Board — backend (Google Apps Script Web App)
 *
 * Storage lives in the Drive folder "Jettism Idea Board":
 *   board.json           every idea, its status, feedback and production info
 *   allowed-emails.json  Google accounts allowed to use the board
 *   inbox/               new idea batches dropped here every 6 hours;
 *                        imported into board.json on the next page load
 *
 * Every request must carry a Google ID token from "Sign in with Google".
 * The token is checked with Google, and its email must be on the allowlist.
 *
 * Deploy: Deploy > New deployment > Web app
 *   Execute as: Me    Who has access: Anyone
 */

const CLIENT_ID = '527398886152-lraqu16t3ftnb9fqlgjf0givm9bs1s2v.apps.googleusercontent.com';
const FOLDER_ID = '1LTfMhKHx4Osf4i4TLzDalJRJd45Ih9mC';
const INBOX_ID  = '1RNMV62XDc8OZwZivcrTy0ifqTtWEY4z6';
const THUMBS_INBOX_ID = '19vMTZvOrjO4fA25kbr8-R4lqq3GgEAjD';

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); }
  catch (err) { return out({ ok: false, error: 'bad_request' }); }

  // Visitor tracking from public pages (no sign-in, no lock). See "site analytics" below.
  if (req.action === 'track') return trackHit(req);

  // Clipper test edits from the apply page (no sign-in). See "clipper test edits" below.
  if (req.action === 'clip.start') return clipStart(req);
  if (req.action === 'clip.done') return clipDone(req);

  // Sign in once with Google, then use a long-lived site session (stays signed in for a year).
  if (req.action === 'login') {
    const g = verify(req.idToken);
    if (!g.ok) return out({ ok: false, error: g.error, email: g.email });
    return out({ ok: true, email: g.email, session: createSession(g.email) });
  }
  if (req.action === 'logout') { if (req.session) endSession(req.session); return out({ ok: true }); }

  const who = req.session ? checkSession(req.session) : verify(req.idToken);
  if (!who.ok) return out({ ok: false, error: who.error, email: who.email });

  if (req.action === 'analytics.stats') {
    if (ANALYTICS_EMAILS.indexOf(who.email) === -1) return out({ ok: false, error: 'not_allowed', email: who.email });
    return out(analyticsStats(String(req.range || '7d'), who));
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  if (String(req.action || '').indexOf('thumbs.') === 0) {
    try { return thumbsAction(req, who); } finally { lock.releaseLock(); }
  }
  try {
    const board = loadBoard();
    importInbox(board);
    const now = new Date().toISOString();
    const idea = req.id ? board.ideas.find(i => i.id === req.id) : null;
    if (req.id && !idea) return out({ ok: false, error: 'not_found' });

    switch (req.action) {
      case 'list':
        break;

      case 'feedback': {             // good -> In Progress, reject -> trash
        const note = String(req.note || '').slice(0, 4000);
        if (req.verdict === 'reject' && !note.trim()) return out({ ok: false, error: 'reason_required' });
        idea.feedback = { verdict: req.verdict === 'good' ? 'good' : 'reject', note, at: now, by: who.email, auto: !!req.auto };
        idea.status = idea.feedback.verdict === 'good' ? 'progress' : 'rejected';
        if (idea.status === 'progress') idea.progress = idea.progress || { editor: '', recorded: false, sentToEditor: false, notes: '' };
        break;
      }

      case 'bulkReject': {           // reject many New ideas in one request
        const items = Array.isArray(req.items) ? req.items.slice(0, 200) : [];
        if (!items.length) return out({ ok: false, error: 'bad_request' });
        const todo = [];
        for (const it of items) {
          const target = board.ideas.find(i => i.id === it.id);
          const note = String(it.note || '').slice(0, 4000);
          if (!target) return out({ ok: false, error: 'not_found' });
          if (!note.trim()) return out({ ok: false, error: 'reason_required' });
          todo.push([target, note, !!it.auto]);
        }
        todo.forEach(([target, note, auto]) => {
          target.feedback = { verdict: 'reject', note, at: now, by: who.email, auto };
          target.status = 'rejected';
          target.updatedAt = now;
        });
        break;
      }

      case 'progress': {             // edit In Progress / Finished fields
        const f = req.fields || {};
        idea.progress = idea.progress || {};
        ['editor', 'notes', 'views', 'link'].forEach(k => { if (k in f) idea.progress[k] = String(f[k]).slice(0, 4000); });
        ['recorded', 'sentToEditor'].forEach(k => { if (k in f) idea.progress[k] = !!f[k]; });
        break;
      }

      case 'finish':
        idea.status = 'finished';
        idea.finishedAt = now;
        break;

      case 'move':                   // undo-style moves between columns
        if (['new', 'progress', 'finished', 'rejected'].indexOf(req.to) === -1) return out({ ok: false, error: 'bad_request' });
        idea.status = req.to;
        if (req.to === 'new') delete idea.feedback;
        break;

      default:
        return out({ ok: false, error: 'bad_request' });
    }

    if (idea && req.action !== 'list') idea.updatedAt = now;
    saveBoard(board);
    return out({ ok: true, email: who.email, ideas: board.ideas });
  } finally {
    lock.releaseLock();
  }
}

/* ---------- thumbnail practice (jettism.productions/thumbs) ---------- */

const OWNER_EMAIL = 'jettism.contact@gmail.com';
const MIN_VIEWS = 50000;      // thumbnails from videos under this many views are never shown
const MAX_VIEWS = 10000000;   // ...or over this many (titles everyone already knows)

/**
 * thumbs.json = { thumbs: [shared pool], users: { "<email>": profile } }
 * profile    = { titles: {id: [{text, at}]}, saved: {id: at}, hidden: {id: {reason, at}},
 *                seen: {id: at}, notepad: "", notepadAt: "" }
 * Each signed-in person only ever sees and edits their own profile.
 */
function thumbsAction(req, who) {
  const data = loadJson('thumbs.json', { thumbs: [], users: {} });
  data.thumbs = data.thumbs || [];
  data.users = data.users || {};
  let changed = migrateThumbs(data);
  if (req.action === 'thumbs.list') {          // slow work only on page load, never on clicks
    importThumbsInbox(data);
    if (data.__imported) { changed = true; delete data.__imported; }
    if (checkViews(data)) changed = true;
  }

  const email = who.email;
  if (!data.users[email]) { data.users[email] = blankProfile(); changed = true; }
  const me = data.users[email];
  const now = new Date().toISOString();
  const t = req.id ? data.thumbs.find(x => x.id === req.id) : null;
  if (req.id && !t) return out({ ok: false, error: 'not_found' });
  const id = req.id;

  switch (req.action) {
    case 'thumbs.list':
      break;

    case 'thumbs.title': {           // save one of my titles; also add it to my notepad
      const text = String(req.text || '').trim().slice(0, 300);
      if (!text) return out({ ok: false, error: 'bad_request' });
      (me.titles[id] = me.titles[id] || []).push({ text, at: now });
      me.notepad = me.notepad.replace(/\s+$/, '') + (me.notepad.trim() ? '\n' : '') + text;
      changed = true;
      break;
    }

    case 'thumbs.save':              // bookmark on/off
      if (req.saved) me.saved[id] = now; else delete me.saved[id];
      changed = true;
      break;

    case 'thumbs.hide': {            // "don't recommend this" + why
      const reason = String(req.reason || '').trim().slice(0, 2000);
      if (!reason) return out({ ok: false, error: 'reason_required' });
      me.hidden[id] = { reason, at: now };
      changed = true;
      break;
    }

    case 'thumbs.unhide':
      delete me.hidden[id]; changed = true;
      break;

    case 'thumbs.seen':
      me.seen[id] = now; changed = true;
      break;

    case 'thumbs.notepad':
      me.notepad = String(req.text || '').slice(0, 200000);
      me.notepadAt = now; changed = true;
      break;

    default:
      return out({ ok: false, error: 'bad_request' });
  }

  if (changed) saveJson('thumbs.json', data);
  if (req.action !== 'thumbs.list') return out({ ok: true, email });

  // Give the page the shared pool merged with ONLY this person's profile.
  const view = data.thumbs.filter(x => x.checkedAt && !x.lowViews && !x.gone && !(x.viewCount > MAX_VIEWS)).map(x => ({
    id: x.id, title: x.title, creator: x.creator, niche: x.niche, views: x.views, url: x.url, addedAt: x.addedAt,
    myTitles: me.titles[x.id] || [],
    saved: !!me.saved[x.id], savedAt: me.saved[x.id] || '',
    hidden: !!me.hidden[x.id], hideReason: me.hidden[x.id] ? me.hidden[x.id].reason : '',
    seenAt: me.seen[x.id] || ''
  }));
  return out({ ok: true, email, thumbs: view, notepad: me.notepad });
}

/**
 * Ask YouTube for the real view count, title and channel of every thumbnail not checked yet
 * (YouTube Data API advanced service, run as the site owner). Videos under MIN_VIEWS, or that
 * no longer exist, stay in the pool (so the scout never re-adds them) but are never shown.
 */
function checkViews(data) {
  const todo = data.thumbs.filter(x => !x.checkedAt).map(x => x.id);
  if (!todo.length) return false;
  const now = new Date().toISOString();
  for (let i = 0; i < todo.length; i += 50) {
    const ids = todo.slice(i, i + 50);
    let items;
    try { items = YouTube.Videos.list('snippet,statistics', { id: ids.join(','), maxResults: 50 }).items || []; }
    catch (e) { return i > 0; }          // try again on the next page load
    const found = {};
    items.forEach(v => {
      found[v.id] = true;
      const x = data.thumbs.find(t => t.id === v.id);
      const n = Number((v.statistics && v.statistics.viewCount) || 0);
      x.viewCount = n;
      x.views = shortViews(n);
      if (v.snippet) { x.title = v.snippet.title || x.title; x.creator = v.snippet.channelTitle || x.creator; }
      x.lowViews = n < MIN_VIEWS;
      x.checkedAt = now;
    });
    ids.forEach(id => {
      if (!found[id]) { const x = data.thumbs.find(t => t.id === id); x.gone = true; x.checkedAt = now; }
    });
  }
  return true;
}

function shortViews(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K';
  return String(n);
}

function blankProfile() {
  return { titles: {}, saved: {}, hidden: {}, seen: {}, notepad: '', notepadAt: '' };
}

/** One-time move of the old single-user fields into the owner's profile. */
function migrateThumbs(data) {
  let moved = false;
  const owner = data.users[OWNER_EMAIL] || blankProfile();
  data.thumbs.forEach(x => {
    if (x.myTitles && x.myTitles.length) { owner.titles[x.id] = (owner.titles[x.id] || []).concat(x.myTitles); moved = true; }
    if (x.saved) { owner.saved[x.id] = x.savedAt || x.addedAt || new Date().toISOString(); moved = true; }
    if (x.hidden) { owner.hidden[x.id] = { reason: x.hideReason || '', at: x.hiddenAt || '' }; moved = true; }
    if (x.seenAt) { owner.seen[x.id] = x.seenAt; moved = true; }
    ['myTitles', 'saved', 'savedAt', 'hidden', 'hideReason', 'hiddenAt', 'seenAt'].forEach(k => {
      if (k in x) { delete x[k]; moved = true; }
    });
  });
  if (typeof data.notepad === 'string') {
    if (data.notepad) owner.notepad = owner.notepad ? owner.notepad + '\n' + data.notepad : data.notepad;
    delete data.notepad; delete data.notepadAt; moved = true;
  }
  if (moved || !data.users[OWNER_EMAIL]) data.users[OWNER_EMAIL] = owner;
  return moved;
}

function importThumbsInbox(data) {
  const files = DriveApp.getFolderById(THUMBS_INBOX_ID).getFiles();
  const seen = {};
  data.thumbs.forEach(x => seen[x.id] = true);
  const batches = [];
  while (files.hasNext()) batches.push(files.next());
  batches.sort((a, b) => a.getDateCreated() - b.getDateCreated());
  batches.forEach(file => {
    let b;
    try { b = JSON.parse(file.getBlob().getDataAsString()); }
    catch (e) { file.setName('BROKEN - ' + file.getName()); return; }
    const list = Array.isArray(b) ? b : (b.thumbs || []);
    const at = b.generatedAt || file.getDateCreated().toISOString();
    list.forEach(raw => {
      const id = String(raw.id || '').trim();
      if (!/^[A-Za-z0-9_-]{6,20}$/.test(id) || seen[id]) return;
      seen[id] = true;
      data.thumbs.push({
        id, addedAt: at,
        title: String(raw.title || ''), creator: String(raw.creator || ''),
        niche: String(raw.niche || ''), views: String(raw.views || ''),
        url: raw.url || ('https://www.youtube.com/watch?v=' + id)
      });
    });
    file.setTrashed(true);
    data.__imported = true;
  });
}

function loadJson(name, fallback) {
  const f = newestFile(FOLDER_ID, name);
  if (!f) return fallback;
  try { return JSON.parse(f.getBlob().getDataAsString()); } catch (e) { return fallback; }
}

function saveJson(name, obj) {
  const f = newestFile(FOLDER_ID, name);
  const text = JSON.stringify(obj);
  if (f) f.setContent(text);
  else DriveApp.getFolderById(FOLDER_ID).createFile(name, text, 'application/json');
}

function doGet() {
  return out({ ok: true, service: 'jettism-idea-board' });
}

/* ---------- auth ---------- */

function verify(idToken) {
  if (!idToken) return { ok: false, error: 'signin_required' };
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40);

  let info = cache.get(key);
  if (info) info = JSON.parse(info);
  else {
    const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
      { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'signin_required' };
    info = JSON.parse(res.getContentText());
    if (info.aud !== CLIENT_ID) return { ok: false, error: 'signin_required' };
    if (Number(info.exp) * 1000 < Date.now()) return { ok: false, error: 'signin_required' };
    cache.put(key, JSON.stringify({ email: info.email, email_verified: info.email_verified, exp: info.exp }), 300);
  }
  if (Number(info.exp) * 1000 < Date.now()) return { ok: false, error: 'signin_required' };

  const email = String(info.email || '').toLowerCase();
  const verified = info.email_verified === true || info.email_verified === 'true';
  if (!verified || allowedEmails().indexOf(email) === -1) return { ok: false, error: 'not_allowed', email };
  return { ok: true, email };
}

/* ---------- long-lived sessions ---------- */

const SESSION_DAYS = 365;

function sessKey(token) {
  return 'sess_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 43);
}

function createSession(email) {
  const token = Utilities.getUuid() + Utilities.getUuid();
  const props = PropertiesService.getScriptProperties();
  props.setProperty(sessKey(token), JSON.stringify({ email, exp: Date.now() + SESSION_DAYS * 864e5 }));
  return token;
}

function checkSession(token) {
  const props = PropertiesService.getScriptProperties();
  const key = sessKey(String(token));
  const raw = props.getProperty(key);
  if (!raw) return { ok: false, error: 'signin_required' };
  const s = JSON.parse(raw);
  if (s.exp < Date.now()) { props.deleteProperty(key); return { ok: false, error: 'signin_required' }; }
  if (allowedEmails().indexOf(s.email) === -1) { props.deleteProperty(key); return { ok: false, error: 'not_allowed', email: s.email }; }
  // keep active people signed in: push the expiry out again if it's under 300 days away
  if (s.exp - Date.now() < 300 * 864e5) { s.exp = Date.now() + SESSION_DAYS * 864e5; props.setProperty(key, JSON.stringify(s)); }
  return { ok: true, email: s.email };
}

function endSession(token) {
  PropertiesService.getScriptProperties().deleteProperty(sessKey(String(token)));
}

function allowedEmails() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('allowed_emails');
  if (hit) return JSON.parse(hit);
  const f = newestFile(FOLDER_ID, 'allowed-emails.json');
  if (!f) return [];
  let list = [];
  try { list = JSON.parse(f.getBlob().getDataAsString()).map(s => String(s).toLowerCase().trim()); }
  catch (e) { return []; }
  cache.put('allowed_emails', JSON.stringify(list), 300);   // re-read the list at most every 5 minutes
  return list;
}

/* ---------- storage ---------- */

function loadBoard() {
  const f = newestFile(FOLDER_ID, 'board.json');
  if (!f) return { ideas: [] };
  try {
    const b = JSON.parse(f.getBlob().getDataAsString());
    b.ideas = b.ideas || [];
    return b;
  } catch (e) { return { ideas: [] }; }
}

function saveBoard(board) {
  const f = newestFile(FOLDER_ID, 'board.json');
  const text = JSON.stringify(board, null, 1);
  if (f) f.setContent(text);
  else DriveApp.getFolderById(FOLDER_ID).createFile('board.json', text, 'application/json');
}

/** Pull every idea batch in inbox/ into the board, then trash the batch file. */
function importInbox(board) {
  const files = DriveApp.getFolderById(INBOX_ID).getFiles();
  const seen = {};
  board.ideas.forEach(i => seen[i.id] = true);
  const batches = [];
  while (files.hasNext()) batches.push(files.next());
  batches.sort((a, b) => a.getDateCreated() - b.getDateCreated());

  batches.forEach(file => {
    let data;
    try { data = JSON.parse(file.getBlob().getDataAsString()); }
    catch (e) { file.setName('BROKEN - ' + file.getName()); return; }
    const list = Array.isArray(data) ? data : (data.ideas || []);
    const batchAt = data.generatedAt || file.getDateCreated().toISOString();
    list.forEach((raw, n) => {
      const id = raw.id || ('i' + file.getDateCreated().getTime().toString(36) + n);
      if (seen[id]) {
        // Backfill a "Why it won't work" critique onto an idea that's already on the board.
        const old = board.ideas.find(i => i.id === id);
        if (old && raw.whyNot) old.whyNot = raw.whyNot;
        return;
      }
      seen[id] = true;
      board.ideas.push({
        id,
        status: 'new',
        createdAt: batchAt,
        type: raw.type || '',
        title: raw.title || 'Untitled idea',
        altTitle: raw.altTitle || '',
        hook: raw.hook || '',
        how: Array.isArray(raw.how) ? raw.how : (raw.how ? [String(raw.how)] : []),
        defenses: raw.defenses || '',
        setupTime: raw.setupTime || '',
        ifFails: raw.ifFails || '',
        risk: raw.risk || '',
        whyNot: raw.whyNot || '',
        // Second channel (stream segments) uses a few extra fields.
        channel: raw.channel === 'second' ? 'second' : 'main',
        category: raw.category || '',
        clips: Array.isArray(raw.clips) ? raw.clips : (raw.clips ? [String(raw.clips)] : []),
        length: raw.length || '',
        fun: raw.fun || '',
        inspiredBy: raw.inspiredBy || ''
      });
    });
    file.setTrashed(true);
  });
}

function newestFile(folderId, name) {
  const it = DriveApp.getFolderById(folderId).getFilesByName(name);
  let best = null;
  while (it.hasNext()) {
    const f = it.next();
    if (f.isTrashed()) continue;
    if (!best || f.getDateCreated() > best.getDateCreated()) best = f;
  }
  return best;
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- site analytics (jettism.productions/analytics) ---------- */

/**
 * Public pages send one 'pv' (page view) hit per load and an 'apply' hit after a successful
 * application. Hits go to the "Visits" tab of the "Jettism Analytics" spreadsheet, which
 * analyticsSetup() creates in the Idea Board folder. Application totals come straight from
 * the apply form's sheet. Only ANALYTICS_EMAILS can read the stats.
 */
const ANALYTICS_EMAILS = [OWNER_EMAIL];
const APPLY_SHEET_ID = '1JjT967tcSSxlxImjW8TR_Dql9R54_Br5SEz7AS-Z7uc';
const ANALYTICS_TZ = 'America/Los_Angeles';
const RANGES = { '24h': 864e5, '7d': 7 * 864e5, '28d': 28 * 864e5, 'all': 0 };

function trackHit(req) {
  const type = req.type === 'apply' ? 'apply' : 'pv';
  const vid = String(req.vid || '').replace(/[^\w-]/g, '').slice(0, 64);
  if (!vid) return out({ ok: false });
  const clean = (s, n, re) => String(s || '').toLowerCase().replace(re, '').slice(0, n);
  let path = String(req.path || '/').slice(0, 80);
  if (path.charAt(0) !== '/') path = '/';
  const src = clean(req.src, 40, /[^a-z0-9._-]/g) || 'direct';
  const ref = clean(req.ref, 80, /[^a-z0-9.-]/g);
  const dev = req.dev === 'm' ? 'mobile' : 'desktop';

  // light flood protection: at most 60 hits per visitor every 10 minutes
  const cache = CacheService.getScriptCache();
  const key = 'trk_' + vid;
  const n = Number(cache.get(key) || 0);
  if (n >= 60) return out({ ok: true });
  cache.put(key, String(n + 1), 600);

  visitsSheet().appendRow([new Date(), type, vid, path, src, ref, dev]);
  return out({ ok: true });
}

function visitsSheet() {
  const props = PropertiesService.getScriptProperties();
  let id = props.getProperty('ANALYTICS_SHEET_ID');
  if (id) return SpreadsheetApp.openById(id).getSheetByName('Visits');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    id = props.getProperty('ANALYTICS_SHEET_ID');
    if (id) return SpreadsheetApp.openById(id).getSheetByName('Visits');
    const ss = SpreadsheetApp.create('Jettism Analytics');
    DriveApp.getFileById(ss.getId()).moveTo(DriveApp.getFolderById(FOLDER_ID));
    const sh = ss.getSheets()[0].setName('Visits');
    sh.appendRow(['time', 'type', 'visitor', 'path', 'source', 'referrer', 'device']);
    sh.setFrozenRows(1);
    props.setProperty('ANALYTICS_SHEET_ID', ss.getId());
    return sh;
  } finally { lock.releaseLock(); }
}

function analyticsStats(range, who) {
  if (!(range in RANGES)) range = '7d';
  const cache = CacheService.getScriptCache();
  const hit = cache.get('an_' + range);
  if (hit) { const c = JSON.parse(hit); c.email = who.email; return c; }

  const now = Date.now(), span = RANGES[range];
  const rows = visitsSheet().getDataRange().getValues().slice(1)
    .map(r => ({ t: new Date(r[0]).getTime(), type: r[1], vid: r[2], path: r[3], src: r[4] || 'direct', dev: r[6] }))
    .filter(r => !isNaN(r.t));
  const firstVisit = rows.length ? Math.min.apply(null, rows.map(r => r.t)) : now;

  // applications: every row of the apply form's sheet, by its submitted_at column
  const asheet = SpreadsheetApp.openById(APPLY_SHEET_ID).getSheets()[0];
  const avals = asheet.getDataRange().getValues();
  const col = avals.length ? avals[0].map(String).indexOf('submitted_at') : -1;
  const dcol = avals.length ? avals[0].map(String).indexOf('discord') : -1;
  const arows = avals.slice(1).filter(r => dcol < 0 || String(r[dcol]).trim() !== '');
  const apps = col < 0 ? [] : arows.map(r => r[col] === '' ? NaN : new Date(r[col]).getTime()).filter(t => !isNaN(t) && t <= now + 864e5);
  const undated = arows.length - apps.length;   // rows saved without a submitted_at time (Oct 21 - Nov 24, 2026)

  const start = span ? now - span : Math.min(firstVisit, now);
  const inR = t => t >= start && t <= now + 6e4;

  // buckets: hours for 24h, days otherwise (weeks if lifetime runs past ~4 months)
  const fmt = (t, f) => Utilities.formatDate(new Date(t), ANALYTICS_TZ, f);
  let unit = range === '24h' ? 'hour' : 'day';
  if (range === 'all' && now - start > 120 * 864e5) unit = 'week';
  const keyOf = t => unit === 'hour' ? fmt(t, "yyyy-MM-dd'T'HH")
    : unit === 'day' ? fmt(t, 'yyyy-MM-dd')
    : fmt(t - ((Number(fmt(t, 'u')) - 1) * 864e5), 'yyyy-MM-dd');   // week = Monday it starts on
  const step = unit === 'hour' ? 36e5 : 864e5;
  const keys = [];
  for (let t = start; t <= now + step; t += step) { const k = keyOf(Math.min(t, now)); if (keys[keys.length - 1] !== k && keys.indexOf(k) === -1) keys.push(k); }
  const series = {};
  keys.forEach(k => series[k] = { key: k, v: new Set(), apps: 0 });

  const visitors = new Set(), sources = {}, pages = {}, devices = { mobile: new Set(), desktop: new Set() };
  let views = 0, applyHits = 0;
  rows.forEach(r => {
    if (!inR(r.t)) return;
    const s = sources[r.src] || (sources[r.src] = { src: r.src, v: new Set(), views: 0, applies: 0 });
    if (r.type === 'apply') { s.applies++; applyHits++; return; }
    views++; visitors.add(r.vid); s.v.add(r.vid); s.views++;
    pages[r.path] = (pages[r.path] || 0) + 1;
    (devices[r.dev] || devices.desktop).add(r.vid);
    const b = series[keyOf(r.t)]; if (b) b.v.add(r.vid);
  });
  let applications = span ? 0 : undated;
  apps.forEach(t => { if (span && !inR(t)) return; applications++; const b = series[keyOf(t)]; if (b) b.apps++; });   // lifetime counts every application ever

  // previous period of the same length, for the up/down arrows
  let prev = null;
  if (span) {
    const pv = new Set(); let pa = 0;
    rows.forEach(r => { if (r.type === 'pv' && r.t >= start - span && r.t < start) pv.add(r.vid); });
    apps.forEach(t => { if (t >= start - span && t < start) pa++; });
    prev = { visitors: pv.size, applications: pa, tracked: firstVisit < start };
  }

  const result = {
    ok: true, range, unit, tz: ANALYTICS_TZ, generatedAt: new Date(now).toISOString(),
    trackingSince: rows.length ? new Date(firstVisit).toISOString() : null,
    visitors: visitors.size, views, applications, applyHits, prev,
    devices: { mobile: devices.mobile.size, desktop: devices.desktop.size },
    sources: Object.keys(sources).map(k => ({ src: k, visitors: sources[k].v.size, views: sources[k].views, applies: sources[k].applies }))
      .sort((a, b) => b.visitors - a.visitors || b.applies - a.applies),
    pages: Object.keys(pages).map(k => ({ path: k, views: pages[k] })).sort((a, b) => b.views - a.views).slice(0, 10),
    series: keys.map(k => ({ key: k, visitors: series[k].v.size, apps: series[k].apps }))
  };
  cache.put('an_' + range, JSON.stringify(result), 60);   // reuse for a minute
  result.email = who.email;
  return result;
}

/* ---------- clipper test edits (apply page) ---------- */

/**
 * Clipper applicants can upload an edit of the test clip. The browser asks for an upload link
 * (clip.start), sends the video straight to Google Drive with it, then asks for the finished
 * file's link (clip.done), which goes into their application. Files land in the
 * "Clipper test edits" folder inside the Idea Board folder, private to this account.
 */
const CLIP_MAX_BYTES = 500 * 1024 * 1024;
const CLIP_ORIGINS = ['https://jettism.productions', 'https://www.jettism.productions'];

function clipFolder() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('CLIP_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) {} }
  const f = DriveApp.getFolderById(FOLDER_ID).createFolder('Clipper test edits');
  props.setProperty('CLIP_FOLDER_ID', f.getId());
  return f;
}

function clipStart(req) {
  const size = Number(req.size);
  const mime = String(req.mime || '').toLowerCase();
  if (!(size > 0) || size > CLIP_MAX_BYTES) return out({ ok: false, error: 'too_big' });
  if (mime.indexOf('video/') !== 0) return out({ ok: false, error: 'not_video' });
  const device = String(req.device || '').replace(/[^\w-]/g, '').slice(0, 64) || 'unknown';

  // flood protection: 4 uploads per device per hour, 120 per day overall
  const cache = CacheService.getScriptCache();
  const dk = 'clp_' + device, gk = 'clp_day_' + Utilities.formatDate(new Date(), ANALYTICS_TZ, 'yyyyMMdd');
  const dn = Number(cache.get(dk) || 0), gn = Number(cache.get(gk) || 0);
  if (dn >= 4 || gn >= 120) return out({ ok: false, error: 'busy' });
  cache.put(dk, String(dn + 1), 3600); cache.put(gk, String(gn + 1), 21600);

  const discord = String(req.discord || 'unknown').replace(/[^\w.\- ]/g, '').trim().slice(0, 40) || 'unknown';
  const ext = (String(req.name || '').match(/\.([a-z0-9]{2,5})$/i) || [, 'mp4'])[1].toLowerCase();
  const token = Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const name = discord + ' - test edit - ' + Utilities.formatDate(new Date(), ANALYTICS_TZ, 'yyyy-MM-dd') + ' - ' + token + '.' + ext;
  const origin = CLIP_ORIGINS.indexOf(req.origin) !== -1 ? req.origin : CLIP_ORIGINS[0];

  const res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    payload: JSON.stringify({ name: name, parents: [clipFolder().getId()], mimeType: mime }),
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(size),
      Origin: origin                 // lets the browser send the file to this link directly
    },
    muteHttpExceptions: true
  });
  const h = res.getHeaders();
  const uploadUrl = h.Location || h.location;
  if (res.getResponseCode() !== 200 || !uploadUrl) return out({ ok: false, error: 'drive', code: res.getResponseCode() });
  return out({ ok: true, uploadUrl: uploadUrl, token: token });
}

function clipDone(req) {
  const token = String(req.token || '').replace(/[^a-f0-9]/g, '').slice(0, 10);
  if (token.length !== 10) return out({ ok: false });
  const files = clipFolder().searchFiles('title contains "' + token + '" and trashed = false');
  if (!files.hasNext()) return out({ ok: false, error: 'not_found' });
  const f = files.next();
  return out({ ok: true, url: 'https://drive.google.com/file/d/' + f.getId() + '/view', size: f.getSize() });
}

/** Run once from the editor: creates the "Clipper test edits" folder and confirms Drive uploads are allowed. */
function clipSetup() {
  const f = clipFolder();
  ScriptApp.getOAuthToken();
  UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=user', { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
  Logger.log('Test edits folder ready: ' + f.getUrl());
}

/**
 * Run once from the editor to clean the applications sheet:
 *  - removes spam rows (Discord name in SPAM_NAMES, e.g. the ~4,000 "h" submissions)
 *  - removes repeat applications from the same Discord name for the same position (keeps the first)
 * Every removed row is copied to a "Removed rows" tab first, so nothing is lost.
 */
const SPAM_NAMES = ['h'];
function cleanApplications() {
  const ss = SpreadsheetApp.openById(APPLY_SHEET_ID);
  const sh = ss.getSheets()[0];
  const vals = sh.getDataRange().getValues();
  const head = vals[0].map(String);
  const iD = head.indexOf('discord'), iP = head.indexOf('position');
  if (iD < 0 || iP < 0) throw new Error('Could not find the discord / position columns');

  const seen = {}, remove = [];
  for (let i = 1; i < vals.length; i++) {
    const d = String(vals[i][iD]).trim().toLowerCase();
    const pos = String(vals[i][iP]).trim().toLowerCase();
    if (!d) continue;
    if (SPAM_NAMES.indexOf(d) !== -1) { remove.push([i, 'spam']); continue; }
    const key = d + '|' + pos;
    if (seen[key]) { remove.push([i, 'duplicate']); continue; }
    seen[key] = true;
  }
  if (!remove.length) { Logger.log('Nothing to remove. ' + (vals.length - 1) + ' applications.'); return; }

  let bak = ss.getSheetByName('Removed rows');
  if (!bak) bak = ss.insertSheet('Removed rows', ss.getSheets().length);   // added at the end; the form keeps using the first tab
  if (bak.getLastRow() === 0) bak.appendRow(head.concat(['removed_at', 'reason', 'original_row']));
  const stamp = new Date().toISOString();
  const backup = remove.map(([i, why]) => vals[i].concat([stamp, why, i + 1]));
  bak.getRange(bak.getLastRow() + 1, 1, backup.length, backup[0].length).setValues(backup);

  // delete from the bottom up, in runs of neighbouring rows
  const rows = remove.map(([i]) => i + 1).sort((a, b) => b - a);
  let k = 0;
  while (k < rows.length) {
    const end = rows[k];
    let start = end;
    while (k + 1 < rows.length && rows[k + 1] === start - 1) { k++; start--; }
    sh.deleteRows(start, end - start + 1);
    k++;
  }
  CacheService.getScriptCache().removeAll(['an_24h', 'an_7d', 'an_28d', 'an_all']);
  const spam = remove.filter(r => r[1] === 'spam').length;
  Logger.log('Removed ' + spam + ' spam rows and ' + (remove.length - spam) + ' duplicates. ' +
    (vals.length - 1 - remove.length) + ' applications left. Backup: "Removed rows" tab.');
}

/** Run once from the editor after adding analytics: grants Sheets access and creates the Visits sheet. */
function analyticsSetup() {
  const sh = visitsSheet();
  SpreadsheetApp.openById(APPLY_SHEET_ID).getName();
  Logger.log('Analytics sheet ready: ' + sh.getParent().getUrl());
}

/** Run once from the editor to grant Drive + external request permissions. */
function authorize() {
  DriveApp.getFolderById(FOLDER_ID).getName();
  YouTube.Videos.list('statistics', { id: 'dQw4w9WgXcQ' });
  UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=x', { muteHttpExceptions: true });
}
