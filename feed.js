'use strict';

/* ============================================================
   Cmail — Now, For you, Paper Trail, Reply later, Waiting for

   Gmail remains the source of truth. Cmail's private SQLite DB
   remembers how mail should be grouped, what the reader did, and
   which senders the reader routed by hand.

   The important rule: AI does not just sort the inbox. It decides
   which room a message belongs in, and noise leaves the feed.
   ============================================================ */

(function () {

const DB = 'cmail';
const SCAN = 80;
const BATCH = 16;
const SHORT = 700;
const TEXT_CAP = 14000;
const PROMPT_TEXT = 1700;
const READ_SINK = 6;
const AUTO_MS = 20 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const MODES = ['foryou', 'now', 'trail', 'later', 'waiting'];
const BUCKETS = ['now', 'foryou', 'trail', 'hidden'];
const LENSES = ['foryou', 'continue', 'saved'];

const $id = (id) => document.getElementById(id);
const enc = encodeURIComponent;

const F = {
  initPromise: null,
  ready: false,
  dbError: '',
  started: false,
  active: false,
  mode: 'foryou',
  lens: 'foryou',
  cards: [],
  followups: [],
  muted: [],
  routes: new Map(),
  affinity: new Map(),
  interests: '',
  model: '',
  seeded: false,
  setupPending: false,
  setupSig: '',
  busy: false,
  models: null,
  favicons: true,
  navCount: 0,
  lastRun: 0,
  lastSeen: 0,
  statusTimer: null,
  expanded: new Set(),
  textMode: new Set(),
  sessionImages: new Set(),
  replies: new Map(),
  blocks: new Map(),
  rawHtml: new Map(),
  rich: new Map(),
  blockTried: new Set(),
  quotesOpen: new Set(),
  orders: {},
  pending: {},
  limit: 20,
  focusedId: null,
  scroll: { top: 0, left: 0 },
  renderSig: '',
  domIds: new Set(),
  images: false,
  richEnabled: true,
  brief: null,
  briefSig: '',
  briefLoading: false,
  briefVersion: 0,
};

/* ---------------- the database ---------------- */

function fdb(sql, params) { return window.chatoss.db.exec(DB, sql, params || []); }
function fq(sql, params) { return window.chatoss.db.query(DB, sql, params || []); }

async function initDb() {
  if (F.initPromise) return F.initPromise;
  F.initPromise = (async () => {
    try {
      if (!window.chatoss.db) throw new Error('the sqlite bridge is not available');
      await fdb('CREATE TABLE IF NOT EXISTS prefs (key TEXT PRIMARY KEY, value TEXT)');
      await fdb('CREATE TABLE IF NOT EXISTS cards (' +
        'msg_id TEXT PRIMARY KEY, thread_id TEXT, from_name TEXT, from_email TEXT, ' +
        'subject TEXT, snippet TEXT, date_ms INTEGER, is_long INTEGER DEFAULT 0, ' +
        'summary TEXT, body_text TEXT, score REAL, topic TEXT, reason TEXT, ' +
        'starred INTEGER DEFAULT 0, read_at INTEGER, replied_at INTEGER, unread INTEGER, ' +
        'hidden INTEGER DEFAULT 0, ai_at INTEGER, attempts INTEGER DEFAULT 0, ' +
        'rfc_message_id TEXT, reply_to TEXT, bucket TEXT, action_text TEXT, ' +
        'due_at INTEGER, hero_url TEXT, is_bulk INTEGER DEFAULT 0, ' +
        'needs_reply INTEGER DEFAULT 0, read_progress REAL DEFAULT 0, notified_at INTEGER)');
      const alters = [
        'ALTER TABLE cards ADD COLUMN unread INTEGER',
        'ALTER TABLE cards ADD COLUMN bucket TEXT',
        'ALTER TABLE cards ADD COLUMN action_text TEXT',
        'ALTER TABLE cards ADD COLUMN due_at INTEGER',
        'ALTER TABLE cards ADD COLUMN hero_url TEXT',
        'ALTER TABLE cards ADD COLUMN is_bulk INTEGER DEFAULT 0',
        'ALTER TABLE cards ADD COLUMN needs_reply INTEGER DEFAULT 0',
        'ALTER TABLE cards ADD COLUMN read_progress REAL DEFAULT 0',
        'ALTER TABLE cards ADD COLUMN notified_at INTEGER',
      ];
      for (const sql of alters) {
        try { await fdb(sql); } catch (e) { /* column already exists */ }
      }
      await fdb('CREATE TABLE IF NOT EXISTS events (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, msg_id TEXT, thread_id TEXT, ' +
        'from_email TEXT, kind TEXT NOT NULL, at INTEGER NOT NULL)');
      await fdb('CREATE TABLE IF NOT EXISTS muted (' +
        'email TEXT PRIMARY KEY, name TEXT, at INTEGER)');
      await fdb('CREATE TABLE IF NOT EXISTS routes (' +
        'email TEXT PRIMARY KEY, name TEXT, bucket TEXT NOT NULL, at INTEGER NOT NULL)');
      await fdb('CREATE TABLE IF NOT EXISTS followups (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT, msg_id TEXT, ' +
        'kind TEXT NOT NULL, sender TEXT, email TEXT, subject TEXT, snippet TEXT, ' +
        'date_ms INTEGER, due_at INTEGER, note TEXT, done INTEGER DEFAULT 0, ' +
        'created_at INTEGER, notified_at INTEGER)');
      await fdb('CREATE INDEX IF NOT EXISTS events_email ON events (from_email)');
      await fdb('CREATE INDEX IF NOT EXISTS followups_open ON followups (done, due_at)');
      F.ready = true;
    } catch (e) {
      F.dbError = e && e.message ? e.message : String(e);
    }
  })();
  return F.initPromise;
}

async function getPref(key, fallback) {
  try {
    const rows = await fq('SELECT value FROM prefs WHERE key = ?', [key]);
    return rows.length ? rows[0].value : fallback;
  } catch (e) { return fallback; }
}

function setPref(key, value) {
  return fdb('INSERT OR REPLACE INTO prefs (key, value) VALUES (?, ?)', [key, String(value)])
    .catch(() => 0);
}

function logEvent(kind, o) {
  const d = o || {};
  return fdb('INSERT INTO events (msg_id, thread_id, from_email, kind, at) VALUES (?,?,?,?,?)',
    [d.msgId || null, d.threadId || null, d.email || null, kind, Date.now()]).catch(() => 0);
}

/* ---------------- small helpers ---------------- */

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
function lower(s) { return String(s || '').toLowerCase(); }

function plain(s, max) {
  let out = String(s == null ? '' : s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (max && out.length > max) out = out.slice(0, max - 1).replace(/[,;:\s]+$/, '') + '…';
  return out;
}

function senderOf(meta) { return parseFrom(getHeader(meta.payload, 'From')); }

function bodyTextOf(msg, fallback) {
  if (!msg) return fallback || '';
  try {
    const body = getMessageBody(msg);
    const text = body.kind === 'html' ? htmlToText(body.content) : body.content;
    const out = String(text || '').replace(/[ \t]+\n/g, '\n').trim();
    return out || fallback || '';
  } catch (e) { return fallback || ''; }
}

function statusText(text, warn) {
  const el = $id('feed-status');
  if (!el) return;
  if (F.statusTimer) { clearTimeout(F.statusTimer); F.statusTimer = null; }
  el.textContent = text || '';
  el.className = 'statusline' + (warn ? ' status-warn' : '');
}

function setSub(text) {
  const el = $id('feed-sub');
  if (el) el.textContent = text || '';
}

function setElStatus(el, text, warn) {
  if (!el) return;
  el.textContent = text || '';
  el.className = 'statusline' + (warn ? ' status-warn' : '');
}

function isUnread(c) {
  return c.unread == null ? !c.read_at : Number(c.unread) === 1;
}

function dateLabel(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  return gmailDate(new Date(n).toISOString());
}

function timeAgo(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const mins = Math.max(0, Math.round((Date.now() - n) / 60000));
  if (mins < 2) return 'just now';
  if (mins < 60) return mins + 'm';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + 'h';
  const days = Math.round(hours / 24);
  if (days < 8) return days + 'd';
  return dateLabel(n);
}

function domainOf(email) {
  const m = String(email || '').toLowerCase().match(/@([^>\s]+)$/);
  return m ? m[1] : '';
}

function bucketName(bucket) {
  return ({ now: 'Now', foryou: 'For you', trail: 'Paper Trail', muted: 'Muted' })[bucket] || 'For you';
}

/* ---------------- deterministic routing ---------------- */

function bulkOf(meta) {
  const from = lower(senderOf(meta).email);
  const unsubscribe = getHeader(meta.payload, 'List-Unsubscribe');
  const precedence = lower(getHeader(meta.payload, 'Precedence'));
  const auto = lower(getHeader(meta.payload, 'Auto-Submitted'));
  return !!(
    unsubscribe || precedence === 'bulk' || precedence === 'list' ||
    (auto && auto !== 'no') || /(^|[._-])(no-?reply|newsletter|news|updates?|notifications?)([._-]|@|$)/.test(from)
  );
}

function classifyLocal(x) {
  const email = lower(x.email || (x.from && x.from.email));
  const name = lower(x.name || (x.from && x.from.name));
  const subject = lower(x.subject);
  const text = lower(x.text || x.snippet || '');
  const hay = subject + ' ' + text.slice(0, 2200) + ' ' + email + ' ' + name;
  const score = Number(x.score);
  const bulk = x.is_bulk === 1 || x.is_bulk === true || x.isBulk === true ||
    /unsubscribe|view (this email|in your browser)|email preferences|manage preferences/.test(hay);

  const transactional = /(receipt|invoice|payment (received|confirmation)|order (confirmed|confirmation|#)|your order|shipped|shipping confirmation|out for delivery|delivery|tracking number|package|statement|booking confirmation|reservation|itinerary|ticket|verification code|security code|one[- ]time code|\b\d{6}\b is your|password reset|sign[- ]in code)/.test(hay);
  if (transactional) return { bucket: 'trail', needsReply: false, action: '', due: 0 };

  if (bulk) {
    if (/(github|gitlab|jira|linear|notion|slack|figma|vercel|netlify|stripe|paypal|google|apple|microsoft|amazon|shipping|delivery|order|receipt|invoice|security|sign[- ]in)/.test(email)) {
      return { bucket: 'trail', needsReply: false, action: '', due: 0 };
    }
    return { bucket: 'foryou', needsReply: false, action: '', due: 0 };
  }

  // Cold sales and recruiting pitches are not "people who need you".
  if (/(quick question|following up|lead generation|book(ing)? (a|your) (call|demo)|marketing services|seo services|growth (agency|partner)|recruiting|candidate|partnership opportunity|scale your|more customers|i came across your|we help (companies|brands|founders)|cold email)/.test(hay) &&
      !/(re:|fwd:)/.test(subject)) {
    return { bucket: 'hidden', needsReply: false, action: '', due: 0 };
  }

  const question = /\?|\b(can you|could you|would you|will you|please|need your|let me know|what do you think|are you available|by (monday|tuesday|wednesday|thursday|friday|saturday|sunday)|deadline)\b/.test(hay);
  if (question || (isFinite(score) && score >= 70)) {
    return {
      bucket: 'now',
      needsReply: question,
      action: question ? 'Reply to this conversation' : '',
      due: 0,
    };
  }
  if (isFinite(score) && score < 35) return { bucket: 'hidden', needsReply: false, action: '', due: 0 };
  return { bucket: 'foryou', needsReply: false, action: '', due: 0 };
}

function bucketOf(c) {
  if (c.hidden) return 'hidden';
  const route = F.routes.get(lower(c.from_email));
  if (route) return route.bucket === 'muted' ? 'hidden' : route.bucket;
  if (c.bucket === 'muted') return 'hidden';
  if (BUCKETS.indexOf(c.bucket) !== -1) return c.bucket;
  return classifyLocal({
    from: { name: c.from_name, email: c.from_email },
    subject: c.subject,
    text: c.body_text || c.snippet,
    is_bulk: Number(c.is_bulk || 0) === 1,
    score: c.score,
  }).bucket;
}

function heroOf(msg) {
  try {
    const body = getMessageBody(msg);
    if (body.kind !== 'html' || !body.content) return '';
    const doc = new DOMParser().parseFromString(body.content, 'text/html');
    for (const img of Array.from(doc.querySelectorAll('img[src]'))) {
      const src = String(img.getAttribute('src') || '').trim();
      const w = Number(img.getAttribute('width') || 0);
      const h = Number(img.getAttribute('height') || 0);
      if ((w && w <= 2) || (h && h <= 2)) continue;
      if (!/^https?:\/\//i.test(src) && !/^data:image\//i.test(src)) continue;
      if (/track|pixel|open\.|beacon|spacer|transparent/i.test(src)) continue;
      return src;
    }
  } catch (e) { /* no hero */ }
  return '';
}

/* ---------------- loading and ranking ---------------- */

async function loadCards() {
  try {
    const rows = await fq('SELECT * FROM cards WHERE hidden = 0 ORDER BY date_ms DESC LIMIT 800');
    const muted = await fq('SELECT * FROM muted ORDER BY at DESC');
    const routeRows = await fq('SELECT * FROM routes ORDER BY at DESC');
    const aff = await fq('SELECT from_email, ' +
      "SUM(CASE WHEN kind = 'reply' THEN 3 WHEN kind = 'star' THEN 2 " +
      "WHEN kind IN ('open','read') THEN 1 WHEN kind = 'not_interested' THEN -3 ELSE 0 END) AS w " +
      'FROM events WHERE from_email IS NOT NULL GROUP BY from_email');
    F.muted = muted;
    F.routes = new Map(routeRows.map((r) => [lower(r.email), r]));
    F.affinity = new Map(aff.map((r) => [lower(r.from_email), Number(r.w || 0)]));
    F.cards = rows.map((r) => Object.assign({}, r, {
      read_progress: Number(r.read_progress || 0),
      display: displayScore(r),
    }));
    for (const c of F.cards) c.display = displayScore(c);
    F.followups = await fq('SELECT * FROM followups WHERE done = 0 ORDER BY due_at ASC, created_at DESC');
  } catch (e) {
    F.cards = [];
    F.followups = [];
  }
  updateCounts();
}

function displayScore(c) {
  let s = Number(c.score);
  if (!isFinite(s)) s = 45;
  s += clamp((F.affinity.get(lower(c.from_email)) || 0) * 1.5, -10, 10);
  if (!isUnread(c)) s -= READ_SINK;
  return s;
}

function updateCounts() {
  const now = F.cards.filter((c) => bucketOf(c) === 'now' && isUnread(c)).length +
    F.followups.filter((f) => f.due_at && Number(f.due_at) <= Date.now()).length;
  F.navCount = now;
}

function counts() {
  return {
    now: F.navCount,
    later: F.followups.filter((f) => f.kind === 'later').length,
    waiting: F.followups.filter((f) => f.kind === 'waiting').length,
  };
}

async function refreshFeed(opts) {
  const o = opts || {};
  if (F.busy) return;
  if (!hasRefresh) { renderFeed(); return; }
  if (!F.ready) await initDb();
  if (!F.ready) { renderFeed(); return; }
  F.busy = true;
  statusText('Checking for new mail…');
  try {
    const data = await gmailRequest('messages?maxResults=' + SCAN + '&labelIds=INBOX');
    const list = data.messages || [];
    const newest = new Map();
    for (const m of list) if (!newest.has(m.threadId)) newest.set(m.threadId, m);

    let unreadThreads = null;
    try {
      const u = await gmailRequest('messages?maxResults=' + SCAN + '&labelIds=INBOX&q=is%3Aunread');
      unreadThreads = new Set();
      for (const m of (u.messages || [])) if (m.threadId) unreadThreads.add(m.threadId);
    } catch (e) { /* stored flags remain */ }

    const cardRows = await fq('SELECT msg_id, thread_id, hidden, date_ms, ai_at, attempts, unread FROM cards');
    const cardByThread = new Map();
    for (const c of cardRows) if (!cardByThread.has(c.thread_id)) cardByThread.set(c.thread_id, c);
    if (unreadThreads) {
      for (const tid of newest.keys()) {
        const card = cardByThread.get(tid);
        if (!card) continue;
        const want = unreadThreads.has(tid) ? 1 : 0;
        const cur = card.unread == null ? null : Number(card.unread);
        if (cur !== want) {
          await fdb('UPDATE cards SET unread = ? WHERE thread_id = ?', [want, tid]).catch(() => 0);
        }
      }
    }

    const cardIds = new Set(cardRows.map((c) => c.msg_id));
    const rerank = new Set(cardRows
      .filter((c) => !c.ai_at && Number(c.attempts || 0) < 3)
      .map((c) => c.thread_id));
    const pending = [];
    for (const [tid, m] of newest) {
      const card = cardByThread.get(tid);
      if (!card) pending.push(m);
      else if (!card.hidden && (rerank.has(tid) || !cardIds.has(m.id))) pending.push(m);
    }
    pending.sort((a, b) => {
      const ra = rerank.has(a.threadId) ? 0 : 1;
      const rb = rerank.has(b.threadId) ? 0 : 1;
      return ra - rb;
    });
    const batch = pending.slice(0, BATCH);

    const stale = cardRows.filter((c) => !c.hidden && !newest.has(c.thread_id)).slice(0, 10);
    for (const c of stale) {
      if (!(await threadInInbox(c.thread_id))) {
        await fdb('DELETE FROM cards WHERE msg_id = ?', [c.msg_id]).catch(() => 0);
      }
    }

    if (batch.length) {
      statusText('Reading ' + batch.length + ' new message' + (batch.length === 1 ? '' : 's') + '…');
      const saved = await analyzeBatch(batch);
      if (saved) {
        statusText('Cmail sorted ' + saved + ' new message' + (saved === 1 ? '' : 's') + '.');
        F.statusTimer = setTimeout(() => statusText(''), 6000);
      }
    } else if (!o.silent) {
      statusText('');
    }
    await setPref('lastRun', Date.now());
    F.lastRun = Date.now();
  } catch (e) {
    statusText('Could not update: ' + (e && e.message ? e.message : e), true);
  } finally {
    F.busy = false;
    await loadCards();
    renderFeed();
    updateNav();
    const depth = o.depth || 0;
    if (o.chain && depth < 4) {
      const left = await fq('SELECT COUNT(*) AS n FROM cards WHERE ai_at IS NULL AND attempts < 3')
        .catch(() => [{ n: 0 }]);
      if (left[0] && Number(left[0].n) > 0) {
        refreshFeed({ silent: true, chain: true, depth: depth + 1, statusEl: o.statusEl });
      } else if (o.statusEl) {
        setElStatus(o.statusEl, 'Cmail is up to date.', 'ok');
      }
    } else if (o.statusEl) {
      setElStatus(o.statusEl, 'Cmail is up to date.', 'ok');
    }
  }
}

async function threadInInbox(threadId) {
  try {
    const rows = await fq('SELECT msg_id FROM cards WHERE thread_id = ? LIMIT 1', [threadId]);
    if (rows.length) return messageInInbox(rows[0].msg_id);
  } catch (e) { /* fall through */ }
  try {
    const t = await gmailRequest('threads/' + enc(threadId) + '?format=minimal');
    const msgs = t.messages || [];
    if (!msgs.length) return false;
    if (msgs.some((m) => (m.labelIds || []).indexOf('INBOX') !== -1)) return true;
    return !msgs.some((m) => Array.isArray(m.labelIds));
  } catch (e) {
    return !isMissingError(e);
  }
}

async function messageInInbox(msgId) {
  try {
    const m = await gmailRequest('messages/' + enc(msgId) + '?format=minimal');
    return (m.labelIds || []).indexOf('INBOX') !== -1;
  } catch (e) {
    return !isMissingError(e);
  }
}

function isMissingError(e) { return /not found|404/i.test(String((e && e.message) || e)); }

async function analyzeBatch(list) {
  const metas = (await Promise.all(list.map((m) =>
    gmailRequest('messages/' + enc(m.id) +
      '?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date' +
      '&metadataHeaders=Message-ID&metadataHeaders=Reply-To&metadataHeaders=List-Unsubscribe' +
      '&metadataHeaders=Precedence&metadataHeaders=Auto-Submitted').catch(() => null)
  ))).filter(Boolean);
  if (!metas.length) return 0;
  const mutedSet = new Set(F.muted.map((r) => lower(r.email)));
  const usable = metas.filter((m) => !mutedSet.has(lower(senderOf(m).email)));
  if (!usable.length) return 0;

  const fetchFull = async (id) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await gmailRequest('messages/' + enc(id) + '?format=full'); }
      catch (e) { await new Promise((r) => setTimeout(r, 300)); }
    }
    return null;
  };
  const bodies = await Promise.all(usable.map((m) => fetchFull(m.id)));
  const items = usable.map((m, i) => {
    const text = bodyTextOf(bodies[i], m.snippet || '').slice(0, TEXT_CAP);
    return {
      meta: m,
      text,
      isLong: text.length > SHORT,
      to: senderOf(m),
      payloadFor: bodies[i],
      isBulk: bulkOf(m),
      hero: heroOf(bodies[i]),
    };
  });

  const ranks = await rankWithModel(items);
  let saved = 0;
  for (const it of items) {
    try {
      await saveCard(it, ranks.get(it.meta.id) || null);
      saved++;
    } catch (e) { /* keep the rest of the batch */ }
  }
  return saved;
}

async function rankWithModel(items) {
  const out = new Map();
  let modelId = F.model;
  try {
    if (!modelId) modelId = await window.chatoss.chat.getDefaultModel();
    if (!window.chatoss.chat || !window.chatoss.chat.runTurn) throw new Error('no chat bridge');
    const prompt = await buildPrompt(items);
    const res = await window.chatoss.chat.runTurn({
      model: modelId || undefined,
      messages: [
        { role: 'system', content: 'You are the curator of a calm personal email app. Answer with raw JSON only.' },
        { role: 'user', content: prompt },
      ],
    });
    let parsed = null;
    try { parsed = window.CmailAI ? window.CmailAI.parseJson(res && res.content) : null; } catch (e) { parsed = null; }
    const list = parsed && (parsed.items || parsed.results || (Array.isArray(parsed) ? parsed : null));
    if (!list || !list.length) throw new Error('the model did not return usable JSON');
    for (const r of list) if (r && r.id != null) out.set(String(r.id), r);
  } catch (e) {
    statusText('AI sorting unavailable — using local rules.', true);
  }
  return out;
}

async function buildPrompt(items) {
  const engaged = await fq(
    'SELECT from_email, ' +
    "SUM(CASE WHEN kind = 'reply' THEN 1 ELSE 0 END) AS replies, " +
    "SUM(CASE WHEN kind = 'star' THEN 1 ELSE 0 END) AS stars, " +
    "SUM(CASE WHEN kind IN ('open','read') THEN 1 ELSE 0 END) AS opens " +
    'FROM events WHERE from_email IS NOT NULL GROUP BY from_email ' +
    'ORDER BY (replies * 4 + stars * 3 + opens) DESC LIMIT 10').catch(() => []);
  const recent = await fq(
    'SELECT subject, from_name FROM cards WHERE hidden = 0 ' +
    'AND (read_at IS NOT NULL OR replied_at IS NOT NULL) ' +
    'ORDER BY date_ms DESC LIMIT 8').catch(() => []);
  const routeRows = await fq('SELECT email, bucket FROM routes LIMIT 60').catch(() => []);

  const lines = [];
  lines.push('You sort a personal email app into four destinations. The user should never have to wade through noise.');
  lines.push('WHO: ' + ((typeof profile !== 'undefined' && profile && profile.emailAddress) || 'this Gmail account'));
  lines.push('WHAT THEY SAID THEY WANT: ' + (F.interests.trim() || '(infer from behavior)'));
  if (engaged.length) {
    lines.push('SENDERS THEY ENGAGE WITH: ' + engaged.map((r) =>
      r.from_email + ' (' + r.replies + ' replies, ' + r.stars + ' stars, ' + r.opens + ' opens)').join('; '));
  }
  if (recent.length) {
    lines.push('RECENTLY ENGAGED WITH: ' + recent.map((r) =>
      '"' + String(r.subject || '').slice(0, 70) + '"' + (r.from_name ? ' from ' + r.from_name : '')).join('; '));
  }
  if (routeRows.length) {
    lines.push('USER ROUTING RULES (always copy these for matching senders): ' +
      routeRows.map((r) => r.email + '=' + r.bucket).join('; '));
  }
  lines.push('');
  lines.push('DESTINATIONS:');
  lines.push('- now: a real person or organization needs the user to read, answer, decide or act. Direct personal mail belongs here even when no question mark is present.');
  lines.push('- foryou: newsletters, essays, community news and genuinely interesting updates the user may enjoy reading. Not cold pitches.');
  lines.push('- trail: receipts, orders, deliveries, tickets, invoices, security codes, account notices and automated records worth keeping but not reading for pleasure.');
  lines.push('- hidden: promotions, cold outreach, irrelevant notifications, expired events and anything the user would likely be relieved not to see.');
  lines.push('If a sender has a user routing rule, use it. Be selective: a small good feed is better than a complete noisy one.');
  lines.push('');
  lines.push('EMAILS:');
  lines.push(JSON.stringify(items.map((it) => ({
    id: it.meta.id,
    from: (it.to.name || '') + (it.to.email ? ' <' + it.to.email + '>' : ''),
    subject: getHeader(it.meta.payload, 'Subject'),
    date: getHeader(it.meta.payload, 'Date'),
    bulk: !!it.isBulk,
    needs_summary: it.isLong,
    text: it.text.slice(0, PROMPT_TEXT),
  }))));
  lines.push('');
  lines.push('Reply with ONLY this JSON shape:');
  lines.push('{"items":[{"id":"same id","bucket":"now|foryou|trail|hidden","score":0-100,' +
    '"needs_reply":true|false,"action":"short concrete action, or empty",' +
    '"due":"YYYY-MM-DD only when explicitly stated, else empty",' +
    '"topic":"2-4 words","reason":"under 12 words: why this belongs there",' +
    '"summary":"1-3 plain sentences only when needs_summary is true; otherwise empty"}]}');
  lines.push('Rules: score 80-100 means genuinely glad to see it. 0-49 is noise. Never invent a due date.');
  return lines.join('\n');
}

function validBucket(b) { return BUCKETS.indexOf(String(b || '')) !== -1 ? String(b) : ''; }

async function saveCard(it, rank) {
  const meta = it.meta;
  const from = it.to;
  const subject = getHeader(meta.payload, 'Subject') || '(no subject)';
  const score = rank && isFinite(Number(rank.score)) ? clamp(Number(rank.score), 0, 100) : heuristicScore(it);
  const local = classifyLocal({
    from,
    subject,
    text: it.text,
    isBulk: it.isBulk,
    score,
  });
  const route = F.routes.get(lower(from.email));
  let bucket = route ? (route.bucket === 'muted' ? 'hidden' : route.bucket) :
    (rank && validBucket(rank.bucket) ? validBucket(rank.bucket) : local.bucket);
  // The model can call something interesting, but a very low score is still
  // treated as noise — a feed should be selective.
  if (!route && bucket === 'foryou' && score < 40) bucket = 'hidden';
  const dueText = rank && /^\d{4}-\d{2}-\d{2}$/.test(String(rank.due || '')) ? String(rank.due) : '';
  const dueAt = dueText ? new Date(dueText + 'T12:00:00').getTime() : 0;
  const needsReply = rank && rank.needs_reply != null ? (rank.needs_reply === true ? 1 : 0) :
    (local.needsReply ? 1 : 0);
  const action = rank ? plain(rank.action, 180) : local.action;

  const oldRows = await fq('SELECT starred, read_at, replied_at, unread, hidden, read_progress, attempts ' +
    'FROM cards WHERE msg_id = ?', [meta.id]);
  let old = oldRows[0] || null;
  if (!old) {
    const threadRows = await fq('SELECT starred, read_at, replied_at, unread, hidden, read_progress, attempts ' +
      'FROM cards WHERE thread_id = ? ORDER BY date_ms DESC LIMIT 1', [meta.threadId || meta.id]);
    old = threadRows[0] || null;
  }
  const keep = old || {};
  const unread = Array.isArray(meta.labelIds)
    ? (meta.labelIds.indexOf('UNREAD') !== -1 ? 1 : 0)
    : (keep.unread == null ? null : Number(keep.unread));
  const attempts = Number(keep.attempts || 0) + 1;

  await fdb('DELETE FROM cards WHERE msg_id = ?', [meta.id]);
  await fdb('INSERT INTO cards (msg_id, thread_id, from_name, from_email, subject, snippet, ' +
    'date_ms, is_long, summary, body_text, score, topic, reason, starred, read_at, replied_at, ' +
    'unread, hidden, ai_at, attempts, rfc_message_id, reply_to, bucket, action_text, due_at, ' +
    'hero_url, is_bulk, needs_reply, read_progress) ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [meta.id, meta.threadId || meta.id, from.name, from.email, subject, meta.snippet || '',
      Number(meta.internalDate || 0), it.isLong ? 1 : 0,
      rank ? plain(rank.summary, 700) : '', it.text ? it.text.slice(0, TEXT_CAP) : (meta.snippet || ''),
      score, rank ? plain(rank.topic, 40) : '', rank ? plain(rank.reason, 140) : '',
      keep.starred || 0, keep.read_at || null, keep.replied_at || null, unread,
      keep.hidden ? 1 : 0, rank ? Date.now() : null, attempts,
      getHeader(meta.payload, 'Message-ID') || null, getHeader(meta.payload, 'Reply-To') || null,
      bucket, action || local.action || '', dueAt || null,
      it.hero || '', it.isBulk ? 1 : 0, needsReply, Number(keep.read_progress || 0)]);
  if (rank) {
    await fdb('DELETE FROM cards WHERE thread_id = ? AND msg_id <> ?', [meta.threadId || meta.id, meta.id]);
  }
}

function heuristicScore(it) {
  let score = 40;
  const hay = (it.meta.snippet || '') + ' ' + it.text;
  const words = F.interests.toLowerCase().split(/[^a-z0-9@.]{3,}/)
    .map((w) => w.trim()).filter((w) => w.length > 3);
  const lowerHay = hay.toLowerCase();
  for (const w of words) if (lowerHay.indexOf(w) !== -1) score += 8;
  score += clamp((F.affinity.get(lower(it.to.email)) || 0) * 3, -15, 15);
  if (it.isBulk) score -= 4;
  return clamp(score, 5, 95);
}

/* ---------------- stable, finite feed ordering ---------------- */

function orderKey() {
  return F.mode === 'foryou' ? 'foryou:' + F.lens : F.mode;
}

function sortedForMode() {
  const now = Date.now();
  if (F.mode === 'now') {
    return F.cards.filter((c) => bucketOf(c) === 'now' &&
      (isUnread(c) || now - Number(c.date_ms || 0) < 21 * DAY))
      .sort((a, b) => {
        const an = Number(a.needs_reply || 0) + (isUnread(a) ? 1 : 0);
        const bn = Number(b.needs_reply || 0) + (isUnread(b) ? 1 : 0);
        return (bn - an) || (Number(b.date_ms || 0) - Number(a.date_ms || 0));
      });
  }
  if (F.mode === 'trail') {
    return F.cards.filter((c) => bucketOf(c) === 'trail' &&
      (c.starred || now - Number(c.date_ms || 0) < 180 * DAY))
      .sort((a, b) => Number(b.date_ms || 0) - Number(a.date_ms || 0));
  }
  if (F.mode === 'foryou' && F.lens === 'saved') {
    return F.cards.filter((c) => c.starred && bucketOf(c) !== 'hidden')
      .sort((a, b) => Number(b.date_ms || 0) - Number(a.date_ms || 0));
  }
  if (F.mode === 'foryou' && F.lens === 'continue') {
    return F.cards.filter((c) => bucketOf(c) === 'foryou' && c.is_long &&
      Number(c.read_progress || 0) > 0 && Number(c.read_progress || 0) < 1)
      .sort((a, b) => Number(b.date_ms || 0) - Number(a.date_ms || 0));
  }
  return F.cards.filter((c) => bucketOf(c) === 'foryou' &&
    (c.starred || Number(c.read_progress || 0) > 0 || now - Number(c.date_ms || 0) < 60 * DAY))
    .sort((a, b) => {
      const an = Number(a.date_ms || 0) > F.lastSeen ? 1 : 0;
      const bn = Number(b.date_ms || 0) > F.lastSeen ? 1 : 0;
      return (bn - an) || ((b.display || 0) - (a.display || 0)) ||
        (Number(b.date_ms || 0) - Number(a.date_ms || 0));
    });
}

/* Existing cards never move when a refresh lands. New cards wait behind a
   "N new posts" pill until the reader asks for them. */
function stableOrder(key, sorted) {
  const ids = sorted.map((c) => c.msg_id);
  if (!F.orders[key] || !F.orders[key].length) {
    F.orders[key] = ids.slice();
    F.pending[key] = [];
    return sorted;
  }
  const byId = new Map(sorted.map((c) => [c.msg_id, c]));
  const old = F.orders[key].filter((id) => byId.has(id));
  const oldSet = new Set(old);
  const missing = ids.filter((id) => !oldSet.has(id));
  if (missing.length) F.pending[key] = Array.from(new Set((F.pending[key] || []).concat(missing)));
  const pendingSet = new Set(F.pending[key] || []);
  F.orders[key] = old.concat(ids.filter((id) => !oldSet.has(id) && !pendingSet.has(id)));
  return F.orders[key].map((id) => byId.get(id)).filter(Boolean);
}

function mergePending() {
  const key = orderKey();
  const pending = F.pending[key] || [];
  if (!pending.length) return;
  const visible = sortedForMode();
  const byId = new Map(visible.map((c) => [c.msg_id, c]));
  const first = pending.map((id) => byId.get(id)).filter(Boolean);
  F.orders[key] = first.concat(F.orders[key] || []);
  F.pending[key] = [];
  F.limit = 20;
  renderFeed(true);
  const scroller = $id('feed-scroll');
  if (scroller) scroller.scrollTop = 0;
}

function groupFor(c) {
  if (F.mode === 'foryou' && F.lens === 'foryou') {
    return Number(c.date_ms || 0) > F.lastSeen ? 'New since your last visit' : 'Earlier for you';
  }
  if (F.mode === 'foryou' && F.lens === 'saved') return 'Saved for later';
  if (F.mode === 'foryou' && F.lens === 'continue') return 'Pick up where you left off';
  if (F.mode === 'now') {
    return (Number(c.needs_reply || 0) || isUnread(c)) ? 'Needs your attention' : 'Recent conversations';
  }
  if (F.mode === 'trail') {
    return Date.now() - Number(c.date_ms || 0) < 7 * DAY ? 'This week' : 'Earlier records';
  }
  return '';
}

/* ---------------- safe rich email ---------------- */

const ALLOWED_TAGS = new Set(['P','DIV','SPAN','BR','A','UL','OL','LI','H1','H2','H3','H4','H5','H6',
  'BLOCKQUOTE','IMG','STRONG','EM','B','I','U','S','TABLE','TBODY','THEAD','TFOOT','TR','TD','TH',
  'FIGURE','FIGCAPTION','SECTION','ARTICLE','HEADER','FOOTER','HR','CENTER','FONT','SMALL','BIG','SUB','SUP','DL','DT','DD']);
const DROP_TAGS = new Set(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED','FORM','INPUT','BUTTON','TEXTAREA',
  'SELECT','OPTION','LINK','META','BASE','SVG','MATH','VIDEO','AUDIO','SOURCE','TRACK','CANVAS','NOSCRIPT','TEMPLATE']);

function sanitizeEmailHtml(raw, allowImages) {
  const doc = new DOMParser().parseFromString(String(raw || ''), 'text/html');
  let blockedImages = 0;
  let imageCount = 0;
  const cleanNode = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) { child.remove(); continue; }
      const tag = child.tagName;
      if (DROP_TAGS.has(tag)) { child.remove(); continue; }
      if (!ALLOWED_TAGS.has(tag)) {
        cleanNode(child);
        const frag = doc.createDocumentFragment();
        while (child.firstChild) frag.appendChild(child.firstChild);
        child.replaceWith(frag);
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const value = String(attr.value || '');
        if (tag === 'A' && name === 'href') {
          if (/^(https?:|mailto:)/i.test(value)) {
            child.setAttribute('data-url', value);
            child.setAttribute('role', 'link');
            child.setAttribute('tabindex', '0');
          }
          child.removeAttribute(attr.name);
        } else if (tag === 'IMG' && name === 'src') {
          const w = Number(child.getAttribute('width') || 0);
          const h = Number(child.getAttribute('height') || 0);
          const tracking = /track|pixel|open\.|beacon|spacer|transparent/i.test(value);
          if (!allowImages || imageCount >= 10 || (w && w <= 2) || (h && h <= 2) || tracking) {
            if (!tracking) blockedImages++;
            child.remove();
            break;
          } else if (/^(https?:\/\/|data:image\/)/i.test(value)) {
            imageCount++;
            child.setAttribute('loading', 'lazy');
            child.setAttribute('referrerpolicy', 'no-referrer');
            child.setAttribute('alt', child.getAttribute('alt') || '');
          } else {
            child.remove();
            break;
          }
        } else if (!['alt', 'title', 'width', 'height', 'colspan', 'rowspan'].includes(name)) {
          child.removeAttribute(attr.name);
        }
      }
      if (child.parentNode) cleanNode(child);
    }
  };
  cleanNode(doc.body);
  return { html: doc.body.innerHTML, blockedImages };
}

