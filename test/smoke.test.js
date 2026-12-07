// Local verification of the data lake using Miniflare (real D1 + R2 bindings).
// Run:  npm test   (node --test test/)
import { Miniflare } from 'miniflare';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { createHash } from 'node:crypto';
import { signJwt, signServiceToken, signT4 } from '../gateway/lib/jwt.js';
import { hashPassword } from '../src/lib/password.js';

const KEY = 'test-internal-key';
const BASE = 'https://data.kapibala.icu';

// B1 test keys: gateway-signed JWT verified by the lake with the public key.
const KP = generateKeyPairSync('ed25519');
const PRIV_PEM = KP.privateKey.export({ type: 'pkcs8', format: 'pem' });
const PUB_RAW_B64 = KP.publicKey.export({ format: 'jwk' }).x; // base64url raw 32 bytes

const mf = new Miniflare({
  modules: true,
  scriptPath: path.resolve('dist/test-bundle.mjs'),
  d1Databases: {
    DB: 'cloudflarepool',
  },
  r2Buckets: {
    BUCKET: 'cloudflarepool',
  },
  bindings: { INTERNAL_KEY: KEY, ALLOW_SETUP: '1', JWT_PUBLIC_KEYS: JSON.stringify({ gw1: PUB_RAW_B64 }) },
});

function req(method, p, { body, headers = {}, raw = false } = {}) {
  return mf.dispatchFetch(BASE + p, {
    method,
    headers: { 'X-Sync-Key': KEY, ...headers },
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
  });
}
async function jres(r) {
  const t = await r.text();
  let body;
  try { body = JSON.parse(t); } catch { body = t; }
  return { status: r.status, body };
}

test.before(async () => {
  const r = await jres(await req('POST', '/__setup'));
  assert.equal(r.status, 200, 'schema setup should succeed');
  // 限流计数跨测试运行可能残留（Miniflare 本地 D1 持久化），先清空保证确定性
  const db = await mf.getD1Database('DB');
  await db.prepare('DELETE FROM rate_limits').run();
});

test('public endpoints need no key', async () => {
  const r = await jres(await mf.dispatchFetch(BASE + '/health', { method: 'GET' }));
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
});

test('guard: missing X-Sync-Key -> 403', async () => {
  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', { method: 'GET' });
  assert.equal(r.status, 403);
});

test('tenant + todo CRUD with per-user isolation', async () => {
  let r = await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', appid: 'wx_x', name: '微家事' } }));
  assert.equal(r.status, 200);

  r = await jres(await req('POST', '/t/weijiashi/todos', { headers: { 'X-User-Id': 'u1' }, body: { id: 't1', title: '买菜', tag: 'shop', shared: true, family_id: 'fam1' } }));
  assert.equal(r.status, 200);

  r = await jres(await req('GET', '/t/weijiashi/todos?owner=me', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 1);
  assert.equal(r.body[0].title, '买菜');

  r = await jres(await req('PUT', '/t/weijiashi/todos/t1', { headers: { 'X-User-Id': 'u1' }, body: { title: '买水果' } }));
  assert.equal(r.status, 200);

  r = await jres(await req('GET', '/t/weijiashi/todos/t1', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.body.title, '买水果');

  // Another user cannot delete u1's todo.
  r = await jres(await req('DELETE', '/t/weijiashi/todos/t1', { headers: { 'X-User-Id': 'u2' } }));
  assert.equal(r.status, 403);

  // owner can delete.
  r = await jres(await req('DELETE', '/t/weijiashi/todos/t1', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
});

test('archive + family/shared aggregation', async () => {
  await jres(await req('POST', '/t/weijiashi/archive', { headers: { 'X-User-Id': 'u1' }, body: { id: 'a1', type: 'todo', payload: { title: '旧任务' }, shared: true, family_id: 'fam1' } }));
  const r = await jres(await req('GET', '/t/weijiashi/family/shared'));
  assert.equal(r.status, 200);
  assert.equal(r.body.archive.length, 1);
  assert.equal(r.body.archive[0].payload.title, '旧任务');
});

// 2026-09-03 起「整篇 sections 文档」（PUT 整个 body 到 /tasks）已被「按项独立存储」替代：
// 每个事务是一行，带 room 分组 / shared / co_edit，可与 todos 同构聚合。旧用例仍在
// 断言已下线的文档契约（PUT /tasks 直接 404），这里改为按项隔离的口径。
test('tasks: per-item rows, per-user isolation', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', appid: 'wx_x', name: '微家事' } }));

  let r = await jres(
    await req('POST', '/t/weijiashi/tasks', {
      headers: { 'X-User-Id': 'u1' },
      body: { id: 'tk1', title: '换空调滤网', room: '客厅', meta: { done: false } },
    })
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.owner, 'u1', 'owner comes from identity header, not body');

  // 自己看得到，且 JSON 列读出来是对象（不是原始字符串）
  r = await jres(await req('GET', '/t/weijiashi/tasks', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
  const mine = r.body.find((x) => x.id === 'tk1');
  assert.ok(mine, 'owner must see own task');
  assert.deepEqual(mine.meta, { done: false }, 'meta parsed on read');
  assert.equal(mine.room, '客厅', 'room grouping preserved');

  // 默认 owner=me：别人看不到
  r = await jres(await req('GET', '/t/weijiashi/tasks', { headers: { 'X-User-Id': 'u2' } }));
  assert.equal(r.body.some((x) => x.id === 'tk1'), false, 'other user must not see it by default');

  // ?owner= 可显式按成员聚合（家庭共享流走这条）
  r = await jres(await req('GET', '/t/weijiashi/tasks?owner=u1', { headers: { 'X-User-Id': 'u2' } }));
  assert.ok(r.body.some((x) => x.id === 'tk1'), 'explicit owner filter aggregates');

  // 非 owner 且未开协作编辑 -> 403；owner 改得动
  r = await jres(await req('PUT', '/t/weijiashi/tasks/tk1', { headers: { 'X-User-Id': 'u2' }, body: { title: '篡改' } }));
  assert.equal(r.status, 403, 'non-owner without co_edit must be rejected');
  r = await jres(await req('PUT', '/t/weijiashi/tasks/tk1', { headers: { 'X-User-Id': 'u1' }, body: { title: '换滤网（客厅）' } }));
  assert.equal(r.status, 200);

  // 删除同样只限 owner
  r = await jres(await req('DELETE', '/t/weijiashi/tasks/tk1', { headers: { 'X-User-Id': 'u2' } }));
  assert.equal(r.status, 403, 'non-owner must not delete');
  r = await jres(await req('DELETE', '/t/weijiashi/tasks/tk1', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
});

test('image upload + fetch (R2)', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const r = await jres(await req('POST', '/t/weijiashi/img', { headers: { 'X-User-Id': 'u1', 'content-type': 'application/json' }, body: { data: png, contentType: 'image/png' } }));
  assert.equal(r.status, 200);
  const key = r.body.key;

  const g = await mf.dispatchFetch(BASE + '/t/weijiashi/img/' + key, { method: 'GET', headers: { 'X-Sync-Key': KEY } });
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await g.arrayBuffer());
  assert.ok(buf.length > 0);
});

test('unknown tenant -> 404', async () => {
  const r = await jres(await req('GET', '/t/nope/todos', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 404);
});

// ===== B1: dual-mode auth (Bearer JWT channel) =====
test('B1: gateway-signed JWT reaches data lake; owner derived from JWT sub', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', appid: 'wx_x', name: '微家事' } }));
  const jwt = signJwt(
    {
      sub: 'u_jwt',
      aid: 'weijiashi',
      tid: 'weijiashi',
      typ: 'wx',
      scp: ['user:read', 'user:write'],
      iss: 'gateway',
      aud: 'data.kapibala.icu',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    PRIV_PEM
  );

  // POST via Bearer (no X-Sync-Key). Body has no owner_openid, so route
  // falls back to the injected x-user-id (= JWT sub).
  const r = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'jt1', title: 'JWT 任务' }),
    })
  );
  assert.equal(r.status, 200);

  const got = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos/jt1', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + jwt },
    })
  );
  assert.equal(got.status, 200);
  assert.equal(got.body.title, 'JWT 任务');
  assert.equal(got.body.owner_openid, 'u_jwt', 'owner must come from JWT sub, not any injected header');

  await jres(await req('DELETE', '/t/weijiashi/todos/jt1', { headers: { 'X-User-Id': 'u_jwt' } }));
});

