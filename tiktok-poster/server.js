// TikTok Poster: uploads clips to the creator's TikTok inbox (draft) through the
// official Content Posting API. Products are pinned in the TikTok app when the
// draft is opened, because no public API attaches a showcase product to a post.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const {
  TIKTOK_CLIENT_KEY,
  TIKTOK_CLIENT_SECRET,
  REDIRECT_URI,
  PORT = '3000',
  HOST = '127.0.0.1',
  CLIPS_DIR = './clips',
  DATA_DIR = './data',
} = process.env;
const APP_URL = process.env.APP_URL ?? `http://localhost:${PORT}/`;

if (!TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET || !REDIRECT_URI) {
  console.error('Set TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET and REDIRECT_URI in .env');
  process.exit(1);
}

const API = 'https://open.tiktokapis.com';
const SCOPES = 'user.info.basic,video.upload';
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const FINAL = new Set(['SEND_TO_USER_INBOX', 'PUBLISH_COMPLETE', 'FAILED']);
const MB = 1024 * 1024;
const TOKENS = path.join(DATA_DIR, 'tokens.json');
const STATE = path.join(DATA_DIR, 'state.json');
// The tunnel host only serves the OAuth callback; everything else stays local.
const PUBLIC_HOST = new URL(REDIRECT_URI).host;
const pendingLogins = new Set();

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

// Serialize writes to state.json so concurrent uploads don't clobber each other.
let stateQueue = Promise.resolve();
function setState(file, patch) {
  stateQueue = stateQueue.then(async () => {
    const state = await readJson(STATE, {});
    state[file] = { ...state[file], ...patch, updated_at: new Date().toISOString() };
    await writeJson(STATE, state);
  }).catch((e) => console.error('state write failed:', e));
  return stateQueue;
}

// ---------- OAuth ----------