async function openMailLink(url) {
  if (!url) return;
  if (/^mailto:/i.test(url)) {
    try { await window.chatoss.openExternal.open(url); return; } catch (e) { /* copy below */ }
  } else {
    try { await window.chatoss.openExternal.open(url); return; } catch (e) { /* not allowlisted */ }
  }
  try {
    await window.chatoss.clipboard.writeText(url);
    showToast('Link copied — paste it in your browser');
  } catch (e) {
    showToast('Could not open that link', true);
  }
}

/* ---------------- rendering ---------------- */

function modeTitle(mode) {
  return ({ foryou: 'For you', now: 'Now', trail: 'Paper Trail', later: 'Reply later', waiting: 'Waiting for' })[mode] || 'For you';
}

function emptyCopy(mode) {
  if (mode === 'now') return ['mailOpen', 'Nothing needs you', 'No conversations or due follow-ups right now. That is a good place to stop.'];
  if (mode === 'trail') return ['receipt', 'No records yet', 'Receipts, deliveries, tickets and automated notices will collect here.'];
  if (mode === 'later') return ['clock', 'Nothing set aside', 'Use Reply later on a conversation you want to come back to.'];
  if (mode === 'waiting') return ['bell', 'Nothing to wait on', 'When you ask someone a question, Cmail can keep track of their reply.'];
  if (F.lens === 'saved') return ['star', 'Nothing saved', 'Save a newsletter or conversation and it will stay here.'];
  if (F.lens === 'continue') return ['mailOpen', 'Nothing in progress', 'Long reads you open will be waiting here until you finish them.'];
  return ['sparkle', 'Nothing new right now', 'Cmail is being selective. Check back later, or refresh to look again.'];
}