test('B1: owner_openid sent in request body is ignored (anti-spoof)', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const jwt = signJwt(
    {
      sub: 'u_attacker',
      aid: 'weijiashi',
      tid: 'weijiashi',
      typ: 'wx',
      scp: ['user:read', 'user:write'],
      iss: 'gateway',
      aud: 'data.kapibala.icu',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    PRIV_PEM
  );

  // Attacker tries to attribute the row to someone else via body.owner_openid.
  const r = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'attack1', title: 'x', owner_openid: 'victim_openid' }),
    })
  );
  assert.equal(r.status, 200);

  const got = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos/attack1', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + jwt },
    })
  );
  assert.equal(got.status, 200);
  assert.equal(
    got.body.owner_openid,
    'u_attacker',
    'body.owner_openid must be ignored; ownership comes from the token, never the client'
  );

  await jres(await req('DELETE', '/t/weijiashi/todos/attack1', { headers: { 'X-User-Id': 'u_attacker' } }));
});

test('B1: unknown-kid / tampered JWT -> 401', async () => {
  const jwt = signJwt(
    { sub: 'x', tid: 'weijiashi', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM,
    { kid: 'unknown-kid' }
  );
  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + jwt },
  });
  assert.equal(r.status, 401);
});

test('B1: JWT with wrong tenant -> 403', async () => {
  const jwt = signJwt(
    { sub: 'x', tid: 'other-tenant', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM
  );
  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + jwt },
  });
  assert.equal(r.status, 403);
});

// ===== Phase 1: app dimension (app_id + tenant_id) =====
test('Phase1: app registry + app-scoped tenant CRUD', async () => {
  let r = await jres(await req('POST', '/v1/a', { body: { app_id: 'demo', name: 'Demo App', owner: 'weijiashi' } }));
  assert.equal(r.status, 200, 'create app');

  r = await jres(await req('GET', '/v1/a/demo'));
  assert.equal(r.status, 200);
  assert.equal(r.body.app_id, 'demo');
  assert.equal(r.body.status, 'active');

  // create a tenant bound to the app
  r = await jres(await req('POST', '/v1/a/demo/tenants', { body: { tenant_id: 'demo-tenant-1', name: 'Demo Tenant' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.app_id, 'demo');

  // list tenants of the app
  r = await jres(await req('GET', '/v1/a/demo/tenants'));
  assert.equal(r.status, 200);
  assert.ok(r.body.some((t) => t.tenant_id === 'demo-tenant-1'), 'tenant should be listed under its app');
});

test('Phase1: JWT with wrong app (aid mismatch) -> 403', async () => {
  // Ensure weijiashi resolves to app weijiashi deterministically.
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const jwt = signJwt(
    { sub: 'x', aid: 'other-app', tid: 'weijiashi', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM
  );
  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + jwt },
  });
  assert.equal(r.status, 403, 'app dimension mismatch must be rejected');
});

test('Phase1: legacy JWT without aid still passes (no regression)', async () => {
  // A token emitted before Phase 1 carries no `aid`; it must NOT be rejected
  // on the existing mini-program path.
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const jwt = signJwt(
    { sub: 'u_legacy', tid: 'weijiashi', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM
  );
  const r = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'legacy1', title: 'legacy task' }),
    })
  );
  assert.equal(r.status, 200, 'legacy token (no aid) must still reach the lake');
  await jres(await req('DELETE', '/t/weijiashi/todos/legacy1', { headers: { 'X-User-Id': 'u_legacy' } }));
});

