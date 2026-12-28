/**
 * 말랑기니 컴퍼니 대시보드 · Cloudflare Worker 백엔드 (v10 · 사진 첨부 uploadImage/image 추가)
 * ---------------------------------------------------------------
 * Google Apps Script(apps-script/Code.gs)와 100% 같은 API를 흉내 내는 0원 고속 백엔드입니다.
 * 데이터는 Workers KV 한 곳에 타입별 키로 나눠 저장합니다.
 *
 *   data:approvals · data:todos · data:instructions · data:reports · data:chat · data:events
 *   data:blockedUrls (체험단 3회 누적 반려 · 영구 제외 URL 자동 차단 목록)
 *   img:{id} (압축된 첨부 사진)
 *   data:updatedAt (마지막 쓰기 시각, ISO)
 *
 * API (모두 JSON)
 *   GET  ?action=ping&token=...      연결 확인 → { ok:true, message:"pong" }
 *   GET  ?action=load&token=...      전체 읽기 → { ok:true, updatedAt, data:{approvals,todos,instructions,reports,chat,events} }
 *   GET  ?action=help               사용법
 *   POST { action:"upsert", type:"approval", item:{...}, token:"..." }
 *   POST { action:"delete", type:"approval", id:"ap-261129-toto-01", token:"..." }
 *   POST { action:"saveAll", data:{...}, token:"..." }
 *   토큰이 틀리면 { ok:false, error:"unauthorized" } (HTTP 403)
 *
 * 본문은 application/json 과 text/plain(charset=utf-8) 둘 다 받습니다.
 * 모든 응답(OPTIONS 포함)에 CORS 헤더가 붙습니다.
 */

/* 보안 토큰은 공개 코드에 적지 않고 Cloudflare Worker Secret(env.SECRET_TOKEN)으로 관리합니다. */

const TYPES = ['approvals', 'todos', 'instructions', 'reports', 'chat', 'events'];

const TYPE_ALIAS = {
  approval: 'approvals', approvals: 'approvals', '결재': 'approvals', '결재함': 'approvals',
  todo: 'todos', todos: 'todos', '할일': 'todos',
  instruction: 'instructions', instructions: 'instructions', '지시사항': 'instructions',
  report: 'reports', reports: 'reports', '작업로그': 'reports', '작업일지': 'reports',
  chat: 'chat', chats: 'chat', '회의실': 'chat', '건의': 'chat', '건의사항': 'chat', '대화': 'chat',
  event: 'events', events: 'events', '일정': 'events', '달력': 'events'
};

const ID_PREFIX = { approvals: 'ap', todos: 'td', instructions: 'in', reports: 'rp', chat: 'ch', events: 'ev' };

const CATEGORIES = ['보고', '요청 사항', '결재 사항', '건의'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

/* ============================ 입구 ============================ */

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }
    if (request.method !== 'GET' && request.method !== 'POST') {
      return json({ ok: false, message: 'GET 또는 POST 로 불러 주세요.' }, 405);
    }
    try {
      if (request.method === 'GET') return await handleGet(request, env);
      return await handlePost(request, env);
    } catch (err) {
      return json({ ok: false, message: String((err && err.message) || err) }, 500);
    }
  }
};