function renderFeed(force) {
  const grid = $id('feed-grid');
  const onboard = $id('feed-onboard');
  if (!grid) return;
  const title = $id('feed-title-text');
  if (title) title.textContent = modeTitle(F.mode);
  const tabs = $id('feed-tabs');
  if (tabs) {
    tabs.hidden = F.mode !== 'foryou';
    tabs.querySelectorAll('[data-lens]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.lens === F.lens);
      b.setAttribute('aria-pressed', b.dataset.lens === F.lens ? 'true' : 'false');
    });
  }
  grid.className = 'cm-feed-grid cm-stream mode-' + F.mode;

  if (F.dbError) {
    if (onboard) onboard.hidden = true;
    setSub('');
    grid.innerHTML = '';
    grid.appendChild(emptyState('spam', 'Could not open Cmail’s data', F.dbError));
    $id('feed-end').hidden = true;
    updateNewPill();
    return;
  }
  if (!F.ready) {
    if (onboard) onboard.hidden = true;
    setSub('Loading…');
    updateNewPill();
    return;
  }
  if (!hasRefresh) {
    if (onboard) onboard.hidden = true;
    setSub('');
    grid.innerHTML = '';
    grid.appendChild(connectEmptyState());
    $id('feed-end').hidden = true;
    updateNewPill();
    return;
  }

  // Onboarding belongs to the first-run For you experience only.
  const showOnboard = F.mode === 'foryou' && F.lens === 'foryou' && (!F.seeded || F.setupPending);
  if (onboard) onboard.hidden = !showOnboard;
  if (showOnboard) renderOnboard();

  if (F.mode === 'later' || F.mode === 'waiting') {
    renderFollowups();
    return;
  }

  const sorted = sortedForMode();
  const key = orderKey();
  const ordered = stableOrder(key, sorted);
  const total = ordered.length;
  const shown = ordered.slice(0, F.limit);
  const unreadNow = F.cards.filter((c) => bucketOf(c) === 'now' && isUnread(c)).length;
  const due = F.followups.filter((f) => f.due_at && Number(f.due_at) <= Date.now()).length;
  if (F.mode === 'now') {
    setSub(unreadNow || due
      ? (unreadNow ? unreadNow + (unreadNow === 1 ? ' conversation needs you' : ' conversations need you') : 'Nothing urgent') +
        (due ? ' · ' + due + (due === 1 ? ' follow-up due' : ' follow-ups due') : '')
      : 'You’re clear');
  } else if (F.mode === 'trail') {
    const recent = sorted.filter((c) => Date.now() - Number(c.date_ms || 0) < 7 * DAY).length;
    setSub(total ? recent + ' this week · ' + total + ' recent records' : '');
  } else if (F.lens === 'saved') {
    setSub(total ? total + ' saved' : '');
  } else if (F.lens === 'continue') {
    setSub(total ? total + ' to finish' : '');
  } else {
    const fresh = sorted.filter((c) => Number(c.date_ms || 0) > F.lastSeen).length;
    const minutes = Math.max(1, Math.round(shown.reduce((n, c) =>
      n + Math.min(8, Math.max(1, String(c.body_text || c.summary || c.snippet || '').length / 1100)), 0)));
    setSub(total
      ? (fresh ? fresh + ' new · ' : '') + shown.length + (shown.length === 1 ? ' post' : ' posts') +
        (shown.length ? ' · about ' + minutes + ' min' : '')
      : 'Nothing new right now');
  }

  const sig = [F.mode, F.lens, F.limit, F.lastSeen, F.briefVersion,
    shown.map((c) => [c.msg_id, isUnread(c) ? 1 : 0, c.starred ? 1 : 0, c.bucket || '',
      F.expanded.has(c.msg_id) ? 1 : 0, Number(c.read_progress || 0),
      c.reason || '', c.summary || ''].join('~')).join('|'), total].join('||');
  if (!force && sig === F.renderSig && grid.children.length) {
    updateNewPill();
    return;
  }
  F.renderSig = sig;

  const scroller = $id('feed-scroll');
  if (scroller) F.scroll.top = scroller.scrollTop;
  grid.innerHTML = '';
  F.domIds = new Set();

  if (F.mode === 'now') grid.appendChild(buildNowBrief());

  if (!ordered.length && !showOnboard && !F.busy) {
    const copy = emptyCopy(F.mode);
    grid.appendChild(emptyState(copy[0], copy[1], copy[2]));
  }

  const frag = document.createDocumentFragment();
  let lastGroup = '';
  for (const c of shown) {
    const group = groupFor(c);
    if (group && group !== lastGroup) {
      const h = document.createElement('div');
      h.className = 'cm-feed-section';
      h.textContent = group;
      frag.appendChild(h);
      lastGroup = group;
    }
    frag.appendChild(buildCard(c));
    F.domIds.add(c.msg_id);
  }
  grid.appendChild(frag);

  const end = $id('feed-end');
  if (total > F.limit) {
    end.hidden = false;
    end.innerHTML = '<button type="button" class="btn btn-ghost" id="feed-more">Show more</button>';
    const more = $id('feed-more');
    more.onclick = () => { F.limit += 15; renderFeed(true); };
    observeMore(more);
  } else if (total && F.mode === 'foryou' && F.lens === 'foryou') {
    end.hidden = false;
    end.innerHTML = '<div class="cm-caught-up"><span class="cm-caught-icon">' + svgIcon('check') + '</span>' +
      '<div><strong>You’re all caught up</strong><span>' + total + ' posts · about ' +
      Math.max(1, Math.round(shown.reduce((n, c) => n + Math.min(8, Math.max(1,
        String(c.body_text || c.summary || c.snippet || '').length / 1100)), 0))) +
      ' min of reading</span></div></div>';
  } else if (total && F.mode === 'now') {
    end.hidden = false;
    end.innerHTML = '<div class="cm-caught-up"><span class="cm-caught-icon">' + svgIcon('check') + '</span>' +
      '<div><strong>That’s everything</strong><span>Nothing else needs your attention.</span></div></div>';
  } else {
    end.hidden = true;
    end.innerHTML = '';
  }
  if (scroller) requestAnimationFrame(() => { scroller.scrollTop = F.scroll.top; });
  if (F.focusedId) {
    const focusEl = grid.querySelector('.cm-card[data-id="' + F.focusedId + '"]');
    if (focusEl) focusEl.classList.add('is-focused');
  }
  updateNewPill();
}