test('Phase1: generic collection CRUD + owner isolation', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));

  // register a collection schema for the app
  let r = await jres(await req('POST', '/v1/a/weijiashi/collections', { body: { collection: 'notes', schema_json: { fields: { text: 'string' } } } }));
  assert.equal(r.status, 200);
  r = await jres(await req('GET', '/v1/a/weijiashi/collections'));
  assert.equal(r.status, 200);
  assert.ok(r.body.some((c) => c.collection === 'notes'), 'collection schema should be registered');

  // generic CRUD under /t/:tenant/c/:collection
  r = await jres(await req('POST', '/t/weijiashi/c/notes', { headers: { 'X-User-Id': 'u1' }, body: { id: 'n1', doc: { text: 'hello' } } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.app, 'weijiashi', 'app_id must be resolved from the tenant');

  r = await jres(await req('GET', '/t/weijiashi/c/notes?owner=me', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 1);
  assert.equal(r.body[0].doc.text, 'hello');

  r = await jres(await req('PUT', '/t/weijiashi/c/notes/n1', { headers: { 'X-User-Id': 'u1' }, body: { doc: { text: 'world' } } }));
  assert.equal(r.status, 200);

  r = await jres(await req('GET', '/t/weijiashi/c/notes/n1', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.body.doc.text, 'world');

  // owner isolation
  r = await jres(await req('DELETE', '/t/weijiashi/c/notes/n1', { headers: { 'X-User-Id': 'u2' } }));
  assert.equal(r.status, 403);
  r = await jres(await req('DELETE', '/t/weijiashi/c/notes/n1', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
});

// ===== Phase 2 (B2): T3 service keys (symmetric HMAC) =====
test('B2: issue api_key, sign service token, reach data lake via HMAC', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read', 'data:write'] } }));
  assert.equal(issued.status, 200);
  assert.ok(issued.body.raw_secret, 'raw_secret must be returned once');
  assert.ok(issued.body.kid, 'kid returned');

  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read', 'data:write'],
  });

  // service token reaches the lake through the dualGuard service branch.
  const r = await jres(
    await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'svc1', title: 'service task' }),
    })
  );
  assert.equal(r.status, 200, 'service token must reach the lake');
  await jres(await req('DELETE', '/t/weijiashi/todos/svc1', { headers: { 'X-User-Id': issued.body.id } }));
});

test('B2: tenant_bound key rejects wrong tenant, allows its own', async () => {
  const issued = await jres(
    await req('POST', '/v1/a/weijiashi/keys', { body: { tenant_bound: true, tenant_id: 'weijiashi', scope: ['data:read'] } })
  );
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    tenantId: 'weijiashi',
    scope: ['data:read'],
  });

  const bad = await mf.dispatchFetch(BASE + '/t/other-tenant/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(bad.status, 403, 'tenant_bound key must reject other tenants');

  const ok = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(ok.status, 200, 'tenant_bound key must allow its own tenant');
});

test('B2: revoked key is rejected', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read'] } }));
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read'],
  });

  const rev = await jres(await req('POST', `/v1/a/weijiashi/keys/${issued.body.id}/revoke`));
  assert.equal(rev.status, 200);

  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(r.status, 401, 'revoked key must be rejected');
});

test('B2: rotation keeps old kid valid during grace period', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read'] } }));
  const oldKid = issued.body.kid;
  const oldToken = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read'],
    kid: oldKid,
  });

  const rot = await jres(await req('POST', `/v1/a/weijiashi/keys/${issued.body.id}/rotate`));
  assert.equal(rot.status, 200);
  assert.notEqual(rot.body.kid, oldKid, 'new kid after rotation');

  // old kid still valid (grace period)
  const oldR = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + oldToken },
  });
  assert.equal(oldR.status, 200, 'old kid valid during grace period');
});

// ===== Scope enforcement (T3) — closes the design §8 technical debt =====
// A service key's scope (data:read / data:write / data:*) must be enforced by
// the lake, not just declared in the MCP tool layer.
test('Scope: read-only service key can read but NOT write (403)', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read'] } }));
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read'],
  });

  const read = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(read.status, 200, 'data:read key must be allowed to read');

  const write = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'must-fail' }),
  });
  assert.equal(write.status, 403, 'data:read key must be forbidden from writing');
});

test('Scope: write-only service key can write but NOT read (least privilege)', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:write'] } }));
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:write'],
  });

  const write = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'scope_w1', title: 'scope write' }),
  });
  assert.equal(write.status, 200, 'data:write key must be allowed to write');
  await jres(await req('DELETE', '/t/weijiashi/todos/scope_w1', { headers: { 'X-User-Id': issued.body.id } }));

  const read = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(read.status, 403, 'data:write key must be forbidden from reading (strict)');
});

test('Scope: data:* wildcard grants both read and write', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:*'] } }));
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:*'],
  });

  const write = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'scope_w2', title: 'wild' }),
  });
  assert.equal(write.status, 200, 'data:* must be allowed to write');
  await jres(await req('DELETE', '/t/weijiashi/todos/scope_w2', { headers: { 'X-User-Id': issued.body.id } }));

  const read = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + svc },
  });
  assert.equal(read.status, 200, 'data:* must be allowed to read');
});

test('Scope: service token cannot manage platform resources (mint keys)', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read'] } }));
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read'],
  });
  const r = await mf.dispatchFetch(BASE + '/v1/a/weijiashi/keys', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: ['data:read'] }),
  });
  assert.equal(r.status, 403, 'service token must not be able to mint new keys');
});

test('B2: /internal/account/verify rejects unknown user', async () => {
  const r = await jres(await req('POST', '/internal/account/verify', { body: { email: 'nobody@example.com', password: 'x' } }));
  assert.equal(r.status, 401, 'unknown user must be rejected');
});

// ===== Phase 3 (B3): T4 admin read-only dashboard =====
test('Phase3: T4 admin reads /admin/stats for own tenant', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  await jres(await req('POST', '/t/weijiashi/todos', { headers: { 'X-User-Id': 'u1' }, body: { id: 'pa1', title: 'admin-visible' } }));

  const t4 = signT4({ sub: 'adm1', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const r = await jres(
    await mf.dispatchFetch(BASE + '/admin/stats', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + t4 },
    })
  );
  assert.equal(r.status, 200, 'T4 must reach /admin/stats');
  assert.equal(r.body.scope, 'tenant');
  assert.equal(r.body.counts.todos, 1, 'stats must reflect seeded todo');
  assert.equal(r.body.tenant.tenant_id, 'weijiashi');

  // 事务计数必须读活的 tasks 表（2026-12-08 前读的是死表 tasks_doc，恒 0）
  await jres(await req('POST', '/t/weijiashi/tasks', { headers: { 'X-User-Id': 'u1' }, body: { id: 'pa_task1', title: '统计可见' } }));
  const r2 = await jres(await mf.dispatchFetch(BASE + '/admin/stats', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.counts.tasks, 1, 'stats.tasks must count live tasks rows');

  await jres(await req('DELETE', '/t/weijiashi/tasks/pa_task1', { headers: { 'X-User-Id': 'u1' } }));
  await jres(await req('DELETE', '/t/weijiashi/todos/pa1', { headers: { 'X-User-Id': 'u1' } }));
});