async function handleGet(request, env) {
  const url = new URL(request.url);
  const token = url.searchParams.get('token') || '';
  const action = url.searchParams.get('action') || 'load';

  if (action === 'help') {
    return json({
      ok: true,
      message: 'GET ?action=load | ping, POST {action:"upsert"|"delete"|"saveAll"}',
      backend: 'cloudflare-workers-kv',
      types: 'approval · todo · instruction · report · chat · event (한글: 결재함·할일·지시사항·작업로그·회의실·일정)',
      idRule: '접두어-YYMMDD-작성자-순번  예) ap-261129-sarang-01 · 회의실 예) ch-261129-anna-01 · 일정 예) ev-261129-anna-01',
      categories: '보고 · 요청 사항 · 결재 사항 · 건의(approvals 의 category)'
    });
  }

  if (action === 'image') {
    const id = str(url.searchParams.get('id'));
    if (!id || !/^img-[a-z0-9-]+$/i.test(id)) return new Response('Not found', { status: 404, headers: CORS });
    const raw = await env.MALLANG_DESK_KV.get('img:' + id);
    if (!raw) return new Response('Not found', { status: 404, headers: CORS });
    const m = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
    if (!m) return new Response('Invalid image', { status: 500, headers: CORS });
    const bin = Uint8Array.from(atob(m[2]), function (c) { return c.charCodeAt(0); });
    return new Response(bin, {
      status: 200,
      headers: Object.assign({ 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000' }, CORS)
    });
  }

  if (!tokenOk(token, env)) return unauthorized();

  if (action === 'ping') {
    const updatedAt = await env.MALLANG_DESK_KV.get('data:updatedAt');
    return json({ ok: true, message: 'pong', version: '1.7.0-cf', types: TYPES, updatedAt: updatedAt || null });
  }
  if (action === 'blocked') {
    const blockedUrls = await readBlocked(env);
    return json({ ok: true, blockedUrls });
  }
  if (action === 'load') {
    const [data, blockedUrls, updatedAt] = await Promise.all([
      readAll(env),
      readBlocked(env),
      env.MALLANG_DESK_KV.get('data:updatedAt')
    ]);
    return json({ ok: true, data, blockedUrls, updatedAt: updatedAt || null });
  }
  return json({ ok: false, message: '알 수 없는 action 입니다: ' + action });
}

async function handlePost(request, env) {
  let payload;
  try {
    payload = await parseBody(request);
  } catch (err) {
    return json({ ok: false, message: '요청 본문을 읽지 못했어요: ' + String(err) });
  }

  const url = new URL(request.url);
  const token = payload && payload.token !== undefined ? payload.token : (url.searchParams.get('token') || '');
  if (!tokenOk(token, env)) return unauthorized();

  const action = payload.action || 'upsert';

  if (action === 'ping') return json({ ok: true, message: 'pong' });

  if (action === 'uploadImage') {
    const dataUrl = str(payload.dataUrl);
    if (!/^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)) {
      return json({ ok: false, message: '올바른 이미지 형식이 아니에요.' }, 400);
    }
    if (dataUrl.length > 2 * 1024 * 1024) {
      return json({ ok: false, message: '사진 용량이 너무 커요(압축 후 1.5MB 이하만 가능).' }, 400);
    }
    const rnd = Math.random().toString(36).slice(2, 8);
    const id = 'img-' + seoulYYMMDD() + '-' + rnd;
    await env.MALLANG_DESK_KV.put('img:' + id, dataUrl);
    const imgUrl = url.origin + '/?action=image&id=' + id;
    return json({ ok: true, id, url: imgUrl });
  }

  if (action === 'saveAll') {
    const data = payload.data || {};
    await writeAll(env, data);
    const updatedAt = await touch(env);
    return json({ ok: true, updatedAt });
  }

  if (action === 'upsert') {
    const type = resolveType(payload.type);
    if (!type) return json({ ok: false, message: 'type 은 approval / todo / instruction / report / chat / event 중 하나여야 해요.' });
    const items = await readType(env, type);
    const item = normalizeItem(type, payload.item || payload.data || {}, items);
    const idx = items.findIndex(function (x) { return String(x.id) === String(item.id); });
    const prev = idx >= 0 ? items[idx] : null;

    if (type === 'approvals' && item.category === '결재 사항' && item.link) {
      const blocked = await readBlocked(env);
      const key = canonicalUrl(item.link);
      const entry = key ? blocked[key] : null;
      if (!prev && entry && isUrlBlocked(entry)) {
        return json({
          ok: false,
          blocked: true,
          code: 'URL_BLOCKED',
          message: '반려 누적 3회 또는 영구 제외로 차단된 공고 URL이에요.',
          url: item.link
        });
      }
      const changed = updateBlockedOnDecision(blocked, prev, item);
      if (changed) await writeBlocked(env, blocked);
    }

    if (idx >= 0) items[idx] = item; else items.push(item);
    await env.MALLANG_DESK_KV.put('data:' + type, JSON.stringify(items));
    const updatedAt = await touch(env);
    return json({ ok: true, updatedAt, id: item.id, item });
  }

  if (action === 'delete') {
    const type = resolveType(payload.type);
    if (!type) return json({ ok: false, message: 'type 은 approval / todo / instruction / report / chat / event 중 하나여야 해요.' });
    const items = await readType(env, type);
    const next = items.filter(function (x) { return String(x.id) !== String(payload.id); });
    const removed = next.length !== items.length;
    if (removed) await env.MALLANG_DESK_KV.put('data:' + type, JSON.stringify(next));
    const updatedAt = await touch(env);
    return json({ ok: true, removed, updatedAt });
  }

  return json({ ok: false, message: '알 수 없는 action 입니다: ' + action });
}

/* ============================ 보안 ============================ */

function tokenOk(given, env) {
  const expected = env && env.SECRET_TOKEN ? String(env.SECRET_TOKEN) : '';
  if (!expected) return false;
  return String(given || '') === expected;
}
function unauthorized() {
  return json({ ok: false, error: 'unauthorized', message: '보안 토큰이 맞지 않아요.' }, 403);
}

/* ============================ 저장소 ============================ */

async function readType(env, type) {
  const raw = await env.MALLANG_DESK_KV.get('data:' + type);
  let list = [];
  if (raw) {
    try { list = JSON.parse(raw); } catch (e) { list = []; }
  }
  if (!Array.isArray(list)) list = [];
  return list.map(function (item) { return normalizeItem(type, item, list); });
}

async function readAll(env) {
  const out = {};
  const lists = await Promise.all(TYPES.map(function (t) { return readType(env, t); }));
  TYPES.forEach(function (t, i) { out[t] = lists[i]; });
  return out;
}

async function writeAll(env, data) {
  const jobs = TYPES.map(function (type) {
    const items = Array.isArray(data[type]) ? data[type] : [];
    const normalized = items.map(function (item) { return normalizeItem(type, item, items); });
    return env.MALLANG_DESK_KV.put('data:' + type, JSON.stringify(normalized));
  });
  await Promise.all(jobs);
}

async function touch(env) {
  const now = new Date().toISOString();
  await env.MALLANG_DESK_KV.put('data:updatedAt', now);
  return now;
}

/* ============================ 반려 URL 차단 ============================ */

async function readBlocked(env) {
  const raw = await env.MALLANG_DESK_KV.get('data:blockedUrls');
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (e) {
    return {};
  }
}

async function writeBlocked(env, blocked) {
  await env.MALLANG_DESK_KV.put('data:blockedUrls', JSON.stringify(blocked || {}));
}

function canonicalUrl(rawUrl) {
  const s = str(rawUrl);
  if (!s) return '';
  try {
    const u = new URL(s);
    const path = u.pathname.replace(/\/+$/, '');
    return u.hostname.toLowerCase() + path + (u.search || '');
  } catch (e) {
    return s.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  }
}

function isPermanentReject(memo) {
  return /영구\s*제외/.test(str(memo));
}

function isUrlBlocked(entry) {
  return Boolean(entry && (entry.permanent === true || (entry.count || 0) >= 3));
}

function updateBlockedOnDecision(blocked, prev, next) {
  const key = canonicalUrl(next.link || (prev && prev.link));
  if (!key) return false;
  const now = new Date().toISOString();
  const wasRejected = Boolean(prev && prev.status === 'rejected');
  const nowRejected = next.status === 'rejected';
  const wasPerm = wasRejected && isPermanentReject(prev.memo);
  const nowPerm = nowRejected && isPermanentReject(next.memo);

  if (!wasRejected && nowRejected) {
    const entry = blocked[key] || { url: next.link, count: 0, permanent: false, lastId: '', updatedAt: now };
    entry.url = next.link || entry.url;
    entry.count = (entry.count || 0) + 1;
    if (nowPerm) entry.permanent = true;
    entry.lastId = next.id;
    entry.updatedAt = now;
    blocked[key] = entry;
    return true;
  }

  if (wasRejected && !nowRejected) {
    const entry = blocked[key];
    if (!entry) return false;
    entry.count = Math.max(0, (entry.count || 1) - 1);
    if (wasPerm) entry.permanent = false;
    entry.updatedAt = now;
    if (entry.count <= 0 && !entry.permanent) delete blocked[key];
    return true;
  }

  if (wasRejected && nowRejected && wasPerm !== nowPerm) {
    const entry = blocked[key] || { url: next.link, count: 1, permanent: false, lastId: next.id, updatedAt: now };
    entry.permanent = nowPerm;
    entry.updatedAt = now;
    blocked[key] = entry;
    return true;
  }

  return false;
}

/* ============================ 값 변환 ============================ */

function normalizeItem(type, item, existing) {
  const now = new Date().toISOString();
  item = item || {};
  let out;
  if (type === 'approvals') {
    out = {
      id: str(item.id),
      category: category(item.category),
      title: str(item.title) || '제목 없음',
      from: str(item.from) || 'toto',
      date: str(item.date) || now,
      fields: normalizeFields(item.fields),
      link: str(item.link),
      image: str(item.image),
      unread: bool(item.unread),
      status: str(item.status) || 'pending',
      memo: str(item.memo),
      decidedAt: str(item.decidedAt),
      createdAt: str(item.createdAt) || str(item.date) || now,
      deadline: dateOnly(item.deadline)
    };
  } else if (type === 'todos') {
    out = {
      id: str(item.id),
      time: str(item.time),
      title: str(item.title) || '할 일',
      member: str(item.member) || 'toto',
      tag: str(item.tag),
      status: str(item.status) || 'pending',
      reason: str(item.reason),
      doneAt: str(item.doneAt),
      createdAt: str(item.createdAt) || now
    };
  } else if (type === 'reports') {
    out = {
      id: str(item.id),
      date: dateOnly(item.date) || seoulToday(),
      agent: str(item.agent) || 'toto',
      task: str(item.task) || '작업',
      status: str(item.status) || 'done',
      target: str(item.target),
      result: str(item.result),
      remaining: str(item.remaining),
      updatedAt: str(item.updatedAt) || now
    };
  } else if (type === 'chat') {
    out = {
      id: str(item.id),
      date: str(item.date) || now,
      sender: str(item.sender) || 'anna',
      kind: str(item.kind) === 'suggestion' || str(item.kind) === '건의' ? 'suggestion' : 'chat',
      target: str(item.target) || 'all',
      message: str(item.message),
      image: str(item.image),
      status: chatStatus(item.status),
      updatedAt: str(item.updatedAt) || now
    };
  } else if (type === 'events') {
    out = {
      id: str(item.id),
      date: dateOnly(item.date) || seoulToday(),
      time: timeOnly(item.time),
      title: str(item.title) || '일정',
      memo: str(item.memo),
      kind: eventKind(item.kind),
      done: bool(item.done),
      updatedAt: str(item.updatedAt) || now
    };
  } else {
    out = {
      id: str(item.id),
      member: str(item.member) || 'toto',
      text: str(item.text),
      image: str(item.image),
      done: bool(item.done),
      createdAt: str(item.createdAt) || now
    };
  }
  if (!out.id) out.id = newId(type, agentOf(type, out), existing || []);
  return out;
}

function normalizeFields(fields) {
  if (typeof fields === 'string') return textToFields(fields);
  if (!Array.isArray(fields)) return [];
  return fields.map(function (f) {
    if (typeof f === 'string') {
      const idx = f.indexOf(':') >= 0 ? f.indexOf(':') : f.indexOf('：');
      return idx > 0 ? { label: f.slice(0, idx).trim(), value: f.slice(idx + 1).trim() } : { label: '내용', value: f.trim() };
    }
    return { label: str(f && f.label), value: str(f && f.value) };
  });
}
function textToFields(text) {
  const raw = str(text);
  if (!raw) return [];
  return raw.split('\n').filter(function (line) { return line.trim(); }).map(function (line) {
    let idx = line.indexOf(':');
    if (idx < 0) idx = line.indexOf('：');
    if (idx > 0) return { label: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() };
    return { label: '내용', value: line.trim() };
  });
}

/** 협업 ID: 접두어-YYMMDD-작성자-순번 (예: ap-261129-sarang-01) */
function newId(type, agent, existing) {
  const prefix = ID_PREFIX[type] + '-' + seoulYYMMDD() + '-' + String(agent || 'toto').replace(/[^a-z0-9]/gi, '').toLowerCase() + '-';
  let max = 0;
  (existing || []).forEach(function (it) {
    const s = String((it && it.id) || '');
    if (s.indexOf(prefix) === 0) {
      const n = parseInt(s.slice(prefix.length), 10);
      if (!isNaN(n) && n > max) max = n;
    }
  });
  const seq = max + 1;
  return prefix + (seq < 10 ? '0' + seq : String(seq));
}

function agentOf(type, item) {
  if (type === 'approvals') return item.from || 'toto';
  if (type === 'reports') return item.agent || 'toto';
  if (type === 'chat') return item.sender || 'anna';
  if (type === 'events') return item.member || item.owner || 'anna';
  return item.member || 'toto';
}

function bool(v) {
  return v === true || v === 'TRUE' || v === 'true' || v === 1 || v === '1';
}
function category(v) {
  const s = str(v);
  if (!s) return '보고';
  if (s === 'suggestion' || s === 'suggest' || s === 'Suggestion') return '건의';
  return s;
}
function chatStatus(v) {
  const s = str(v);
  return ['open', 'adopted', 'passed', 'resolved'].indexOf(s) >= 0 ? s : 'open';
}
/** 일정 종류: personal(개인) · team(회사) · event(행사) — 기본 personal */
function eventKind(v) {
  const s = str(v).toLowerCase();
  return ['personal', 'team', 'event'].indexOf(s) >= 0 ? s : 'personal';
}
/** 시각: "19:30" · "9시 5분" · "1930" → "HH:MM", 비어 있으면 '' */
function timeOnly(v) {
  const s = str(v);
  if (!s) return '';
  const m = s.match(/^(\d{1,2})\s*[:.시]\s*(\d{1,2})/);
  if (m) {
    const h = parseInt(m[1], 10);
    const mi = parseInt(m[2], 10);
    if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return ('0' + h).slice(-2) + ':' + ('0' + mi).slice(-2);
    return s;
  }
  const m2 = s.match(/^(\d{3,4})$/);
  if (m2) {
    const n = ('0000' + m2[1]).slice(-4);
    const h = parseInt(n.slice(0, 2), 10);
    const mi = parseInt(n.slice(2), 10);
    if (h >= 0 && h <= 23 && mi >= 0 && mi <= 59) return n.slice(0, 2) + ':' + n.slice(2);
  }
  return s;
}
function str(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}
function dateOnly(v) {
  const s = str(v);
  if (!s) return '';
  const m = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  return s;
}
function resolveType(t) {
  const key = String(t || '').trim();
  return TYPE_ALIAS[key] || TYPE_ALIAS[key.toLowerCase()] || null;
}

/** 한국 시간 기준 날짜·시각 (Workers 는 UTC 로 돕니다) */
function seoulParts() {
  const now = new Date(Date.now() + 9 * 3600 * 1000);
  return {
    yy: String(now.getUTCFullYear()).slice(-2),
    mm: ('0' + (now.getUTCMonth() + 1)).slice(-2),
    dd: ('0' + now.getUTCDate()).slice(-2),
    yyyy: String(now.getUTCFullYear()),
    M: ('0' + (now.getUTCMonth() + 1)).slice(-2),
    D: ('0' + now.getUTCDate()).slice(-2)
  };
}
function seoulYYMMDD() { const p = seoulParts(); return p.yy + p.mm + p.dd; }
function seoulToday() { const p = seoulParts(); return p.yyyy + '-' + p.M + '-' + p.D; }

async function parseBody(request) {
  const raw = await request.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (e) {
    // 폼 인코딩(payload=...)으로 온 경우도 받아 줍니다.
    try {
      const params = new URLSearchParams(raw);
      if (params.get('payload')) return JSON.parse(params.get('payload'));
    } catch (ignore) {}
    throw new Error('JSON 형식이 아니에요.');
  }
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS)
  });
}