function observeMore(el) {
  if (!('IntersectionObserver' in window) || !el) return;
  if (F.moreObserver) F.moreObserver.disconnect();
  F.moreObserver = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    F.moreObserver.disconnect();
    F.limit += 15;
    renderFeed(true);
  }, { root: $id('feed-scroll'), rootMargin: '300px' });
  F.moreObserver.observe(el);
}

function updateNewPill() {
  const btn = $id('feed-new');
  if (!btn) return;
  const n = (F.pending[orderKey()] || []).length;
  btn.hidden = !n || !F.active;
  btn.textContent = n ? n + ' new ' + (n === 1 ? 'post' : 'posts') + ' · Show me' : '';
}

function renderOnboard() {
  const intro = $id('feed-onboard-intro');
  const setup = $id('feed-sender-setup');
  const status = $id('feed-onboard-status');
  if (!intro || !setup) return;
  intro.hidden = F.setupPending;
  setup.hidden = !F.setupPending;
  if (!F.setupPending) return;
  const bySender = new Map();
  for (const c of F.cards) {
    const email = lower(c.from_email);
    if (!email || email === lower(typeof profile !== 'undefined' && profile ? profile.emailAddress : '')) continue;
    if (!bySender.has(email)) bySender.set(email, { email, name: c.from_name || email, cards: [] });
    bySender.get(email).cards.push(c);
  }
  const senders = Array.from(bySender.values())
    .sort((a, b) => b.cards.length - a.cards.length)
    .slice(0, 8);
  const sig = senders.map((s) => s.email + ':' + bucketOf(s.cards[0])).join('|');
  if (sig === F.setupSig && $id('feed-sender-rows').children.length) return;
  F.setupSig = sig;
  const wrap = $id('feed-sender-rows');
  wrap.innerHTML = '';
  if (!senders.length) {
    wrap.innerHTML = '<div class="faint">Cmail is still reading your newest mail. You can finish setup later.</div>';
    return;
  }
  for (const s of senders) {
    const row = document.createElement('div');
    row.className = 'cm-sender-row';
    row._sender = s;
    const who = document.createElement('div');
    who.className = 'cm-sender-who';
    const avatar = buildAvatar(s.cards[0]);
    const meta = document.createElement('div');
    meta.className = 'cm-sender-meta';
    const name = document.createElement('span');
    name.className = 'truncate';
    name.textContent = s.name;
    const email = document.createElement('span');
    email.className = 'faint truncate';
    email.textContent = s.email;
    meta.appendChild(name);
    meta.appendChild(email);
    who.appendChild(avatar);
    who.appendChild(meta);
    const select = document.createElement('select');
    select.className = 'select cm-sender-select';
    for (const b of ['now', 'foryou', 'trail', 'muted']) {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = bucketName(b);
      select.appendChild(opt);
    }
    const current = F.routes.get(s.email);
    select.value = current ? current.bucket : bucketOf(s.cards[0]);
    row.appendChild(who);
    row.appendChild(select);
    wrap.appendChild(row);
  }
  if (status) status.textContent = '';
}

function buildNowBrief() {
  const wrap = document.createElement('section');
  wrap.className = 'cm-brief';
  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const nowCards = sortedForMode();
  const due = F.followups.filter((f) => f.due_at && Number(f.due_at) <= Date.now());
  const sig = nowCards.slice(0, 10).map((c) => c.msg_id).join(',') + '|' +
    due.map((f) => f.id).join(',') + '|' + F.briefSig;
  const cached = F.brief && F.brief.sig === sig ? F.brief : null;
  const head = document.createElement('div');
  head.className = 'cm-brief-greeting';
  head.textContent = greeting;
  wrap.appendChild(head);
  const p = document.createElement('p');
  p.className = 'cm-brief-text';
  p.textContent = cached && cached.summary
    ? cached.summary
    : (nowCards.length || due.length
      ? (nowCards.length ? nowCards.length + (nowCards.length === 1 ? ' conversation needs you' : ' conversations need you') : 'Nothing urgent') +
        (due.length ? ' · ' + due.length + (due.length === 1 ? ' follow-up due' : ' follow-ups due') : '') + '.'
      : 'Your inbox is quiet. Nothing here needs a reply.');
  wrap.appendChild(p);

  const highlights = cached && cached.highlights ? cached.highlights : [];
  if (highlights.length) {
    const list = document.createElement('div');
    list.className = 'cm-brief-list';
    for (const h of highlights) {
      const card = F.cards.find((c) => c.msg_id === h.id);
      if (!card) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cm-brief-item';
      const note = document.createElement('span');
      note.className = 'cm-brief-note';
      note.textContent = h.note;
      const subject = document.createElement('span');
      subject.className = 'cm-brief-subject truncate';
      subject.textContent = (card.from_name || card.from_email) + ' · ' + card.subject;
      b.appendChild(note);
      b.appendChild(subject);
      b.onclick = () => openConversation(card);
      list.appendChild(b);
    }
    if (list.children.length) wrap.appendChild(list);
  }
  if (due.length) {
    const row = document.createElement('div');
    row.className = 'cm-brief-due';
    for (const f of due.slice(0, 2)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = (f.kind === 'waiting' ? 'Waiting on ' : 'Set aside: ') + (f.sender || f.subject);
      b.onclick = () => openFollowup(f);
      row.appendChild(b);
    }
    wrap.appendChild(row);
  }
  const ask = document.createElement('button');
  ask.type = 'button';
  ask.className = 'cm-brief-ask';
  ask.innerHTML = '<span data-icon="sparkle"></span> Ask Cmail about your inbox';
  paintIcons(ask);
  ask.onclick = () => { if (typeof openAsk === 'function') openAsk(); };
  wrap.appendChild(ask);

  if (!cached && window.CmailAI && (nowCards.length || due.length) && !F.briefLoading) {
    ensureBrief(nowCards.slice(0, 10), due, sig);
  }
  return wrap;
}