test('Phase3: T2 token cannot reach /admin (403)', async () => {
  const t2 = signJwt(
    { sub: 'u2', aid: 'weijiashi', tid: 'weijiashi', typ: 'account', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM
  );
  const r = await mf.dispatchFetch(BASE + '/admin/stats', {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + t2 },
  });
  assert.equal(r.status, 403, 'non-admin token must be rejected from /admin');
});

// ===== Phase 3 (B3): T4 admin — Account & Key Center =====
// 列表按隐私设计脱敏邮箱（maskText：留首字符），旧用例断言明文会红。口径改为：
// 按 id 认人 + 断言一定是脱敏形态 + 明文永不出现在响应里。
test('Phase3: T4 lists users of own tenant (email masked) + disable/enable', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const db = await mf.getD1Database('DB');
  await db
    .prepare('INSERT INTO users (id, tenant_id, email, status, provider, created_at) VALUES (?,?,?,?,?,?)')
    .bind('u_adm_1', 'weijiashi', 'member@weijiashi.app', 'active', 'native', Date.now())
    .run();
  await db
    .prepare('INSERT INTO users (id, tenant_id, email, status, provider, created_at) VALUES (?,?,?,?,?,?)')
    .bind('u_foreign', 'othercorp', 'foreign@othercorp.app', 'active', 'native', Date.now())
    .run();

  const t4 = signT4({ sub: 'adm1', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });

  let r = await jres(await mf.dispatchFetch(BASE + '/admin/users', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));
  const seeded = r.body.find((u) => u.id === 'u_adm_1');
  assert.ok(seeded, 'seeded user must appear');
  assert.match(seeded.email, /^m\*+$/, `email must be masked, got ${seeded.email}`);
  assert.ok(
    !r.body.some((u) => String(u.email ?? '').includes('@')),
    'no domain part may leak from the user list'
  );
  assert.ok(!r.body.some((u) => u.id === 'u_foreign'), 'other tenants must not be listed');

  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/users/u_adm_1/status', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    })
  );
  assert.equal(r.status, 200);
  let row = await db.prepare('SELECT status FROM users WHERE id=?').bind('u_adm_1').first();
  assert.equal(row.status, 'disabled', 'user must be disabled');

  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/users/u_adm_1/status', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    })
  );
  assert.equal(r.status, 200);

  // 跨租户改状态必须被拒（列表不显示只是 UI，接口本身也要收口）
  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/users/u_foreign/status', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    })
  );
  assert.equal(r.status, 404, 'cross-tenant status change must be rejected');
  row = await db.prepare('SELECT status FROM users WHERE id=?').bind('u_foreign').first();
  assert.equal(row.status, 'active', 'foreign user must be untouched');

  await db.prepare('DELETE FROM users WHERE id IN (?,?)').bind('u_adm_1', 'u_foreign').run();
});

test('Phase3: T4 lists + issues + revokes service keys', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const t4 = signT4({ sub: 'adm1', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });

  let r = await jres(await mf.dispatchFetch(BASE + '/admin/keys', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));

  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/keys', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: ['data:read', 'data:write'] }),
    })
  );
  assert.equal(r.status, 200);
  assert.ok(r.body.raw_secret, 'raw_secret returned once');
  assert.equal(r.body.tenant_bound, true);
  assert.equal(r.body.tenant_id, 'weijiashi');
  const kid = r.body.id;

  r = await jres(await mf.dispatchFetch(BASE + '/admin/keys', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.ok(r.body.some((k) => k.id === kid), 'issued key must be listed');

  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/keys/' + kid + '/revoke', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4 },
    })
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'revoked');
});

test('Phase3: T4 self password change (wrong old -> 401, correct old -> 200)', async () => {
  const db = await mf.getD1Database('DB');
  const oldPwd = 'OldPass1234';
  const newPwd = 'NewPass5678';
  const hash = await hashPassword(oldPwd);
  await db
    .prepare('INSERT INTO admin_accounts (id, app_id, tenant_id, email, pwd_hash, role, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind('adm_self', 'weijiashi', 'weijiashi', 'self@weijiashi.app', hash, 'tenant', 'active', Date.now())
    .run();

  const t4 = signT4({ sub: 'adm_self', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });

  let r = await jres(
    await mf.dispatchFetch(BASE + '/admin/me/password', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ old_password: 'WrongPass', new_password: newPwd }),
    })
  );
  assert.equal(r.status, 401, 'wrong old password must be rejected');

  r = await jres(
    await mf.dispatchFetch(BASE + '/admin/me/password', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' },
      body: JSON.stringify({ old_password: oldPwd, new_password: newPwd }),
    })
  );
  assert.equal(r.status, 200, 'correct old password must allow change');

  const row = await db.prepare('SELECT pwd_hash FROM admin_accounts WHERE id=?').bind('adm_self').first();
  assert.notEqual(row.pwd_hash, hash, 'pwd_hash must be updated');
  assert.ok(
    typeof row.pwd_hash === 'string' && /^[0-9a-f]{32}\$\d+\$[0-9a-f]+$/.test(row.pwd_hash),
    'new pwd_hash must be a valid non-empty PBKDF2 string (regression: must never be NULL/empty)'
  );

  // 改密后：新密码必须能登录、旧密码失效（account.js pbkdf2Verify 同为 WebCrypto，能验过 me/password 生成的 hash）
  const vNew = await jres(
    await mf.dispatchFetch(BASE + '/internal/admin/verify', {
      method: 'POST',
      headers: { 'X-Sync-Key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'self@weijiashi.app', password: newPwd }),
    })
  );
  assert.equal(vNew.status, 200, 'new password must log in after change');
  const vOld = await jres(
    await mf.dispatchFetch(BASE + '/internal/admin/verify', {
      method: 'POST',
      headers: { 'X-Sync-Key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'self@weijiashi.app', password: oldPwd }),
    })
  );
  assert.equal(vOld.status, 401, 'old password must be invalid after change');

  await db.prepare('DELETE FROM admin_accounts WHERE id=?').bind('adm_self').run();
});

