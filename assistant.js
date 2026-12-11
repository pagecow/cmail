'use strict';

/* ============================================================
   Cmail — the AI layer shared by the feed, the reader and compose.

   The model is asked for small, structured jobs with verifiable
   answers: classify mail, find the ask, propose a reply, answer a
   question with sources. Nothing here sends mail or changes Gmail.
   ============================================================ */

(function () {

const MAX_CONTEXT = 16000;
const MAX_BODY = 5200;

function enc(s) { return encodeURIComponent(s); }

function clean(s, max) {
  let out = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (max && out.length > max) out = out.slice(0, max - 1).replace(/[,;:\s]+$/, '') + '…';
  return out;
}

function cleanMultiline(s, max) {
  let out = String(s == null ? '' : s).replace(/\r/g, '').trim();
  if (max && out.length > max) out = out.slice(0, max - 1).replace(/[,;:\s]+$/, '') + '…';
  return out;
}

function parseJson(text) {
  const s = String(text || '').replace(/```[a-z]*/gi, '').trim();
  const starts = [s.indexOf('{'), s.indexOf('[')].filter((n) => n >= 0);
  if (!starts.length) return null;
  const start = Math.min.apply(null, starts);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch (e) { return null; }
}

function bodyOf(message) {
  try {
    const body = window.getMessageBody(message);
    const raw = body.kind === 'html' ? window.htmlToText(body.content) : body.content;
    return cleanMultiline(raw, MAX_BODY);
  } catch (e) {
    return cleanMultiline(message && message.snippet, MAX_BODY);
  }
}

function header(message, name) {
  try { return window.getHeader(message.payload, name) || ''; } catch (e) { return ''; }
}

function fromOf(message) {
  try { return window.parseFrom(header(message, 'From')); } catch (e) { return { name: '', email: '' }; }
}

function dateOf(message) {
  const n = Number(message && message.internalDate || 0);
  if (n) return new Date(n).toLocaleString();
  return header(message, 'Date');
}

async function modelId() {
  try {
    if (window.CFeed && typeof window.CFeed.aiModel === 'function') {
      const chosen = await window.CFeed.aiModel();
      if (chosen) return chosen;
    }
  } catch (e) { /* fall through to the default */ }
  try { return await window.chatoss.chat.getDefaultModel(); } catch (e) { return undefined; }
}

async function run(messages, opts) {
  const o = opts || {};
  if (!window.chatoss || !window.chatoss.chat || !window.chatoss.chat.runTurn) {
    throw new Error('AI is not available in this ChatOSS session.');
  }
  const model = o.model || await modelId();
  const res = await window.chatoss.chat.runTurn({
    model: model || undefined,
    messages,
    ...(o.onToken ? { onToken: o.onToken } : {}),
  });
  return String((res && res.content) || '').trim();
}

async function jsonCall(system, user) {
  const text = await run([
    { role: 'system', content: system + '\nAnswer with raw JSON only. Never use a code fence.' },
    { role: 'user', content: user },
  ]);
  const parsed = parseJson(text);
  if (!parsed) throw new Error('The model did not return usable JSON.');
  return parsed;
}

/* ---------------- suggested replies ---------------- */

async function suggestReplies(context) {
  const c = context || {};
  const msgs = (c.messages || []).slice(-8).map((m, i) => {
    const from = m.from || fromOf(m);
    return {
      n: i + 1,
      from: from.name || from.email || 'Unknown',
      date: m.date || dateOf(m),
      text: cleanMultiline(m.text != null ? m.text : bodyOf(m), 2400),
    };
  });
  const prompt = [
    'Write three genuinely different reply drafts for this email conversation.',
    'Each draft must answer the latest message directly. Use the earlier messages for context.',
    'Never invent facts, dates, prices, attachments or commitments. If information is missing, use a clarifying question.',
    'Keep each draft under 120 words unless the thread clearly needs more. No subject line.',
    'Return JSON: {"suggestions":[{"label":"2-4 word intent","body":"the complete reply"}]}',
    'Use three distinct intents that fit this thread (for example accept / clarify / decline).',
    '',
    'SUBJECT: ' + clean(c.subject, 240),
    'MESSAGES: ' + JSON.stringify(msgs),
  ].join('\n');
  const out = await jsonCall(
    'You write careful, warm, concise email replies. The sender can edit everything before sending.',
    prompt
  );
  const list = Array.isArray(out.suggestions) ? out.suggestions : [];
  const seen = new Set();
  return list.map((s) => ({
    label: clean(s && s.label, 32) || 'Draft reply',
    body: cleanMultiline(s && s.body, 5000),
  })).filter((s) => {
    if (!s.body || seen.has(s.body)) return false;
    seen.add(s.body);
    return true;
  }).slice(0, 3);
}

async function refineDraft(context) {
  const c = context || {};
  const instructions = {
    shorter: 'Make it shorter while preserving every commitment and question.',
    warmer: 'Make it warmer and more human without adding fluff.',
    direct: 'Make it more direct and concise. Put the answer first.',
    bullets: 'Turn the main points into short bullet lines where that improves scanning. Keep a natural greeting and close.',
  };
  const instruction = instructions[c.mode] || clean(c.instruction, 200) || instructions.shorter;
  const out = await jsonCall(
    'You edit email drafts. Return only JSON in the form {"body":"..."}.',
    instruction + '\n\nORIGINAL EMAIL CONTEXT:\n' + cleanMultiline(c.context, 2400) +
      '\n\nCURRENT DRAFT:\n' + cleanMultiline(c.body, 5000)
  );
  const body = cleanMultiline(out && out.body, 5000);
  if (!body) throw new Error('The model did not return a draft.');
  return body;
}

/* ---------------- thread intelligence ---------------- */

const insightCache = new Map();

async function threadInsight(input) {
  const c = input || {};
  const msgs = (c.messages || []).slice(-10);
  const key = String(c.threadId || '') + ':' + msgs.map((m) => m.id || m.n || '').join(',');
  if (key && insightCache.has(key)) return insightCache.get(key);
  const context = msgs.map((m, i) => {
    const from = m.from || fromOf(m);
    return {
      n: i + 1,
      from: from.name || from.email || 'Unknown',
      date: m.date || dateOf(m),
      text: cleanMultiline(m.text != null ? m.text : bodyOf(m), 2200),
    };
  });
  const out = await jsonCall(
    'You read an email thread and identify only what is explicitly supported by the text.',
    [
      'Summarize what changed and what the latest sender needs. Do not infer deadlines that are not written.',
      'Return JSON: {"summary":"1-2 short sentences","action":"short next action or empty",',
      '"needsReply":true|false,"due":"YYYY-MM-DD only if explicitly stated, else empty",',
      '"questions":["each unanswered question, at most 3"]}',
      'SUBJECT: ' + clean(c.subject, 240),
      'MESSAGES: ' + JSON.stringify(context),
    ].join('\n')
  );
  const result = {
    summary: clean(out.summary, 500),
    action: clean(out.action, 180),
    needsReply: out.needsReply === true,
    due: /^\d{4}-\d{2}-\d{2}$/.test(String(out.due || '')) ? String(out.due) : '',
    questions: (Array.isArray(out.questions) ? out.questions : []).map((q) => clean(q, 220)).filter(Boolean).slice(0, 3),
  };
  if (key) insightCache.set(key, result);
  return result;
}

/* ---------------- the Now briefing ---------------- */

async function brief(items) {
  const list = (items || []).slice(0, 10).map((c) => ({
    id: c.msg_id || c.id,
    from: c.from_name || c.from_email || c.sender || '',
    subject: c.subject || '',
    action: c.action_text || c.action || '',
    date: c.date_ms ? new Date(Number(c.date_ms)).toLocaleDateString() : '',
  }));
  if (!list.length) return { summary: '', highlights: [] };
  const out = await jsonCall(
    'You write a calm, useful email briefing. Never manufacture urgency.',
    [
      'Write a one-sentence briefing for the top of an email app. Mention the most useful concrete item.',
      'Then choose up to three items that deserve attention. Use only the supplied facts.',
      'Return JSON: {"summary":"...","highlights":[{"id":"...","note":"why it matters, under 12 words"}]}',
      'ITEMS: ' + JSON.stringify(list),
    ].join('\n')
  );
  const valid = new Set(list.map((x) => String(x.id)));
  return {
    summary: clean(out.summary, 320),
    highlights: (Array.isArray(out.highlights) ? out.highlights : []).filter((h) =>
      h && valid.has(String(h.id))).map((h) => ({
      id: String(h.id),
      note: clean(h.note, 120),
    })).slice(0, 3),
  };
}

/* ---------------- Ask Cmail ---------------- */

async function ask(question, opts) {
  const q = cleanMultiline(question, 500);
  if (!q) return { answer: '', sources: [] };
  const o = opts || {};

  // Turn a human question into Gmail's search language first. If that fails,
  // a broad recent-mail query still gives the answer step something real.
  let gmailQuery = 'newer_than:90d -category:promotions -category:social';
  try {
    const planned = await jsonCall(
      'You translate questions into Gmail search queries. Use only supported Gmail search operators.',
      'Question: ' + q + '\nReturn {"q":"a Gmail search query, max 180 chars"}. ' +
        'For broad questions about obligations or recent events, search recent mail rather than inventing keywords.'
    );
    if (planned && planned.q) gmailQuery = clean(planned.q, 180);
  } catch (e) { /* broad query is the fallback */ }

  let list = [];
  try {
    const data = await window.gmailRequest('messages?maxResults=10&q=' + enc(gmailQuery));
    list = data.messages || [];
  } catch (e) { list = []; }
  if (!list.length && gmailQuery !== 'newer_than:90d -category:promotions -category:social') {
    try {
      const data = await window.gmailRequest('messages?maxResults=12&q=' +
        enc('newer_than:90d -category:promotions -category:social'));
      list = data.messages || [];
    } catch (e) { list = []; }
  }

  const full = (await Promise.all(list.slice(0, 8).map((m) =>
    window.gmailRequest('messages/' + enc(m.id) + '?format=full').catch(() => null)
  ))).filter(Boolean);
  let used = 0;
  const docs = [];
  for (const m of full) {
    const text = bodyOf(m);
    if (!text && !m.snippet) continue;
    used += text.length;
    if (used > MAX_CONTEXT && docs.length >= 2) break;
    docs.push({
      n: docs.length + 1,
      id: m.id,
      threadId: m.threadId,
      from: fromOf(m),
      subject: header(m.payload, 'Subject') || '(no subject)',
      date: dateOf(m),
      text,
    });
  }
  if (!docs.length) {
    return {
      answer: 'I couldn’t find mail that answers that. Try naming a sender, subject, or a shorter time range.',
      sources: [],
      query: gmailQuery,
    };
  }
  const out = await jsonCall(
    'You answer questions about a person\'s email using only the supplied messages. Cite sources as [1], [2].',
    [
      'Answer the question directly in plain language. If the messages do not support an answer, say so.',
      'Mention dates, amounts and commitments only when present in the messages.',
      'Return JSON: {"answer":"a concise answer with [n] citations","used":[1,2]}',
      'QUESTION: ' + q,
      'MESSAGES: ' + JSON.stringify(docs.map((d) => ({
        n: d.n, from: d.from.name || d.from.email, subject: d.subject, date: d.date, text: d.text,
      }))),
    ].join('\n')
  );
  const usedSet = new Set((Array.isArray(out.used) ? out.used : []).map(Number));
  let sources = docs.filter((d) => usedSet.has(d.n));
  if (!sources.length) sources = docs.slice(0, 3);
  if (typeof o.onStatus === 'function') o.onStatus('done');
  return {
    answer: cleanMultiline(out.answer, 4000) || 'I couldn’t find a supported answer in those messages.',
    sources: sources.map((d) => ({
      n: d.n, id: d.id, threadId: d.threadId, subject: d.subject,
      from: d.from.name || d.from.email, date: d.date,
    })),
    query: gmailQuery,
  };
}

window.CmailAI = {
  run,
  parseJson,
  bodyOf,
  header,
  fromOf,
  suggestReplies,
  refineDraft,
  threadInsight,
  brief,
  ask,
  clearInsightCache() { insightCache.clear(); },
};

})();