async function ensureBrief(cards, due, sig) {
  F.briefLoading = true;
  try {
    const items = cards.concat(due.map((f) => ({
      msg_id: 'followup-' + f.id,
      from_name: f.sender,
      subject: f.subject,
      action_text: f.kind === 'waiting' ? 'Waiting for a reply' : 'Set aside for later',
      date_ms: f.date_ms,
    })));
    const result = await window.CmailAI.brief(items);
    F.brief = { sig, summary: result.summary, highlights: result.highlights || [] };
    await setPref('briefCache', JSON.stringify(F.brief));
    F.briefVersion++;
  } catch (e) {
    F.brief = { sig, summary: '', highlights: [] };
  } finally {
    F.briefLoading = false;
    if (F.active && F.mode === 'now') renderFeed(true);
  }
}

/* ---------------- card rendering ---------------- */

function buildAvatar(c) {
  const avatar = document.createElement('span');
  avatar.className = 'cm-card-av';
  const initial = document.createElement('span');
  initial.className = 'cm-card-initial';
  initial.textContent = avatarInitial(c.from_name, c.from_email);
  avatar.appendChild(initial);
  const domain = domainOf(c.from_email);
  if (domain && F.favicons) {
    const img = document.createElement('img');
    img.className = 'cm-card-fav';
    img.alt = '';
    img.onload = () => avatar.classList.add('has-fav');
    img.src = 'https://www.google.com/s2/favicons?domain=' + enc(domain) + '&sz=64';
    avatar.appendChild(img);
  }
  return avatar;
}

function buildCard(c) {
  const mode = F.mode;
  const long = !!c.is_long;
  const expanded = F.expanded.has(c.msg_id);
  const summaryMode = long && !expanded && mode !== 'now';
  const el = document.createElement('article');
  el.className = 'cm-card mode-' + mode + (isUnread(c) ? ' is-unread' : ' is-read') +
    (expanded ? ' is-expanded' : '') + (F.focusedId === c.msg_id ? ' is-focused' : '');
  el.dataset.id = c.msg_id;
  el.tabIndex = 0;

  const head = document.createElement('div');
  head.className = 'cm-card-head';
  head.appendChild(buildAvatar(c));
  const who = document.createElement('span');
  who.className = 'cm-card-who';
  const name = document.createElement('span');
  name.className = 'cm-card-name truncate';
  name.textContent = c.from_name || c.from_email || '(no sender)';
  const meta = document.createElement('span');
  meta.className = 'cm-card-meta truncate';
  const metaBits = [];
  if (mode === 'trail') metaBits.push('Paper Trail');
  else if (c.topic) metaBits.push(c.topic);
  metaBits.push(timeAgo(c.date_ms));
  meta.textContent = metaBits.join(' · ');
  who.appendChild(name);
  who.appendChild(meta);
  head.appendChild(who);
  if (isUnread(c)) {
    const dot = document.createElement('span');
    dot.className = 'cm-card-dot';
    dot.title = 'Unread';
    head.appendChild(dot);
  }
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'cm-icon-btn cm-icon-btn-sm cm-card-more-btn';
  more.title = 'More';
  more.setAttribute('aria-label', 'More actions');
  more.innerHTML = svgIcon('more');
  head.appendChild(more);
  el.appendChild(head);

  const menu = buildCardMenu(c);
  el.appendChild(menu);
  more.onclick = (e) => {
    e.stopPropagation();
    document.querySelectorAll('.cm-card-menu').forEach((m) => { if (m !== menu) m.hidden = true; });
    menu.hidden = !menu.hidden;
  };

  const subject = document.createElement('h3');
  subject.className = 'cm-card-subject';
  subject.textContent = c.subject || '(no subject)';
  if (mode === 'now') subject.onclick = () => openConversation(c);
  el.appendChild(subject);

  if (c.reason && mode === 'foryou') {
    const why = document.createElement('div');
    why.className = 'cm-card-why';
    why.textContent = c.reason;
    el.appendChild(why);
  }

  if (mode === 'foryou' && F.images && c.hero_url && !expanded) {
    const hero = document.createElement('img');
    hero.className = 'cm-card-hero';
    hero.loading = 'lazy';
    hero.referrerPolicy = 'no-referrer';
    hero.alt = '';
    hero.src = c.hero_url;
    hero.onerror = () => hero.remove();
    el.appendChild(hero);
  }

  const bodyEl = document.createElement('div');
  bodyEl.className = 'cm-card-body';
  el.appendChild(bodyEl);

  const paintBody = () => {
    bodyEl.textContent = '';
    bodyEl.classList.toggle('is-text', !summaryMode);
    bodyEl.classList.toggle('is-summary', summaryMode);
    if (summaryMode) {
      bodyEl.textContent = c.summary || c.snippet || '(This message has no text.)';
      return;
    }
    if (mode === 'now') {
      bodyEl.textContent = c.snippet || c.summary || '';
      return;
    }
    const rich = F.rich.get(c.msg_id);
    if (rich && F.richEnabled && !F.textMode.has(c.msg_id)) {
      if (!F.images && rich.blockedImages && !F.sessionImages.has(c.msg_id)) {
        const note = document.createElement('div');
        note.className = 'cm-image-note';
        const label = document.createElement('span');
        label.textContent = 'Images are hidden for privacy.';
        const show = document.createElement('button');
        show.type = 'button';
        show.className = 'btn btn-sm';
        show.textContent = 'Show images';
        show.onclick = (e) => {
          e.stopPropagation();
          F.sessionImages.add(c.msg_id);
          const raw = F.rawHtml.get(c.msg_id);
          if (raw) {
            F.rich.set(c.msg_id, sanitizeEmailHtml(raw, true));
            paintBody();
          }
        };
        note.appendChild(label);
        note.appendChild(show);
        bodyEl.appendChild(note);
      }
      const richEl = document.createElement('div');
      richEl.className = 'cm-rich';
      richEl.innerHTML = rich.html || '<p>(This message has no text.)</p>';
      richEl.addEventListener('click', (e) => {
        const a = e.target.closest('a[data-url]');
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        openMailLink(a.dataset.url);
      });
      richEl.addEventListener('keydown', (e) => {
        const a = e.target.closest('a[data-url]');
        if (a && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          openMailLink(a.dataset.url);
        }
      });
      bodyEl.appendChild(richEl);
    } else {
      const blocks = blocksFor(c);
      if (blocks.length) paintBlocks(bodyEl, blocks, c.msg_id);
      else bodyEl.textContent = '(This message has no text.)';
    }
  };
  paintBody();

  if (expanded && long) {
    const done = document.createElement('button');
    done.type = 'button';
    done.className = 'cm-read-done';
    done.textContent = Number(c.read_progress || 0) >= 1 ? 'Finished ✓' : 'Mark as finished';
    done.onclick = (e) => {
      e.stopPropagation();
      c.read_progress = 1;
      fdb('UPDATE cards SET read_progress = 1 WHERE msg_id = ?', [c.msg_id]).catch(() => 0);
      done.textContent = 'Finished ✓';
      showToast('Nice — marked as finished');
    };
    el.appendChild(done);
  }

  const foot = document.createElement('div');
  foot.className = 'cm-card-foot';
  const addBtn = (label, icon, cls, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cm-card-btn' + (cls ? ' ' + cls : '');
    if (icon) b.insertAdjacentHTML('afterbegin', svgIcon(icon));
    const span = document.createElement('span');
    span.textContent = label;
    b.appendChild(span);
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    foot.appendChild(b);
    return b;
  };

  if (mode === 'now') {
    addBtn('Reply', 'reply', 'is-primary', () => replyToCard(c));
    addBtn('Later', 'clock', '', () => addFollowupFromCard(c, 'later'));
    addBtn('Open', 'openIn', '', () => openConversation(c));
  } else if (mode === 'trail') {
    const action = trailAction(c);
    addBtn(action.label, action.icon, 'is-primary', () => action.run(c));
    addBtn('Open', 'openIn', '', () => openConversation(c));
  } else {
    if (long) {
      addBtn(summaryMode ? 'Read' : 'Show less', 'mailOpen', 'is-primary', () => toggleExpand(c, el));
    } else {
      addBtn('Open', 'openIn', 'is-primary', () => openConversation(c));
    }
    if (F.rich.has(c.msg_id) && expanded) {
      addBtn(F.textMode.has(c.msg_id) ? 'Rich view' : 'Text view', 'mail', '', () => {
        if (F.textMode.has(c.msg_id)) F.textMode.delete(c.msg_id);
        else F.textMode.add(c.msg_id);
        renderFeed(true);
      });
    }
  }
  const spacer = document.createElement('span');
  spacer.className = 'spacer';
  foot.appendChild(spacer);
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'cm-icon-btn cm-icon-btn-sm cm-card-star' + (c.starred ? ' is-starred' : '');
  save.title = c.starred ? 'Remove from Saved' : 'Save';
  save.setAttribute('aria-label', save.title);
  save.innerHTML = svgIcon(c.starred ? 'starFilled' : 'star');
  save.onclick = (e) => { e.stopPropagation(); starCard(c, el); };
  foot.appendChild(save);
  el.appendChild(foot);

  el.addEventListener('focus', () => { F.focusedId = c.msg_id; });
  return el;
}

function toggleExpand(c, el) {
  const opening = !F.expanded.has(c.msg_id);
  if (opening) {
    F.expanded.add(c.msg_id);
    c.read_progress = Math.max(Number(c.read_progress || 0), 0.25);
    fdb('UPDATE cards SET read_progress = ? WHERE msg_id = ?', [c.read_progress, c.msg_id]).catch(() => 0);
    markCardRead(c, el);
    ensureBlocks(c);
  } else {
    F.expanded.delete(c.msg_id);
  }
  renderFeed(true);
}

function buildCardMenu(c) {
  const menu = document.createElement('div');
  menu.className = 'cm-card-menu';
  menu.hidden = true;
  const item = (label, fn, danger) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cm-card-menu-item' + (danger ? ' is-danger' : '');
    b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); menu.hidden = true; fn(); };
    menu.appendChild(b);
    return b;
  };
  if (c.reason) item('Why this?', () => showToast(c.reason));
  item('Move sender to Now', () => routeSender(c, 'now'));
  item('Move sender to For you', () => routeSender(c, 'foryou'));
  item('Move sender to Paper Trail', () => routeSender(c, 'trail'));
  item('Less from this sender', () => lessFromSender(c));
  item('Archive', () => archiveCard(c, document.querySelector('#feed-grid .cm-card[data-id="' + c.msg_id + '"]')));
  item('Not interested in this email', () => notInterested(c), true);
  item('Mute this sender', () => routeSender(c, 'muted'), true);
  return menu;
}

function trailAction(c) {
  const hay = lower(c.subject + ' ' + c.snippet + ' ' + c.body_text);
  const code = String(c.subject + ' ' + c.snippet).match(/\b(\d{4,8})\b/);
  if (code && /(code|verification|security|sign[- ]in|otp)/.test(hay)) {
    return {
      label: 'Copy ' + code[1], icon: 'copy', run: async (card) => {
        try {
          await window.chatoss.clipboard.writeText(code[1]);
          showToast('Code copied');
        } catch (e) { showToast('Could not copy the code', true); }
      },
    };
  }
  if (/shipped|delivery|package|tracking|out for delivery/.test(hay)) {
    return { label: 'Track package', icon: 'route', run: openConversation };
  }
  if (/receipt|invoice|payment|order/.test(hay)) {
    return { label: 'View receipt', icon: 'receipt', run: openConversation };
  }
  if (/ticket|booking|reservation|itinerary|flight/.test(hay)) {
    return { label: 'View booking', icon: 'receipt', run: openConversation };
  }
  return { label: 'Open', icon: 'openIn', run: openConversation };
}