// ===== Phase 3 (B3): T4 Data Browser & Content Management =====
// 数据浏览按隐私设计分了两级权限（旧用例全用 tenant 令牌，改/删必然 403）：
//   tenant   —— 可列表/搜索/导出，但**只读**且内容打码（title 留首字符、JSON 列整体 [已隐藏]）
//   platform —— 可改可删，单行详情回填原文（编辑表单需要真值）
// 因此断言拆成两段，两段都是必须守住的不变量：脱敏不能退化成明文，越权不能放开。
test('Phase3: T4 data browser — tenant 只读且脱敏 / platform 可改可删', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  await jres(await req('POST', '/t/weijiashi/todos', { headers: { 'X-User-Id': 'u1' }, body: { id: 'db1', title: 'browse-me', tag: 'shop' } }));
  await jres(await req('POST', '/t/weijiashi/archive', { headers: { 'X-User-Id': 'u1' }, body: { id: 'db_a1', type: 'todo', payload: { title: '旧' } } }));

  const ten = signT4({ sub: 'adm1', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const plat = signT4({ sub: 'adm_plat', role: 'platform', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const tenHdr = { Authorization: 'Bearer ' + ten };
  const platHdr = { Authorization: 'Bearer ' + plat, 'content-type': 'application/json' };

  // ---- tenant：列表 / 搜索 / 导出（均脱敏）----
  let r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos?limit=20', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 200);
  assert.equal(r.body.table, 'todos');
  const listed = r.body.rows.find((x) => x.id === 'db1');
  assert.ok(listed, 'seeded todo must be listed');
  assert.equal(typeof r.body.total, 'number');
  assert.match(listed.title, /^b\*+$/, `tenant sees masked title, got ${listed.title}`);
  assert.equal(listed.meta, '[已隐藏]', 'json columns are hidden as a whole, not partially');

  // 搜索走原文列，不受脱敏影响
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos?q=browse', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 200);
  assert.ok(r.body.rows.some((x) => x.id === 'db1'), 'search must still find the row');
  assert.ok(!r.body.rows.some((x) => String(x.title).includes('browse-me')), 'search result must stay masked');

  // 导出同样脱敏，且尊重 q 过滤
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/export?q=browse', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 200);
  assert.equal(r.body.count, 1, 'export must respect q filter');
  assert.equal(r.body.rows[0].id, 'db1');
  assert.equal(r.body.truncated, false);
  assert.ok(!JSON.stringify(r.body.rows).includes('browse-me'), 'export must not leak plaintext');

  // 单行详情对 tenant 也脱敏（防其借详情绕过列表脱敏）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 200);
  assert.match(r.body.title, /^b\*+$/, 'single-row detail must stay masked for tenant');

  // 未知表 -> 404（白名单）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/nope', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 404, 'unknown table must 404 (allowlist)');

  // 已删除的死表不能借白名单复活（tasks_doc 2026-12-08 移除）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/tasks_doc', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 404, 'dropped table must not be browsable');

  // 活表 tasks 必须可浏览（2026-12-08 补入白名单）：家事清单的唯一写入路径，
  // 此前只在 /admin/stats 计数、无法排障。room 也是家事内容，须按 maskCols 打码。
  await req('POST', '/t/weijiashi/tasks', {
    headers: { 'X-User-Id': 'u1' },
    body: { id: 'adm_tk1', title: '空调滤网清洗', meta: { text: '客厅空调 · 今天', done: false }, tag: '保养', room: '客厅空调' },
  });
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/tasks?limit=20', { method: 'GET', headers: tenHdr }));
  assert.equal(r.status, 200);
  assert.equal(r.body.table, 'tasks');
  assert.equal(r.body.label, '家事');
  const tkRow = r.body.rows.find((x) => x.id === 'adm_tk1');
  assert.ok(tkRow, 'live tasks rows must be browsable');
  assert.match(tkRow.title, /^空\*+$/, `tenant sees masked task title, got ${tkRow.title}`);
  assert.match(tkRow.room, /^客\*+$/, `room is content too, must be masked, got ${tkRow.room}`);
  assert.equal(tkRow.meta, '[已隐藏]');

  // platform 单行详情给原文（编辑表单回填），且 meta 已解析为对象
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/tasks/adm_tk1', { method: 'GET', headers: platHdr }));
  assert.equal(r.status, 200);
  assert.equal(r.body.title, '空调滤网清洗');
  assert.equal(r.body.room, '客厅空调');
  assert.equal(typeof r.body.meta, 'object', 'meta must arrive parsed for edit form');

  // room 是可编辑字段（排障时修分组），PUT 后必须落库
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/tasks/adm_tk1', {
    method: 'PUT', headers: platHdr, body: JSON.stringify({ room: '主卧空调' }),
  }));
  assert.equal(r.status, 200);
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/tasks/adm_tk1', { method: 'GET', headers: platHdr }));
  assert.equal(r.body.room, '主卧空调', 'editable room must persist');
  await jres(await req('DELETE', '/t/weijiashi/tasks/adm_tk1', { headers: { 'X-User-Id': 'u1' } }));

  // tenant 改/删业务数据 -> 403（且行必须原样）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', {
    method: 'PUT', headers: { ...tenHdr, 'content-type': 'application/json' }, body: JSON.stringify({ title: '篡改' }),
  }));
  assert.equal(r.status, 403, 'tenant must not edit business rows');
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'DELETE', headers: tenHdr }));
  assert.equal(r.status, 403, 'tenant must not delete business rows');

  // ---- platform：改 / 删 ----
  // 列表仍脱敏，但行可见（?tid= 显式限定租户）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos?tid=weijiashi&limit=20', { method: 'GET', headers: platHdr }));
  assert.equal(r.status, 200);
  assert.ok(r.body.rows.some((x) => x.id === 'db1'), 'platform sees the row');

  // 单行详情给原文（编辑表单要回填，存成 "b*****" 就毁了）
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'GET', headers: platHdr }));
  assert.equal(r.status, 200);
  assert.equal(r.body.title, 'browse-me', 'platform detail must be unmasked for editing');

  // 编辑（title + json meta），再读回验证
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', {
    method: 'PUT', headers: platHdr, body: JSON.stringify({ title: 'browse-me-edited', meta: { done: true } }),
  }));
  assert.equal(r.status, 200);
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'GET', headers: platHdr }));
  assert.equal(r.body.title, 'browse-me-edited', 'title must be updated');
  assert.deepEqual(r.body.meta, { done: true }, 'json column must be parsed on read');

  // 只读表（families，editable 为空）即使 platform 也拒绝写
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/families/x', {
    method: 'PUT', headers: platHdr, body: JSON.stringify({ name: '改名' }),
  }));
  assert.equal(r.status, 400, 'read-only table must reject PUT');

  // 删除 + 二次删除 404
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'DELETE', headers: platHdr }));
  assert.equal(r.status, 200);
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/archive_items/db_a1', { method: 'DELETE', headers: platHdr }));
  assert.equal(r.status, 200);
  r = await jres(await mf.dispatchFetch(BASE + '/admin/rows/todos/db1', { method: 'DELETE', headers: platHdr }));
  assert.equal(r.status, 404, 'deleted row must 404 on second delete');
});