async function tokenRequest(params) {
  const res = await fetch(`${API}/v2/oauth/token/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_key: TIKTOK_CLIENT_KEY, client_secret: TIKTOK_CLIENT_SECRET, ...params }),
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(`token: ${body.error} ${body.error_description ?? ''}`);
  const now = Date.now();
  const tokens = {
    open_id: body.open_id,
    scope: body.scope,
    access_token: body.access_token,
    expires_at: now + body.expires_in * 1000,
    refresh_token: body.refresh_token,
    refresh_expires_at: now + body.refresh_expires_in * 1000,
  };
  await writeJson(TOKENS, tokens);
  return tokens;
}

async function accessToken() {
  const t = await readJson(TOKENS, null);
  if (!t) throw new Error('ยังไม่ได้ล็อกอิน TikTok');
  if (Date.now() < t.expires_at - 5 * 60_000) return t.access_token;
  if (Date.now() >= t.refresh_expires_at) throw new Error('refresh token หมดอายุ กรุณาล็อกอินใหม่');
  return (await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token })).access_token;
}

async function api(endpoint, payload) {
  const res = await fetch(`${API}${endpoint}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (body.error?.code !== 'ok') {
    throw new Error(`${body.error?.code}: ${body.error?.message} (log_id ${body.error?.log_id})`);
  }
  return body.data;
}

// ---------- Upload ----------

// TikTok rules: files up to 64 MB may go in one chunk; larger files use
// 5–64 MB chunks, and the last chunk absorbs the remainder (up to 128 MB).
function chunkPlan(size) {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

async function uploadToInbox(file) {
  const full = path.join(CLIPS_DIR, file);
  const { size } = await fs.stat(full);
  const { chunkSize, count } = chunkPlan(size);
  const { publish_id, upload_url } = await api('/v2/post/publish/inbox/video/init/', {
    source_info: { source: 'FILE_UPLOAD', video_size: size, chunk_size: chunkSize, total_chunk_count: count },
  });

  const fh = await fs.open(full, 'r');
  try {
    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = i === count - 1 ? size - 1 : start + chunkSize - 1;
      const buf = Buffer.alloc(end - start + 1);
      await fh.read(buf, 0, buf.length, start);
      const res = await fetch(upload_url, {
        method: 'PUT',
        headers: {
          'Content-Type': VIDEO_TYPES[path.extname(file).toLowerCase()],
          'Content-Range': `bytes ${start}-${end}/${size}`,
        },
        body: buf,
      });
      if (!res.ok) throw new Error(`chunk ${i + 1}/${count}: HTTP ${res.status} ${await res.text()}`);
    }
  } finally {
    await fh.close();
  }
  return publish_id;
}

async function refreshStatuses() {
  const state = await readJson(STATE, {});
  for (const [file, s] of Object.entries(state)) {
    if (!s.publish_id || FINAL.has(s.status)) continue;
    try {
      const d = await api('/v2/post/publish/status/fetch/', { publish_id: s.publish_id });
      await setState(file, { status: d.status, error: d.fail_reason || undefined });
    } catch (e) {
      console.error(`status ${file}:`, e.message);
    }
  }
}

// ---------- Clips ----------

// clips/foo.mp4 + optional clips/foo.txt (caption) + clips/foo.product.txt (product to pin)
async function listClips() {
  const names = await fs.readdir(CLIPS_DIR).catch(() => []);
  const state = await readJson(STATE, {});
  const videos = names.filter((n) => VIDEO_TYPES[path.extname(n).toLowerCase()]).sort();
  return Promise.all(videos.map(async (name) => {
    const base = path.join(CLIPS_DIR, path.parse(name).name);
    const read = (f) => fs.readFile(f, 'utf8').then((t) => t.trim(), () => '');
    return {
      name,
      caption: await read(`${base}.txt`),
      product: await read(`${base}.product.txt`),
      state: state[name] ?? null,
    };
  }));
}

// ---------- HTTP ----------

const PAGE = await fs.readFile(new URL('./index.html', import.meta.url), 'utf8');

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const route = `${req.method} ${url.pathname}`;

  try {
    if (req.headers.host === PUBLIC_HOST && route !== 'GET /callback') return send(404, { error: 'not found' });

    if (route === 'GET /') return send(200, PAGE, 'text/html');

    if (route === 'GET /login') {
      const state = crypto.randomBytes(16).toString('hex');
      pendingLogins.add(state);
      const auth = new URL('https://www.tiktok.com/v2/auth/authorize/');
      auth.search = new URLSearchParams({
        client_key: TIKTOK_CLIENT_KEY, scope: SCOPES, response_type: 'code', redirect_uri: REDIRECT_URI, state,
      });
      res.writeHead(302, { Location: auth.toString() });
      return res.end();
    }

    if (route === 'GET /callback') {
      const q = url.searchParams;
      if (q.get('error')) return send(400, `TikTok: ${q.get('error')} ${q.get('error_description') ?? ''}`, 'text/plain');
      if (!pendingLogins.delete(q.get('state'))) return send(400, 'state ไม่ถูกต้อง กรุณาล็อกอินใหม่', 'text/plain');
      await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT_URI });
      res.writeHead(302, { Location: APP_URL });
      return res.end();
    }

    if (route === 'GET /api/clips') {
      await refreshStatuses();
      return send(200, { loggedIn: !!(await readJson(TOKENS, null)), clips: await listClips() });
    }

    if (route === 'POST /api/upload') {
      const file = url.searchParams.get('file');
      const clip = (await listClips()).find((c) => c.name === file);
      if (!clip) return send(404, { error: 'ไม่พบไฟล์' });
      if (clip.state && !FINAL.has(clip.state.status)) return send(409, { error: 'คลิปนี้กำลังส่งอยู่' });
      await accessToken(); // fail fast when not logged in
      await setState(file, { status: 'UPLOADING', publish_id: undefined, error: undefined });
      uploadToInbox(file).then(
        (publish_id) => setState(file, { publish_id, status: 'PROCESSING_UPLOAD' }),
        (e) => setState(file, { status: 'FAILED', error: e.message }),
      );
      return send(202, { ok: true });
    }

    send(404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(500, { error: e.message });
  }
});

// An upload interrupted by a restart can't resume; let the user retry it.
for (const [file, s] of Object.entries(await readJson(STATE, {}))) {
  if (s.status === 'UPLOADING') await setState(file, { status: 'FAILED', error: 'เซิร์ฟเวอร์รีสตาร์ตระหว่างอัปโหลด' });
}

server.listen(Number(PORT), HOST, () => console.log(`TikTok Poster: ${APP_URL}`));
