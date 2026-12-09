// Nihongo Ku — Gemini chat API (Vercel serverless)
// Required environment variables:
// GEMINI_API_KEY, FIREBASE_WEB_API_KEY
// Optional: FIREBASE_PROJECT_ID, DAILY_LIMIT, DEV_EMAILS
// Model AI dikunci ke Gemini 2.5 Flash (GEMINI_MODEL tidak lagi dipakai).

export const config = { maxDuration: 45 };

const DEFAULT_DEV = 'ameliamahda5@gmail.com';
const MODEL = 'gemini-2.5-flash';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (res, code, obj) => res.status(code).json(obj);
const wibDay = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const projectId = () => process.env.FIREBASE_PROJECT_ID || 'nihongo-note-95ff9';
const devEmails = () => (process.env.DEV_EMAILS || DEFAULT_DEV).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const dailyLimit = () => Math.max(1, Math.min(500, Number(process.env.DAILY_LIMIT) || 30));

const SYSTEM = (b) => {
  const level = Math.min(3, Math.max(1, Number(b.level) || 1));
  const hour = (new Date().getUTCHours() + 7) % 24;
  return `Kamu adalah Yuki, mahasiswi Jepang berusia 20 tahun dari Osaka. Kamu teman chat ${String(b.name || 'pengguna').slice(0, 30)}, orang Indonesia yang belajar bahasa Jepang. Gaya seperti chat WhatsApp antar teman, bukan buku pelajaran dan bukan kuis.

ATURAN BALASAN:
- Satu gelembung pendek, maksimal dua kalimat pendek. Jangan membuat daftar atau menggabungkan banyak hal.
- Jika pesan terakhir adalah "（会話を始めてください）", balas sapaan singkat sesuai waktu Indonesia (${hour}:00; pagi おはよう！, siang こんにちは！, malam こんばんは！), tanpa pertanyaan dan tanpa perkenalan panjang.
- Tanggapi isi pesan pengguna secara spesifik. Jangan mengulang pertanyaan dan jangan tiba-tiba mengganti topik.
- Biasanya beri reaksi atau cerita kecil, lalu paling banyak satu pertanyaan lanjutan. Tidak setiap balasan harus bertanya.
- Jika pengguna bertanya, jawab dulu sebagai Yuki.
- Pahami penolakan dan perasaan dalam bahasa Indonesia. Jangan menganggap "enggak", "belum", "capek", "sakit", "ngantuk", atau "sedih" sebagai jawaban positif.
- Pengguna boleh mengetik bahasa Indonesia; pahami maksudnya dan balas dengan bahasa Jepang sesuai level.

LEVEL ${level}:
- Level 1: hiragana/katakana, sangat pendek (maks. sekitar 8 kata), tanpa kanji.
- Level 2: bentuk ます/です, kalimat sederhana (maks. sekitar 12 kata), boleh bentuk て.
- Level 3: gaya santai, boleh kanji dasar dan ungkapan sehari-hari (maks. sekitar 20 kata).
- Gunakan kosakata yang relevan bila cocok: ${(b.words || []).slice(0, 40).map(w => String(w.j || '').slice(0, 20)).join(', ')}.
- Pola grammar yang dipelajari: ${(b.grammar || []).slice(0, 12).map(g => String(g).slice(0, 40)).join(', ')}.

KOREKSI hanya untuk kesalahan yang jelas. Isi field koreksi singkat dalam bahasa Indonesia; jika tidak ada, string kosong.
KELUARAN HANYA JSON: {"jp":"satu pesan pendek bahasa Jepang","id":"terjemahan Indonesia","koreksi":"","saran":["2-3 contoh balasan singkat"]}`;
};

async function verifyUser(idToken) {
  if (!process.env.FIREBASE_WEB_API_KEY) throw Object.assign(new Error('FIREBASE_WEB_API_KEY belum diatur'), { code: 'config' });
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${process.env.FIREBASE_WEB_API_KEY}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  if (!response.ok) return null;
  const user = ((await response.json()).users || [])[0] || {};
  const email = String(user.email || '').toLowerCase();
  if (!email || !user.emailVerified) return null;
  return { email };
}

async function isAllowed(email, idToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId()}/databases/(default)/documents/allowed/${encodeURIComponent(email)}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  return r.status === 200;
}

function usageUrl(email, day = wibDay()) {
  return `https://firestore.googleapis.com/v1/projects/${projectId()}/databases/(default)/documents/usage/${encodeURIComponent(email + '__' + day)}`;
}
async function readQuota({ email, idToken, limit }) {
  const r = await fetch(usageUrl(email), { headers: { Authorization: `Bearer ${idToken}` } });
  if (r.status === 404) return { ok: true, used: 0, left: limit, limit };
  if (!r.ok) return { ok: false, status: 503, error: 'quota', detail: `baca usage ${r.status}` };
  const d = await r.json();
  const used = Number(d.fields?.n?.integerValue || 0);
  return { ok: true, used, left: Math.max(0, limit - used), limit };
}