function blocksFor(c) {
  const cached = F.blocks.get(c.msg_id);
  if (cached && cached.length) return cached;
  return textToBlocks(c.body_text || c.snippet || '');
}

function buildBlockEl(b) {
  const line = document.createElement('p');
  line.className = 'cm-line' + (b.kind === 'li' ? ' is-li' : '');
  if (b.kind === 'li') {
    const dot = document.createElement('span');
    dot.className = 'cm-bullet';
    dot.textContent = '•';
    dot.setAttribute('aria-hidden', 'true');
    line.appendChild(dot);
  }
  const text = document.createElement('span');
  text.className = 'cm-line-text';
  text.textContent = b.text;
  line.appendChild(text);
  return line;
}

function paintBlocks(bodyEl, blocks, msgId) {
  bodyEl.textContent = '';
  const firstQuote = blocks.findIndex((b) => b.quote);
  const collapse = firstQuote > 0;
  const quote = collapse ? document.createElement('div') : null;
  if (collapse) quote.className = 'cm-quote';
  blocks.forEach((b, i) => {
    const line = buildBlockEl(b);
    if (collapse && i >= firstQuote) quote.appendChild(line);
    else bodyEl.appendChild(line);
  });
  if (collapse) {
    const shown = F.quotesOpen.has(msgId);
    quote.hidden = !shown;
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'cm-quote-pill';
    pill.textContent = shown ? 'Hide quoted text' : '…';
    pill.title = shown ? 'Hide quoted text' : 'Show quoted text';
    pill.setAttribute('aria-label', pill.title);
    pill.onclick = (e) => {
      e.stopPropagation();
      const nowOpen = quote.hidden;
      quote.hidden = !nowOpen;
      if (nowOpen) F.quotesOpen.add(msgId); else F.quotesOpen.delete(msgId);
      pill.textContent = nowOpen ? 'Hide quoted text' : '…';
      pill.title = nowOpen ? 'Hide quoted text' : 'Show quoted text';
      pill.setAttribute('aria-label', pill.title);
    };
    bodyEl.appendChild(pill);
    bodyEl.appendChild(quote);
  }
}

async function ensureBlocks(c) {
  if (F.blockTried.has(c.msg_id)) return;
  F.blockTried.add(c.msg_id);
  try {
    const m = await gmailRequest('messages/' + enc(c.msg_id) + '?format=full');
    const body = getMessageBody(m);
    const raw = body.kind === 'html' ? body.content : '';
    const text = body.kind === 'html' ? htmlToText(raw) : body.content;
    if (text && text.length > String(c.body_text || '').length) {
      c.body_text = text;
      fdb('UPDATE cards SET body_text = ? WHERE msg_id = ?', [text.slice(0, TEXT_CAP), c.msg_id]).catch(() => 0);
    }
    const hero = heroOf(m);
    if (hero && hero !== c.hero_url) {
      c.hero_url = hero;
      fdb('UPDATE cards SET hero_url = ? WHERE msg_id = ?', [hero, c.msg_id]).catch(() => 0);
    }
    const blocks = body.kind === 'html' ? htmlToBlocks(raw) : textToBlocks(text);
    F.blocks.set(c.msg_id, blocks);
    if (raw) {
      F.rawHtml.set(c.msg_id, raw);
      F.rich.set(c.msg_id, sanitizeEmailHtml(raw, F.images || F.sessionImages.has(c.msg_id)));
    }
  } catch (e) {
    F.blocks.set(c.msg_id, textToBlocks(c.body_text || c.snippet || ''));
  }
  if (F.expanded.has(c.msg_id)) renderFeed(true);
}

/* ---------------- card actions ---------------- */

function openConversation(c) {
  if (!c) return;
  returnToFeed = true;
  openThread(c.thread_id || c.msg_id);
}

function replyToCard(c) {
  returnToFeed = true;
  const headers = [
    { name: 'From', value: (c.from_name || '') + ' <' + c.from_email + '>' },
    { name: 'Subject', value: c.subject || '' },
  ];
  if (c.rfc_message_id) headers.push({ name: 'Message-ID', value: c.rfc_message_id });
  openCompose('reply', {
    id: c.msg_id,
    threadId: c.thread_id,
    payload: { headers },
    snippet: c.body_text || c.snippet || '',
  });
}

async function markCardRead(c, el) {
  if (c.read_at) return;
  c.read_at = Date.now();
  c.unread = 0;
  c.read_progress = Math.max(Number(c.read_progress || 0), 0.2);
  if (el) { el.classList.remove('is-unread'); el.classList.add('is-read'); }
  logEvent('read', { msgId: c.msg_id, threadId: c.thread_id, email: c.from_email });
  fdb('UPDATE cards SET read_at = ?, unread = 0, read_progress = ? WHERE msg_id = ?',
    [c.read_at, c.read_progress, c.msg_id]).catch(() => 0);
  try {
    const path = c.thread_id ? 'threads/' + enc(c.thread_id) : 'messages/' + enc(c.msg_id);
    await gmailRequest(path + '/modify', { method: 'POST', body: { removeLabelIds: ['UNREAD'] } });
  } catch (e) { /* keep the visual state */ }
  updateCounts();
  updateNav();
}

async function starCard(c, el) {
  const btn = el.querySelector('.cm-card-star');
  const starred = !c.starred;
  c.starred = starred ? 1 : 0;
  if (btn) {
    btn.innerHTML = svgIcon(starred ? 'starFilled' : 'star');
    btn.classList.toggle('is-starred', starred);
    btn.title = starred ? 'Remove from Saved' : 'Save';
  }
  if (starred) logEvent('star', { msgId: c.msg_id, threadId: c.thread_id, email: c.from_email });
  fdb('UPDATE cards SET starred = ? WHERE msg_id = ?', [c.starred, c.msg_id]).catch(() => 0);
  try {
    await gmailRequest('messages/' + enc(c.msg_id) + '/modify', {
      method: 'POST',
      body: { addLabelIds: starred ? ['STARRED'] : [], removeLabelIds: starred ? [] : ['STARRED'] },
    });
    showToast(starred ? 'Saved for later' : 'Removed from Saved');
  } catch (e) {
    c.starred = starred ? 0 : 1;
    if (btn) {
      btn.innerHTML = svgIcon(c.starred ? 'starFilled' : 'star');
      btn.classList.toggle('is-starred', !!c.starred);
    }
    showToast('Could not save it: ' + e.message, true);
  }
}

async function archiveCard(c, el) {
  if (el) el.classList.add('is-busy');
  try {
    await gmailRequest('threads/' + enc(c.thread_id) + '/modify',
      { method: 'POST', body: { removeLabelIds: ['INBOX'] } });
    logEvent('archive', { msgId: c.msg_id, threadId: c.thread_id, email: c.from_email });
    await fdb('DELETE FROM cards WHERE msg_id = ?', [c.msg_id]).catch(() => 0);
    F.cards = F.cards.filter((x) => x.msg_id !== c.msg_id);
    F.expanded.delete(c.msg_id);
    if (el) el.remove();
    updateCounts();
    renderFeed();
    updateNav();
    showToast('Archived');
  } catch (e) {
    if (el) el.classList.remove('is-busy');
    showToast('Could not archive it: ' + e.message, true);
  }
}

async function notInterested(c) {
  logEvent('not_interested', { msgId: c.msg_id, threadId: c.thread_id, email: c.from_email });
  F.affinity.set(lower(c.from_email), (F.affinity.get(lower(c.from_email)) || 0) - 3);
  F.cards = F.cards.filter((x) => x.msg_id !== c.msg_id);
  F.expanded.delete(c.msg_id);
  updateCounts();
  renderFeed(true);
  updateNav();
  try { await fdb('UPDATE cards SET hidden = 1 WHERE msg_id = ?', [c.msg_id]); } catch (e) { /* session only */ }
  showToast('Got it — fewer like this', false, 'Undo', async () => {
    await fdb('UPDATE cards SET hidden = 0 WHERE msg_id = ?', [c.msg_id]).catch(() => 0);
    await loadCards();
    renderFeed(true);
  });
}

function lessFromSender(c) {
  for (let i = 0; i < 2; i++) {
    logEvent('not_interested', { msgId: c.msg_id, threadId: c.thread_id, email: c.from_email });
  }
  F.affinity.set(lower(c.from_email), (F.affinity.get(lower(c.from_email)) || 0) - 6);
  showToast('Cmail will show less from ' + (c.from_name || c.from_email));
}

function senderSnapshot(email) {
  const key = lower(email);
  const route = F.routes.get(key);
  const cards = F.cards.filter((c) => lower(c.from_email) === key)
    .map((c) => ({ id: c.msg_id, bucket: c.bucket, hidden: c.hidden }));
  return {
    route: route ? { email: route.email, name: route.name, bucket: route.bucket } : null,
    cards,
  };
}

async function routeSender(c, bucket, opts) {
  const o = opts || {};
  const email = lower(c.from_email);
  if (!email) return;
  const snap = senderSnapshot(email);
  const name = c.from_name || email;
  if (bucket === 'muted') {
    await fdb('INSERT OR REPLACE INTO muted (email, name, at) VALUES (?,?,?)', [email, name, Date.now()]).catch(() => 0);
    await fdb('INSERT OR REPLACE INTO routes (email, name, bucket, at) VALUES (?,?,?,?)',
      [email, name, 'muted', Date.now()]).catch(() => 0);
    await fdb('UPDATE cards SET hidden = 1, bucket = ? WHERE lower(from_email) = ?', ['muted', email]).catch(() => 0);
    F.cards = F.cards.filter((x) => lower(x.from_email) !== email);
  } else {
    await fdb('DELETE FROM muted WHERE email = ?', [email]).catch(() => 0);
    await fdb('INSERT OR REPLACE INTO routes (email, name, bucket, at) VALUES (?,?,?,?)',
      [email, name, bucket, Date.now()]).catch(() => 0);
    await fdb('UPDATE cards SET bucket = ?, hidden = 0 WHERE lower(from_email) = ?', [bucket, email]).catch(() => 0);
    F.routes.set(email, { email, name, bucket });
    for (const card of F.cards) {
      if (lower(card.from_email) === email) { card.bucket = bucket; card.hidden = 0; }
    }
  }
  F.orders = {};
  F.pending = {};
  await loadCards();
  renderFeed(true);
  updateNav();
  if (!o.silent) {
    showToast((bucket === 'muted' ? 'Muted ' : 'Moved to ' + bucketName(bucket) + ': ') +
      (bucket === 'muted' ? name : name), false, 'Undo', async () => {
      if (snap.route) {
        await fdb('INSERT OR REPLACE INTO routes (email, name, bucket, at) VALUES (?,?,?,?)',
          [email, snap.route.name || name, snap.route.bucket, Date.now()]).catch(() => 0);
        if (snap.route.bucket === 'muted') {
          await fdb('INSERT OR REPLACE INTO muted (email, name, at) VALUES (?,?,?)',
            [email, snap.route.name || name, Date.now()]).catch(() => 0);
        } else {
          await fdb('DELETE FROM muted WHERE email = ?', [email]).catch(() => 0);
        }
      } else {
        await fdb('DELETE FROM routes WHERE email = ?', [email]).catch(() => 0);
        await fdb('DELETE FROM muted WHERE email = ?', [email]).catch(() => 0);
      }
      for (const old of snap.cards) {
        await fdb('UPDATE cards SET bucket = ?, hidden = ? WHERE msg_id = ?',
          [old.bucket, old.hidden ? 1 : 0, old.id]).catch(() => 0);
      }
      F.orders = {};
      await loadCards();
      renderFeed(true);
      updateNav();
    });
  }
}

/* ---------------- follow-ups ---------------- */