// ===== Phase 3 (B3): T4 admin audit log =====
test('Phase3: T4 audit log records mutating actions + role-scoped read', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const db = await mf.getD1Database('DB');
  await db
    .prepare('INSERT INTO users (id, tenant_id, email, status, provider, created_at) VALUES (?,?,?,?,?,?)')
    .bind('u_aud_1', 'weijiashi', 'aud@weijiashi.app', 'active', 'native', Date.now())
    .run();

  const t4 = signT4({ sub: 'adm_aud', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const hdr = { Authorization: 'Bearer ' + t4, 'content-type': 'application/json' };

  // 1) disable a user -> audited
  let r = await jres(await mf.dispatchFetch(BASE + '/admin/users/u_aud_1/status', { method: 'POST', headers: hdr, body: JSON.stringify({ status: 'disabled' }) }));
  assert.equal(r.status, 200);

  // 2) issue a key -> audited
  r = await jres(await mf.dispatchFetch(BASE + '/admin/keys', { method: 'POST', headers: hdr, body: JSON.stringify({ scope: ['data:read'] }) }));
  assert.equal(r.status, 200);
  const keyId = r.body.id;

  // 3) audit log contains both entries, tenant-scoped
  r = await jres(await mf.dispatchFetch(BASE + '/admin/audit?limit=20', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.rows), 'audit rows array');
  assert.ok(r.body.rows.some((x) => x.action === 'user.status' && x.target === 'user:u_aud_1'), 'user.status entry');
  assert.ok(r.body.rows.some((x) => x.action === 'key.issue' && x.target === 'key:' + keyId), 'key.issue entry');
  assert.ok(r.body.rows.every((x) => x.tenant_id === 'weijiashi'), 'tenant-scoped rows');

  // 4) revoke key -> audited; filter by action works
  r = await jres(await mf.dispatchFetch(BASE + '/admin/keys/' + keyId + '/revoke', { method: 'POST', headers: hdr }));
  assert.equal(r.status, 200);
  r = await jres(await mf.dispatchFetch(BASE + '/admin/audit?action=key.revoke', { method: 'GET', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.ok(r.body.rows.some((x) => x.target === 'key:' + keyId), 'key.revoke entry with action filter');

  // 5) T2 (account) cannot read the audit log
  const t2 = signJwt(
    { sub: 'u2', aid: 'weijiashi', tid: 'weijiashi', typ: 'account', iss: 'gateway', aud: 'data.kapibala.icu', exp: Math.floor(Date.now() / 1000) + 3600 },
    PRIV_PEM
  );
  r = await jres(await mf.dispatchFetch(BASE + '/admin/audit', { method: 'GET', headers: { Authorization: 'Bearer ' + t2 } }));
  assert.equal(r.status, 403, 'non-admin must not read audit log');

  await db.prepare('DELETE FROM users WHERE id=?').bind('u_aud_1').run();
});

// ===== Rate limiting (D1-backed fixed window) =====
test('RateLimit: auth verify 5/min per email -> 6th is 429, other email unaffected', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const db = await mf.getD1Database('DB');
  await db
    .prepare("INSERT INTO users (id, tenant_id, email, status, provider, created_at) VALUES ('rl1','weijiashi','rl@weijiashi.app','active','native',?)")
    .bind(Date.now())
    .run();

  let last;
  for (let i = 0; i < 6; i++) {
    const r = await jres(await req('POST', '/internal/account/verify', { body: { email: 'rl@weijiashi.app', password: 'WrongPass1' } }));
    last = r.status;
  }
  assert.equal(last, 429, '6th verify attempt with the same email must be rate limited');

  // 不同邮箱不受影响（未知用户仍 401，而不是 429）
  const other = await jres(await req('POST', '/internal/account/verify', { body: { email: 'other@weijiashi.app', password: 'x' } }));
  assert.equal(other.status, 401, 'different email must not be rate limited');

  // X-Sync-Key 数据通道豁免（不受任何 Bearer 限流影响）
  for (let i = 0; i < 12; i++) {
    const r = await jres(await req('GET', '/t/weijiashi/todos', { headers: { 'X-User-Id': 'u1' } }));
    assert.equal(r.status, 200, 'X-Sync-Key channel must stay unlimited');
  }

  await db.prepare('DELETE FROM users WHERE id=?').bind('rl1').run();
  await db.prepare('DELETE FROM rate_limits').run();
});

test('RateLimit: service key over write limit -> 429 (pre-seeded counter)', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read', 'data:write'] } }));
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read', 'data:write'],
  });

  // 预置计数到上限，模拟已达 60 次/分钟（**写桶**：读与写各自计数）
  const db = await mf.getD1Database('DB');
  const win = Math.floor(Date.now() / 1000 / 60) * 60;
  await db.prepare('INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (?, ?, 60)').bind('key:' + issued.body.id + ':w', win).run();

  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'rate-limit-e2e' }),
  });
  assert.equal(r.status, 429, 'service key over write limit must be 429');
  const ra = r.headers.get('retry-after');
  assert.ok(ra && /^\d+$/.test(ra) && Number(ra) >= 1 && Number(ra) <= 60, `429 must carry a valid retry-after (got ${ra})`);

  await db.prepare('DELETE FROM rate_limits WHERE bucket_key = ?').bind('key:' + issued.body.id + ':w').run();
});