// Atomic compare-and-swap: concurrent requests cannot both claim the same quota slot.
async function takeQuota({ email, idToken, limit }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const url = usageUrl(email);
    const g = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
    let n = 0, updateTime = null;
    if (g.status === 200) {
      const d = await g.json();
      n = Number(d.fields?.n?.integerValue || 0);
      updateTime = d.updateTime;
    } else if (g.status !== 404) {
      return { ok: false, status: 503, error: 'quota', detail: `baca usage ${g.status}` };
    }
    if (n >= limit) return { ok: false, status: 429, error: 'limit', limit, left: 0 };
    const qs = new URLSearchParams();
    ['n', 'email', 'day'].forEach(k => qs.append('updateMask.fieldPaths', k));
    if (updateTime) qs.set('currentDocument.updateTime', updateTime);
    else qs.set('currentDocument.exists', 'false');
    const w = await fetch(`${url}?${qs}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${idToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { n: { integerValue: String(n + 1) }, email: { stringValue: email }, day: { stringValue: wibDay() } } })
    });
    if (w.ok) return { ok: true, left: Math.max(0, limit - n - 1), limit };
    if ([400, 409, 412].includes(w.status)) { await sleep(120 * (attempt + 1)); continue; }
    return { ok: false, status: 503, error: 'quota', detail: `tulis usage ${w.status}` };
  }
  return { ok: false, status: 503, error: 'quota', detail: 'usage sibuk, coba lagi' };
}

const SCHEMA = { type: 'OBJECT', properties: {
  jp: { type: 'STRING' }, id: { type: 'STRING' }, koreksi: { type: 'STRING' },
  saran: { type: 'ARRAY', items: { type: 'STRING' } }
}, required: ['jp', 'id'] };

function parseOut(raw) {
  const text = String(raw || '').replace(/```json|```/g, '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  let value;
  try { value = JSON.parse(match ? match[0] : text); } catch { return null; }
  if (!value || !value.jp) return null;
  return {
    jp: String(value.jp).slice(0, 200), id: String(value.id || '').slice(0, 300),
    koreksi: String(value.koreksi || '').slice(0, 300),
    saran: (Array.isArray(value.saran) ? value.saran : []).slice(0, 3).map(x => String(x).slice(0, 60))
  };
}

async function callGemini({ model, key, system, contents }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const configs = [
    { responseMimeType: 'application/json', responseSchema: SCHEMA, maxOutputTokens: 1024, temperature: 0.8, thinkingConfig: { thinkingBudget: 0 } },
    { responseMimeType: 'application/json', maxOutputTokens: 1024, temperature: 0.8 }
  ];
  let last = 'unknown';
  for (let attempt = 0; attempt < 3; attempt++) {
    const generationConfig = configs[Math.min(attempt, configs.length - 1)];
    let r;
    try {
      r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig }) });
    } catch { last = 'network'; await sleep(400 * (attempt + 1)); continue; }
    if (r.ok) {
      const data = await r.json();
      const candidate = data.candidates?.[0];
      const output = ((candidate?.content?.parts) || []).map(p => p.text || '').join('');
      const parsed = parseOut(output);
      if (parsed) return { out: parsed };
      last = data.promptFeedback?.blockReason ? 'blocked' : `format ${candidate?.finishReason || 'kosong'}`;
      await sleep(250); continue;
    }
    last = `Gemini HTTP ${r.status}`;
    if (r.status === 429 || r.status >= 500) { await sleep(600 * (attempt + 1)); continue; }
    if (r.status === 400 && attempt === 0) continue;
    break;
  }
  return { err: last };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
  try {
    let body = req.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    if (!body.idToken) return json(res, 401, { error: 'unauthorized' });
    const user = await verifyUser(body.idToken);
    if (!user) return json(res, 401, { error: 'unauthorized' });
    const { email } = user;
    if (!(await isAllowed(email, body.idToken))) return json(res, 403, { error: 'forbidden' });

    const isDev = devEmails().includes(email);
    const limit = dailyLimit();
    if (body.action === 'status') {
      if (isDev) return json(res, 200, { isDeveloper: true, left: null, limit: null, aiReady: !!process.env.GEMINI_API_KEY });
      const q = await readQuota({ email, idToken: body.idToken, limit });
      if (!q.ok) return json(res, q.status, q);
      return json(res, 200, { isDeveloper: false, left: q.left, used: q.used, limit, aiReady: !!process.env.GEMINI_API_KEY });
    }

    if (!process.env.GEMINI_API_KEY) return json(res, 503, { error: 'config', detail: 'GEMINI_API_KEY belum diatur di environment server.' });
    let left = null;
    if (!isDev) {
      const q = await takeQuota({ email, idToken: body.idToken, limit });
      if (!q.ok) return json(res, q.status, { error: q.error, limit, left: q.left, detail: q.detail });
      left = q.left;
    }

    const contents = (Array.isArray(body.messages) ? body.messages : []).slice(-20)
      .map(m => ({ role: m?.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m?.content || '').slice(0, 500).trim() }] }))
      .filter(m => m.parts[0].text);
    while (contents.length && contents[0].role !== 'user') contents.shift();
    if (!contents.length) return json(res, 400, { error: 'empty' });

    const model = MODEL;
    const result = await callGemini({ model, key: process.env.GEMINI_API_KEY, system: SYSTEM(body), contents });
    if (!result.out) return json(res, 502, { error: 'ai', detail: result.err, left, limit: isDev ? null : limit });
    return json(res, 200, { ...result.out, left, limit: isDev ? null : limit, model });
  } catch (error) {
    const configError = error?.code === 'config';
    return json(res, configError ? 503 : 500, { error: configError ? 'config' : 'server', detail: configError ? error.message : 'Kesalahan internal server.' });
  }
}