async function saveFollowup(item, silent) {
  const d = item || {};
  const kind = d.kind === 'later' ? 'later' : 'waiting';
  const threadId = d.thread_id || d.threadId || d.msg_id || d.msgId;
  if (!threadId) return null;
  const existing = await fq('SELECT id FROM followups WHERE thread_id = ? AND kind = ? AND done = 0 LIMIT 1',
    [threadId, kind]).catch(() => []);
  const due = Number(d.due_at || d.dueAt || 0) || (Date.now() + (kind === 'later' ? DAY : 3 * DAY));
  if (existing.length) {
    await fdb('UPDATE followups SET due_at = ?, subject = ?, snippet = ?, sender = ?, email = ?, ' +
      'date_ms = ?, notified_at = NULL WHERE id = ?',
      [due, d.subject || '', d.snippet || '', d.sender || '', d.email || '',
        Number(d.date_ms || Date.now()), existing[0].id]).catch(() => 0);
  } else {
    await fdb('INSERT INTO followups (thread_id, msg_id, kind, sender, email, subject, snippet, ' +
      'date_ms, due_at, note, done, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,?)',
      [threadId, d.msg_id || d.msgId || '', kind, d.sender || '', d.email || '',
        d.subject || '', d.snippet || '', Number(d.date_ms || Date.now()), due,
        d.note || '', Date.now()]).catch(() => 0);
  }
  await loadCards();
  if (!silent) {
    if (F.active && (F.mode === kind || F.mode === 'now')) renderFeed(true);
    updateNav();
  }
  return true;
}

function addFollowupFromCard(c, kind) {
  const days = kind === 'later' ? 1 : 3;
  saveFollowup({
    kind,
    thread_id: c.thread_id || c.msg_id,
    msg_id: c.msg_id,
    sender: c.from_name || c.from_email,
    email: c.from_email,
    subject: c.subject,
    snippet: c.snippet || c.summary || '',
    date_ms: c.date_ms,
    due_at: Date.now() + days * DAY,
  });
  showToast(kind === 'later' ? 'Set aside for tomorrow' : 'Tracking their reply for 3 days');
}

function recordSentReply(d) {
  return saveFollowup(Object.assign({}, d, {
    kind: 'waiting',
    due_at: d && d.due_at ? d.due_at : Date.now() + 3 * DAY,
  }), true);
}

async function completeFollowup(f) {
  await fdb('UPDATE followups SET done = 1 WHERE id = ?', [f.id]).catch(() => 0);
  F.followups = F.followups.filter((x) => x.id !== f.id);
  updateCounts();
  renderFeed(true);
  updateNav();
  showToast(f.kind === 'later' ? 'Done — back to your day' : 'Follow-up complete');
}

async function snoozeFollowup(f, days) {
  const due = Date.now() + days * DAY;
  await fdb('UPDATE followups SET due_at = ?, notified_at = NULL WHERE id = ?', [due, f.id]).catch(() => 0);
  f.due_at = due;
  f.notified_at = null;
  renderFeed(true);
  showToast('Snoozed until ' + new Date(due).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }));
}

function openFollowup(f) {
  returnToFeed = true;
  openThread(f.thread_id || f.msg_id);
}

function dueLabel(ms) {
  const n = Number(ms || 0);
  if (!n) return '';
  const today = new Date();
  const d = new Date(n);
  const day = 86400000;
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (n < startToday) return 'Overdue';
  if (n < startToday + day) return 'Today';
  if (n < startToday + 2 * day) return 'Tomorrow';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}

function renderFollowups() {
  const grid = $id('feed-grid');
  const end = $id('feed-end');
  const list = F.followups.filter((f) => f.kind === F.mode);
  setSub(list.length ? list.length + (list.length === 1 ? ' conversation' : ' conversations') : 'Nothing here');
  grid.innerHTML = '';
  if (!list.length) {
    const copy = emptyCopy(F.mode);
    grid.appendChild(emptyState(copy[0], copy[1], copy[2]));
    end.hidden = true;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const f of list) frag.appendChild(buildFollowupCard(f));
  grid.appendChild(frag);
  end.hidden = false;
  end.innerHTML = '<div class="cm-caught-up"><span class="cm-caught-icon">' + svgIcon('check') + '</span>' +
    '<div><strong>' + (F.mode === 'later' ? 'Your set-aside list' : 'Your waiting list') + '</strong>' +
    '<span>Mark an item done when the conversation is complete.</span></div></div>';
}

function buildFollowupCard(f) {
  const el = document.createElement('article');
  el.className = 'cm-card cm-followup mode-' + F.mode;
  el.dataset.id = 'followup-' + f.id;
  el.tabIndex = 0;
  const head = document.createElement('div');
  head.className = 'cm-card-head';
  const icon = document.createElement('span');
  icon.className = 'cm-followup-icon';
  icon.innerHTML = svgIcon(f.kind === 'later' ? 'clock' : 'bell');
  head.appendChild(icon);
  const who = document.createElement('span');
  who.className = 'cm-card-who';
  const name = document.createElement('span');
  name.className = 'cm-card-name truncate';
  name.textContent = f.sender || f.email || '(no sender)';
  const meta = document.createElement('span');
  meta.className = 'cm-card-meta';
  meta.textContent = (f.kind === 'later' ? 'Reply later · ' : 'Waiting for a reply · ') + dueLabel(f.due_at);
  who.appendChild(name);
  who.appendChild(meta);
  head.appendChild(who);
  el.appendChild(head);
  const subject = document.createElement('h3');
  subject.className = 'cm-card-subject';
  subject.textContent = f.subject || '(no subject)';
  subject.onclick = () => openFollowup(f);
  el.appendChild(subject);
  if (f.snippet) {
    const body = document.createElement('div');
    body.className = 'cm-card-body';
    body.textContent = f.snippet;
    el.appendChild(body);
  }
  const foot = document.createElement('div');
  foot.className = 'cm-card-foot';
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'cm-card-btn is-primary';
  open.textContent = 'Open conversation';
  open.onclick = () => openFollowup(f);
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'cm-card-btn';
  done.textContent = 'Done';
  done.onclick = () => completeFollowup(f);
  const snooze = document.createElement('button');
  snooze.type = 'button';
  snooze.className = 'cm-card-btn';
  snooze.textContent = 'Snooze 3 days';
  snooze.onclick = () => snoozeFollowup(f, 3);
  foot.appendChild(open);
  foot.appendChild(done);
  foot.appendChild(snooze);
  el.appendChild(foot);
  return el;
}

/* ---------------- hooks from the reader and composer ---------------- */

function recordOpen(threadId, msgs) {
  if (!F.ready || !threadId) return;
  const latest = msgs && msgs.length ? msgs[msgs.length - 1] : null;
  const from = latest ? parseFrom(getHeader(latest.payload, 'From')) : null;
  logEvent('open', {
    msgId: latest ? latest.id : null,
    threadId,
    email: from ? from.email : null,
  });
  const card = F.cards.find((c) => c.thread_id === threadId && isUnread(c));
  if (card) {
    card.read_at = Date.now();
    card.unread = 0;
    card.read_progress = Math.max(Number(card.read_progress || 0), 0.35);
    fdb('UPDATE cards SET read_at = ?, unread = 0, read_progress = ? WHERE msg_id = ?',
      [card.read_at, card.read_progress, card.msg_id]).catch(() => 0);
    updateCounts();
    updateNav();
    if (F.active) renderFeed();
  }
}

function recordReply(threadId, email) {
  if (!F.ready || !threadId) return;
  logEvent('reply', { threadId, email });
  const card = F.cards.find((c) => c.thread_id === threadId);
  if (card && !card.replied_at) {
    card.replied_at = Date.now();
    fdb('UPDATE cards SET replied_at = ? WHERE msg_id = ?', [card.replied_at, card.msg_id]).catch(() => 0);
  }
}

/* ---------------- keyboard flow ---------------- */

function handleKey(e) {
  if (!F.active || e.metaKey || e.ctrlKey || e.altKey) return false;
  const key = e.key;
  if (key === 'j' || key === 'ArrowDown' || key === 'k' || key === 'ArrowUp') {
    const cards = Array.from(document.querySelectorAll('#feed-grid .cm-card'));
    if (!cards.length) return false;
    e.preventDefault();
    let idx = cards.findIndex((el) => el.dataset.id === F.focusedId);
    if (idx < 0) idx = (key === 'j' || key === 'ArrowDown') ? -1 : cards.length;
    idx = Math.max(0, Math.min(cards.length - 1, idx + ((key === 'j' || key === 'ArrowDown') ? 1 : -1)));
    F.focusedId = cards[idx].dataset.id;
    cards.forEach((el) => el.classList.toggle('is-focused', el === cards[idx]));
    cards[idx].focus({ preventScroll: true });
    cards[idx].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    return true;
  }
  const id = F.focusedId;
  const card = F.cards.find((c) => c.msg_id === id);
  if (!id || !card) return false;
  if (key === 'Enter' || key === 'o') {
    e.preventDefault();
    openConversation(card);
    return true;
  }
  if (key === 'r') {
    e.preventDefault();
    replyToCard(card);
    return true;
  }
  if (key === 's') {
    e.preventDefault();
    const el = document.querySelector('#feed-grid .cm-card[data-id="' + id + '"]');
    if (el) starCard(card, el);
    return true;
  }
  if (key === 'e') {
    e.preventDefault();
    const el = document.querySelector('#feed-grid .cm-card[data-id="' + id + '"]');
    archiveCard(card, el);
    return true;
  }
  if (key === 'x') {
    e.preventDefault();
    notInterested(card);
    return true;
  }
  if (key === 'm') {
    e.preventDefault();
    routeSender(card, 'muted');
    return true;
  }
  return false;
}

/* ---------------- tuning ---------------- */

async function loadModels() {
  if (F.models) return F.models;
  F.models = [];
  try {
    const list = await window.chatoss.chat.listModels();
    F.models = (list || []).filter((m) => m && m.available !== false);
  } catch (e) { F.models = []; }
  return F.models;
}

async function openTune() {
  const modal = $id('feed-tune-modal');
  if (!modal) return;
  modal.hidden = false;
  setElStatus($id('feed-tune-status'), '');
  $id('feed-clear-confirm').hidden = true;
  $id('feed-interests-modal').value = F.interests;
  $id('feed-images').checked = F.images;
  const sel = $id('feed-model');
  sel.innerHTML = '<option value="">ChatOSS default model</option>';
  const models = await loadModels();
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name + (m.source ? ' · ' + m.source : '');
    sel.appendChild(opt);
  }
  sel.value = F.model && models.some((m) => m.id === F.model) ? F.model : '';
  renderRoutes();
  renderMuted();
  const rows = await fq('SELECT COUNT(*) AS n FROM cards').catch(() => [{ n: 0 }]);
  const evs = await fq('SELECT COUNT(*) AS n FROM events').catch(() => [{ n: 0 }]);
  $id('feed-data-hint').textContent = 'Cmail has sorted ' + (rows[0] ? rows[0].n : 0) +
    ' messages and learned from ' + (evs[0] ? evs[0].n : 0) + ' actions. Your mail stays in Gmail.';
}

function renderRoutes() {
  const el = $id('feed-routes');
  if (!el) return;
  el.innerHTML = '';
  const routes = Array.from(F.routes.values()).sort((a, b) => String(a.email).localeCompare(String(b.email)));
  if (!routes.length) {
    const d = document.createElement('div');
    d.className = 'faint';
    d.style.fontSize = '12.5px';
    d.textContent = 'No sender rules yet. Use the ••• menu on any card to route a sender.';
    el.appendChild(d);
    return;
  }
  for (const r of routes) {
    const row = document.createElement('div');
    row.className = 'cm-route-row';
    const name = document.createElement('span');
    name.className = 'truncate';
    name.textContent = (r.name ? r.name + ' · ' : '') + r.email;
    name.title = name.textContent;
    const select = document.createElement('select');
    select.className = 'select';
    for (const b of ['now', 'foryou', 'trail', 'muted']) {
      const opt = document.createElement('option');
      opt.value = b;
      opt.textContent = bucketName(b);
      select.appendChild(opt);
    }
    select.value = r.bucket;
    select.onchange = async () => {
      const card = F.cards.find((c) => lower(c.from_email) === lower(r.email)) ||
        { from_email: r.email, from_name: r.name };
      if (select.value === 'muted') await routeSender(card, 'muted', { silent: true });
      else await routeSender(card, select.value, { silent: true });
      renderRoutes();
      renderMuted();
    };
    row.appendChild(name);
    row.appendChild(select);
    el.appendChild(row);
  }
}