test('RateLimit: 读计数吃满 60 次不会挡住写（读写分桶）', async () => {
  const issued = await jres(await req('POST', '/v1/a/weijiashi/keys', { body: { scope: ['data:read', 'data:write'] } }));
  assert.equal(issued.status, 200);
  const svc = signServiceToken({
    serviceId: issued.body.id,
    rawSecret: issued.body.raw_secret,
    appId: 'weijiashi',
    scope: ['data:read', 'data:write'],
  });

  // 模拟「读请求很多」：把读桶打到 100（超过写上限 60，但远低于读上限 600）。
  // 共用桶的老实现下，这一分钟的写请求会全部 429 —— 这是线上真实踩过的坑。
  const db = await mf.getD1Database('DB');
  const win = Math.floor(Date.now() / 1000 / 60) * 60;
  await db.prepare('INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (?, ?, 100)').bind('key:' + issued.body.id + ':r', win).run();

  const r = await mf.dispatchFetch(BASE + '/t/weijiashi/todos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + svc, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'read-burst-should-not-block-write' }),
  });
  assert.equal(r.status, 200, '读高峰不得把写请求挡掉');

  await db.prepare('DELETE FROM rate_limits WHERE bucket_key IN (?, ?)').bind('key:' + issued.body.id + ':r', 'key:' + issued.body.id + ':w').run();
});

// ===== 家庭（多家庭模型，每人最多 3 个）=====
test('family: create + invite + accept + mine + members + owner禁退 + transfer + leave', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));

  // u1 创建家庭
  let r = await jres(await req('POST', '/t/weijiashi/family', { headers: { 'X-User-Id': 'u1' }, body: { name: '我家' } }));
  assert.equal(r.status, 200);
  const f1 = r.body.family_id;
  assert.equal(r.body.role, 'owner');

  // u1 列表能看到自己创建的家庭
  r = await jres(await req('GET', '/t/weijiashi/family/mine', { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
  assert.ok(r.body.some((f) => f.family_id === f1), 'u1 应能看到自己创建的家庭');

  // u1 生成邀请
  r = await jres(await req('POST', '/t/weijiashi/family/invite', { headers: { 'X-User-Id': 'u1' }, body: { family_id: f1 } }));
  assert.equal(r.status, 200);
  const c1 = r.body.code;

  // 预览邀请（未接受也可看）
  r = await jres(await req('GET', '/t/weijiashi/family/invite/info?code=' + c1, { headers: { 'X-User-Id': 'u1' } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.family_id, f1);

  // u2 接受
  r = await jres(await req('POST', '/t/weijiashi/family/accept', { headers: { 'X-User-Id': 'u2' }, body: { code: c1 } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.joined, true);
  assert.equal(r.body.role, 'member');

  // u2 列表含 f1
  r = await jres(await req('GET', '/t/weijiashi/family/mine', { headers: { 'X-User-Id': 'u2' } }));
  assert.ok(r.body.some((f) => f.family_id === f1), 'u2 接受后应能看到 f1');

  // 成员列表：u1=owner, u2=member，is_self 标记正确
  r = await jres(await req('GET', '/t/weijiashi/family/members?family_id=' + f1, { headers: { 'X-User-Id': 'u2' } }));
  assert.equal(r.status, 200);
  const u1row = r.body.find((m) => m.openid === 'u1');
  const u2row = r.body.find((m) => m.openid === 'u2');
  assert.equal(u1row.role, 'owner');
  assert.equal(u2row.role, 'member');
  assert.equal(u2row.is_self, true);
  assert.equal(u1row.is_self, false);

  // 非成员不能看成员列表
  r = await jres(await req('GET', '/t/weijiashi/family/members?family_id=' + f1, { headers: { 'X-User-Id': 'stranger' } }));
  assert.equal(r.status, 403);

  // owner 不能直接退出
  r = await jres(await req('POST', '/t/weijiashi/family/leave', { headers: { 'X-User-Id': 'u1' }, body: { family_id: f1 } }));
  assert.equal(r.status, 403);

  // u1 转让给 u2，再退出
  r = await jres(await req('POST', '/t/weijiashi/family/transfer', { headers: { 'X-User-Id': 'u1' }, body: { family_id: f1, to_openid: 'u2' } }));
  assert.equal(r.status, 200);
  r = await jres(await req('POST', '/t/weijiashi/family/leave', { headers: { 'X-User-Id': 'u1' }, body: { family_id: f1 } }));
  assert.equal(r.status, 200);
  r = await jres(await req('GET', '/t/weijiashi/family/mine', { headers: { 'X-User-Id': 'u1' } }));
  assert.ok(!r.body.some((f) => f.family_id === f1), 'u1 退出后不应再看到 f1');
});

test('family: 每人最多加入 3 个家庭', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  for (let i = 1; i <= 3; i++) {
    const r = await jres(await req('POST', '/t/weijiashi/family', { headers: { 'X-User-Id': 'u3' }, body: { name: 'F' + i } }));
    assert.equal(r.status, 200, '前 3 个家庭应创建成功');
  }
  const r = await jres(await req('POST', '/t/weijiashi/family', { headers: { 'X-User-Id': 'u3' }, body: { name: 'F4' } }));
  assert.equal(r.status, 429, '第 4 个家庭必须被拒（上限 3）');
});

test('family: 重复接受 -> joined:false；已用邀请 -> 409', async () => {
  await jres(await req('POST', '/tenants', { body: { tenant_id: 'weijiashi', app_id: 'weijiashi', name: '微家事' } }));
  const c = await jres(await req('POST', '/t/weijiashi/family', { headers: { 'X-User-Id': 'a1' }, body: { name: 'A家' } }));
  const fa = c.body.family_id;
  const inv = await jres(await req('POST', '/t/weijiashi/family/invite', { headers: { 'X-User-Id': 'a1' }, body: { family_id: fa } }));
  const code1 = inv.body.code;

  // a2 首次接受
  let r = await jres(await req('POST', '/t/weijiashi/family/accept', { headers: { 'X-User-Id': 'a2' }, body: { code: code1 } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.joined, true);

  // a1 再发一个新邀请；a2 已是成员，接受新邀请 -> joined:false（不重复写入）
  const inv2 = await jres(await req('POST', '/t/weijiashi/family/invite', { headers: { 'X-User-Id': 'a1' }, body: { family_id: fa } }));
  r = await jres(await req('POST', '/t/weijiashi/family/accept', { headers: { 'X-User-Id': 'a2' }, body: { code: inv2.body.code } }));
  assert.equal(r.status, 200);
  assert.equal(r.body.joined, false, '已是成员应返回 joined:false，避免假成功');

  // 重复用 code1（已 used_at）-> 409
  r = await jres(await req('POST', '/t/weijiashi/family/accept', { headers: { 'X-User-Id': 'a3' }, body: { code: code1 } }));
  assert.equal(r.status, 409, '已用邀请必须 409');
});

// Miniflare keeps a workerd subprocess alive; dispose it so the process
// can exit. Without this the test hangs forever.
test.after(async () => {
  await mf.dispose();
  process.exit(0);
});

// ===== Phase 3 (B3): password recovery + admin management =====
test('Phase3: T4 generates recovery code, then /recover self-resets password', async () => {
  const db = await mf.getD1Database('DB');
  const email = 'recover_' + Date.now() + '@ex.com';
  const code = 'RC-' + Math.random().toString(36).slice(2);
  const codeHash = createHash('sha256').update(code).digest('hex');
  await db
    .prepare('INSERT INTO admin_accounts (id, app_id, tenant_id, email, pwd_hash, role, status, recovery_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind('adm_rc', 'weijiashi', 'weijiashi', email, await hashPassword('oldpass12'), 'tenant', 'active', codeHash, Date.now())
    .run();

  // wrong code -> 400 (generic, no enumeration)
  let r = await jres(await req('POST', '/admin/recover', { body: { email, recovery_code: 'wrong', new_password: 'newpass123' } }));
  assert.equal(r.status, 400, 'wrong recovery code must be rejected');

  // correct code -> 200, password reset, code invalidated
  r = await jres(await req('POST', '/admin/recover', { body: { email, recovery_code: code, new_password: 'newpass123' } }));
  assert.equal(r.status, 200, 'valid recovery code must reset password');
  const row = await db.prepare('SELECT pwd_hash, recovery_hash FROM admin_accounts WHERE id=?').bind('adm_rc').first();
  assert.ok(/^[0-9a-f]{32}\$\d+\$[0-9a-f]+$/.test(row.pwd_hash), 'pwd_hash updated');
  assert.equal(row.recovery_hash, null, 'recovery code invalidated after use');

  // reused code fails
  r = await jres(await req('POST', '/admin/recover', { body: { email, recovery_code: code, new_password: 'other9999' } }));
  assert.equal(r.status, 400, 'reused recovery code must fail');
});

test('Phase3: T4 can generate a recovery code (plaintext returned once, hash stored)', async () => {
  const db = await mf.getD1Database('DB');
  await db
    .prepare('INSERT INTO admin_accounts (id, app_id, tenant_id, email, pwd_hash, role, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind('adm_gen', 'weijiashi', 'weijiashi', 'gen@ex.com', await hashPassword('init1234'), 'tenant', 'active', Date.now())
    .run();
  const t4 = signT4({ sub: 'adm_gen', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const r = await jres(await mf.dispatchFetch(BASE + '/admin/me/recovery/generate', { method: 'POST', headers: { Authorization: 'Bearer ' + t4 } }));
  assert.equal(r.status, 200, 'recovery generate must succeed');
  assert.ok(typeof r.body.recovery_code === 'string' && r.body.recovery_code.length >= 8, 'recovery_code returned');
  const row = await db.prepare('SELECT recovery_hash FROM admin_accounts WHERE id=?').bind('adm_gen').first();
  assert.ok(row.recovery_hash && row.recovery_hash.length === 64, 'recovery_hash stored as sha256 hex');
});

test('Phase3: platform lists /accounts + resets; tenant forbidden from both', async () => {
  const db = await mf.getD1Database('DB');
  await db
    .prepare('INSERT INTO admin_accounts (id, app_id, tenant_id, email, pwd_hash, role, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind('adm_target', 'weijiashi', 'weijiashi', 'target@ex.com', await hashPassword('init1234'), 'tenant', 'active', Date.now())
    .run();

  const plat = signT4({ sub: 'adm_plat', role: 'platform', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });
  const ten = signT4({ sub: 'adm_ten', role: 'tenant', appId: 'weijiashi', tenantId: 'weijiashi', privateKeyPem: PRIV_PEM });

  let r = await jres(await mf.dispatchFetch(BASE + '/admin/accounts', { method: 'GET', headers: { Authorization: 'Bearer ' + ten } }));
  assert.equal(r.status, 403, 'tenant role must be forbidden from /accounts');

  r = await jres(await mf.dispatchFetch(BASE + '/admin/accounts', { method: 'GET', headers: { Authorization: 'Bearer ' + plat } }));
  assert.equal(r.status, 200, 'platform must list accounts');
  assert.ok(Array.isArray(r.body) && r.body.some((a) => a.id === 'adm_target'), 'target admin listed');

  r = await jres(await mf.dispatchFetch(BASE + '/admin/accounts/adm_target/reset', { method: 'POST', headers: { Authorization: 'Bearer ' + plat }, body: JSON.stringify({ new_password: 'reset9999' }) }));
  assert.equal(r.status, 200, 'platform reset must succeed');
  const row = await db.prepare('SELECT pwd_hash, recovery_hash FROM admin_accounts WHERE id=?').bind('adm_target').first();
  assert.ok(/^[0-9a-f]{32}\$\d+\$[0-9a-f]+$/.test(row.pwd_hash), 'pwd_hash updated');
  assert.equal(row.recovery_hash, null, 'target recovery_hash nulled on reset');

  r = await jres(await mf.dispatchFetch(BASE + '/admin/accounts/adm_target/reset', { method: 'POST', headers: { Authorization: 'Bearer ' + ten }, body: JSON.stringify({ new_password: 'x9999999' }) }));
  assert.equal(r.status, 403, 'tenant must be forbidden from reset');
});