function renderMuted() {
  const el = $id('feed-muted');
  if (!el) return;
  el.innerHTML = '';
  if (!F.muted.length) {
    const d = document.createElement('div');
    d.className = 'faint';
    d.style.fontSize = '12.5px';
    d.textContent = 'No muted senders.';
    el.appendChild(d);
    return;
  }
  for (const m of F.muted) {
    const row = document.createElement('div');
    row.className = 'cm-muted-row';
    const name = document.createElement('span');
    name.className = 'truncate';
    name.textContent = (m.name ? m.name + ' · ' : '') + m.email;
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm';
    btn.textContent = 'Unmute';
    btn.onclick = async () => {
      await fdb('DELETE FROM muted WHERE email = ?', [m.email]).catch(() => 0);
      const route = F.routes.get(lower(m.email));
      if (route && route.bucket === 'muted') {
        await fdb('DELETE FROM routes WHERE email = ?', [m.email]).catch(() => 0);
        F.routes.delete(lower(m.email));
      }
      await fdb('UPDATE cards SET hidden = 0, bucket = NULL WHERE lower(from_email) = ?',
        [lower(m.email)]).catch(() => 0);
      F.muted = F.muted.filter((x) => x.email !== m.email);
      F.orders = {};
      F.pending = {};
      renderMuted();
      renderRoutes();
      await loadCards();
      renderFeed(true);
      showToast('Unmuted ' + m.email);
    };
    row.appendChild(name);
    row.appendChild(spacer);
    row.appendChild(btn);
    el.appendChild(row);
  }
}

async function saveTune() {
  const interests = $id('feed-interests-modal').value.trim();
  const model = $id('feed-model').value;
  const images = $id('feed-images').checked;
  const changed = interests !== F.interests;
  const imageChanged = images !== F.images;
  F.interests = interests;
  F.model = model;
  F.images = images;
  F.seeded = true;
  await setPref('interests', interests);
  await setPref('model', model);
  await setPref('images', images ? 1 : 0);
  await setPref('seeded', 1);
  $id('feed-tune-modal').hidden = true;
  if (imageChanged) {
    for (const [id, raw] of F.rawHtml) {
      F.rich.set(id, sanitizeEmailHtml(raw, F.images));
    }
    F.sessionImages.clear();
  }
  if (changed) {
    await fdb('UPDATE cards SET ai_at = NULL, bucket = NULL, attempts = 0').catch(() => 0);
    F.orders = {};
    F.pending = {};
    showToast('Saved — Cmail is re-sorting your mail');
    refreshFeed({ chain: true });
  } else {
    renderFeed(true);
    showToast('Cmail settings saved');
  }
}

async function rebuildFeed() {
  await fdb('UPDATE cards SET ai_at = NULL, bucket = NULL, attempts = 0').catch(() => 0);
  F.orders = {};
  F.pending = {};
  setElStatus($id('feed-tune-status'), 'Re-sorting everything…');
  await refreshFeed({ silent: true, chain: true, statusEl: $id('feed-tune-status') });
}

async function clearFeedData() {
  try {
    await fdb('DELETE FROM cards');
    await fdb('DELETE FROM events');
    await fdb('DELETE FROM muted');
    await fdb('DELETE FROM routes');
    await fdb('DELETE FROM followups');
  } catch (e) { /* nothing to clear */ }
  F.cards = [];
  F.followups = [];
  F.muted = [];
  F.routes = new Map();
  F.affinity = new Map();
  F.orders = {};
  F.pending = {};
  F.expanded.clear();
  F.blocks.clear();
  F.rich.clear();
  F.brief = null;
  $id('feed-clear-confirm').hidden = true;
  setElStatus($id('feed-tune-status'), 'Cmail history cleared.', 'ok');
  renderMuted();
  renderRoutes();
  renderFeed(true);
  updateNav();
  showToast('Cmail history cleared');
}

/* ---------------- background follow-up reminders ---------------- */

async function notifyDueFollowups() {
  await initDb();
  if (!F.ready || !window.chatoss.notifications) return;
  const now = Date.now();
  const due = await fq('SELECT * FROM followups WHERE done = 0 AND due_at <= ? ' +
    'AND (notified_at IS NULL OR notified_at < due_at) ORDER BY due_at LIMIT 5', [now]).catch(() => []);
  for (const f of due) {
    const ok = await window.chatoss.notifications.send({
      title: f.kind === 'waiting' ? 'Follow up with ' + (f.sender || f.email || 'this conversation')
        : 'Reply later: ' + (f.sender || f.email || 'this conversation'),
      body: f.subject || f.snippet || 'Open Cmail to continue.',
    }).catch(() => false);
    if (ok) {
      await fdb('UPDATE followups SET notified_at = ? WHERE id = ?', [now, f.id]).catch(() => 0);
    }
  }
  // A real deadline extracted from a Now email can also deserve one nudge.
  const cards = await fq('SELECT * FROM cards WHERE hidden = 0 AND bucket = ? AND due_at IS NOT NULL ' +
    'AND due_at <= ? AND due_at > ? AND (notified_at IS NULL OR notified_at < due_at) LIMIT 3',
    ['now', now, now - 2 * DAY]).catch(() => []);
  for (const c of cards) {
    const ok = await window.chatoss.notifications.send({
      title: 'Due: ' + (c.action_text || c.subject || 'Email follow-up'),
      body: (c.from_name || c.from_email || '') + ' · ' + (c.subject || ''),
    }).catch(() => false);
    if (ok) await fdb('UPDATE cards SET notified_at = ? WHERE msg_id = ?', [now, c.msg_id]).catch(() => 0);
  }
}

/* ---------------- wiring, opening and boot ---------------- */

function probeFavicons() {
  try {
    const img = new Image();
    img.onload = () => { F.favicons = true; };
    img.onerror = () => { F.favicons = false; };
    img.src = 'https://www.google.com/s2/favicons?domain=gmail.com&sz=64';
  } catch (e) { F.favicons = false; }
}

function markSeen() {
  if (!F.ready) return;
  setPref('lastSeen', Date.now());
}

function open(mode) {
  const next = MODES.indexOf(mode) !== -1 ? mode : 'foryou';
  if (F.active && F.mode === 'foryou' && next !== 'foryou') markSeen();
  F.mode = next;
  F.active = true;
  F.limit = 20;
  F.focusedId = null;
  const feed = $id('feed-view');
  const list = $id('list-view');
  const thread = $id('thread-view');
  if (feed) feed.hidden = false;
  if (list) list.hidden = true;
  if (thread) thread.hidden = true;
  if (typeof currentThread !== 'undefined') currentThread = null;
  if (typeof currentMessage !== 'undefined') currentMessage = null;
  renderFeed(true);
  updateNav();
}

function hideView() {
  if (F.active && F.mode === 'foryou') markSeen();
  F.active = false;
  const feed = $id('feed-view');
  if (feed) feed.hidden = true;
}

function isActive() { return F.active; }
function currentMode() { return F.mode; }
function navCount() { return F.navCount; }
function updateNav() { if (typeof renderFolders === 'function') renderFolders(); }
function aiModel() { return F.model; }

function setLens(lens) {
  F.lens = LENSES.indexOf(lens) !== -1 ? lens : 'foryou';
  F.limit = 20;
  setPref('lens', F.lens);
  renderFeed(true);
}

function wire() {
  const on = (id, fn) => { const el = $id(id); if (el) el.onclick = fn; };
  on('feed-refresh', () => refreshFeed());
  on('feed-tune', openTune);
  on('feed-tune-close', () => { $id('feed-tune-modal').hidden = true; });
  on('feed-tune-save', saveTune);
  on('feed-rebuild', rebuildFeed);
  on('feed-clear', () => { $id('feed-clear-confirm').hidden = false; });
  on('feed-clear-no', () => { $id('feed-clear-confirm').hidden = true; });
  on('feed-clear-yes', clearFeedData);
  on('feed-new', mergePending);
  on('feed-skip', () => {
    F.seeded = true;
    F.setupPending = false;
    setPref('seeded', 1);
    $id('feed-onboard').hidden = true;
    renderFeed(true);
  });
  on('feed-build', async () => {
    const text = $id('feed-interests').value.trim();
    F.interests = text;
    F.seeded = true;
    F.setupPending = true;
    F.setupSig = '';
    await setPref('interests', text);
    await setPref('seeded', 1);
    renderFeed(true);
    refreshFeed({ silent: true, chain: true });
  });
  on('feed-setup-skip', () => {
    F.setupPending = false;
    setPref('senderSetup', 1);
    $id('feed-onboard').hidden = true;
    renderFeed(true);
  });
  on('feed-setup-done', async () => {
    const rows = Array.from($id('feed-sender-rows').querySelectorAll('.cm-sender-row'));
    for (const row of rows) {
      const s = row._sender;
      const select = row.querySelector('select');
      if (!s || !select) continue;
      await routeSender({ from_email: s.email, from_name: s.name }, select.value, { silent: true });
    }
    F.setupPending = false;
    await setPref('senderSetup', 1);
    F.orders = {};
    F.pending = {};
    await loadCards();
    $id('feed-onboard').hidden = true;
    renderFeed(true);
    updateNav();
    showToast('Your feed is ready');
  });
  const tabs = $id('feed-tabs');
  if (tabs) tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lens]');
    if (b) setLens(b.dataset.lens);
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.cm-card-more-btn')) return;
    document.querySelectorAll('.cm-card-menu').forEach((m) => { m.hidden = true; });
  });
  window.addEventListener('beforeunload', markSeen);
  if (typeof paintIcons === 'function') paintIcons(document);
  probeFavicons();
}

async function startHeadless() {
  await initDb();
}

async function start() {
  if (F.started) return;
  F.started = true;
  wire();
  open('foryou');
  await initDb();
  let migrated = false;
  if (F.ready) {
    F.interests = await getPref('interests', '');
    F.model = await getPref('model', '');
    F.seeded = (await getPref('seeded', '0')) === '1';
    F.lastRun = Number(await getPref('lastRun', 0)) || 0;
    F.lastSeen = Number(await getPref('lastSeen', 0)) || (Date.now() - DAY);
    F.images = (await getPref('images', '0')) === '1';
    F.richEnabled = (await getPref('rich', '1')) !== '0';
    F.lens = LENSES.indexOf(await getPref('lens', 'foryou')) !== -1 ? await getPref('lens', 'foryou') : 'foryou';
    // 0.7 turns one ranked list into destinations. Give every existing card a
    // local destination immediately, then let the AI refine the newest mail.
    // Checking for NULL buckets makes this safe to retry if an earlier run was
    // interrupted halfway through.
    const unsorted = await fq('SELECT * FROM cards WHERE hidden = 0 AND bucket IS NULL').catch(() => []);
    if ((await getPref('sortVersion', '0')) !== '2' || unsorted.length) {
      for (const c of unsorted) {
        const local = classifyLocal({
          from: { name: c.from_name, email: c.from_email },
          subject: c.subject,
          text: c.body_text || c.snippet,
          is_bulk: Number(c.is_bulk || 0) === 1,
          score: c.score,
        });
        await fdb('UPDATE cards SET bucket = ?, needs_reply = ?, action_text = ? WHERE msg_id = ?',
          [local.bucket, local.needsReply ? 1 : 0, local.action || '', c.msg_id]).catch(() => 0);
      }
      await fdb('UPDATE cards SET ai_at = NULL, attempts = 0 WHERE hidden = 0').catch(() => 0);
      await setPref('sortVersion', '2');
      F.orders = {};
      F.pending = {};
      migrated = true;
    }
    try {
      const cached = JSON.parse(await getPref('briefCache', '') || 'null');
      if (cached && cached.sig) F.brief = cached;
    } catch (e) { /* no cache */ }
    await loadCards();
  }
  renderFeed(true);
  updateNav();
  if (hasRefresh) {
    // A first run gets an immediate basic feed; the onboarding is optional.
    const pendingRank = F.ready
      ? await fq('SELECT COUNT(*) AS n FROM cards WHERE ai_at IS NULL AND attempts < 3').catch(() => [{ n: 0 }])
      : [{ n: 0 }];
    const needsRank = !!(pendingRank[0] && Number(pendingRank[0].n) > 0);
    if (migrated || needsRank || !F.seeded || !F.lastRun || Date.now() - F.lastRun > AUTO_MS) {
      refreshFeed({ silent: true, chain: migrated || needsRank });
    }
  }
}

// Registered at load so a background task can run even when the window never opens.
if (window.chatoss.background && window.chatoss.background.onTask) {
  window.chatoss.background.onTask(async (taskId) => {
    if (taskId === 'followups') await notifyDueFollowups();
  });
}

window.CFeed = {
  start,
  startHeadless,
  open,
  hideView,
  isActive,
  currentMode,
  navCount,
  counts,
  refresh: refreshFeed,
  recordOpen,
  recordReply,
  recordSentReply,
  saveFollowup,
  aiModel,
  onConnected: () => refreshFeed({ silent: true }),
  openTune,
  renderFeed,
  setLens,
  handleKey,
  reload: loadCards,
  _db: { exec: fdb, query: fq },
  _state: F,
};

})();