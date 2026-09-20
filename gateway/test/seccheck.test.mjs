import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractMultipartFile,
  splitByBytes,
  checkImage,
  checkText,
  resetTokenCache,
  IMG_MAX_BYTES,
} from '../seccheck.js';

// 极简 fetch 打桩：按 URL 关键字返回预设 JSON
function stubFetch(routes) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    for (const [key, body] of routes) {
      if (u.includes(key)) return { text: async () => JSON.stringify(body) };
    }
    throw new Error('unstubbed url: ' + u);
  };
  return () => {
    globalThis.fetch = orig;
  };
}

// 构造 wx.uploadFile 同款 multipart body
function buildMultipart(fileBytes, filename = 'a.jpg', contentType = 'image/jpeg', extraField = null) {
  const b = '----BOUNDARY123';
  const parts = [];
  if (extraField) {
    parts.push(
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${extraField}"\r\n\r\nvalue\r\n`)
    );
  }
  parts.push(
    Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`
    ),
    Buffer.from(fileBytes),
    Buffer.from(`\r\n--${b}--\r\n`)
  );
  return { body: Buffer.concat(parts), ct: `multipart/form-data; boundary=${b}` };
}

test('extractMultipartFile: 解析单文件字段', () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  const { body, ct } = buildMultipart(bytes, 'p.png', 'image/png');
  const f = extractMultipartFile(body, ct, 'file');
  assert.ok(f, '应解析出文件');
  assert.deepEqual(f.data, bytes, '字节必须原样还原（含二进制）');
  assert.equal(f.contentType, 'image/png');
  assert.equal(f.filename, 'p.png');
});

test('extractMultipartFile: 多字段时定位到 file', () => {
  const bytes = Buffer.from('hello-image-bytes');
  const { body, ct } = buildMultipart(bytes, 'a.jpg', 'image/jpeg', 'other');
  const f = extractMultipartFile(body, ct, 'file');
  assert.ok(f);
  assert.equal(f.data.toString(), 'hello-image-bytes');
});

test('extractMultipartFile: 非 multipart / 缺字段返回 null', () => {
  assert.equal(extractMultipartFile(Buffer.from('x'), 'application/json', 'file'), null);
  const { body, ct } = buildMultipart(Buffer.from('x'));
  assert.equal(extractMultipartFile(body, ct, 'nope'), null);
});

test('splitByBytes: 按字节切分且不切断字符（含 emoji）', () => {
  const s = 'a'.repeat(1500) + '😀'.repeat(200) + 'b'.repeat(1500);
  const parts = splitByBytes(s, 2000);
  assert.ok(parts.length > 1);
  // 每段解码回原字符长度必须一致（emoji 是 4 字节，不能被截断）
  for (const p of parts) assert.ok(Buffer.byteLength(p, 'utf8') <= 2000);
  assert.ok(s.startsWith(parts[0]));
});

test('checkImage: 超过 1MB 直接判定不通过（不发起网络请求）', async () => {
  const big = Buffer.alloc(IMG_MAX_BYTES + 1, 1);
  const v = await checkImage(big, 'image/jpeg', { appId: 'a', appSecret: 'b' });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'too_large');
});

test('checkImage: 空内容不通过', async () => {
  const v = await checkImage(Buffer.alloc(0), 'image/jpeg', { appId: 'a', appSecret: 'b' });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'empty');
});

test('checkImage: 微信返回 0 判定通过', async () => {
  resetTokenCache();
  const restore = stubFetch([
    ['cgi-bin/token', { access_token: 'TK', expires_in: 7200 }],
    ['img_sec_check', { errcode: 0, errmsg: 'ok' }],
  ]);
  try {
    const v = await checkImage(Buffer.from('img'), 'image/jpeg', { appId: 'a', appSecret: 'b' });
    assert.equal(v.pass, true);
    assert.equal(v.risky, false);
  } finally {
    restore();
    resetTokenCache();
  }
});

test('checkImage: 87014 判定违规（只回 reason，不回传明细）', async () => {
  resetTokenCache();
  const restore = stubFetch([
    ['cgi-bin/token', { access_token: 'TK', expires_in: 7200 }],
    ['img_sec_check', { errcode: 87014, errmsg: 'risky content' }],
  ]);
  try {
    const v = await checkImage(Buffer.from('img'), 'image/jpeg', { appId: 'a', appSecret: 'b' });
    assert.equal(v.pass, false);
    assert.equal(v.risky, true);
    assert.equal(v.reason, 'risky');
  } finally {
    restore();
    resetTokenCache();
  }
});

test('checkImage: access_token 失效时刷新后重试成功', async () => {
  resetTokenCache();
  let imgCalls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('cgi-bin/token')) return { text: async () => JSON.stringify({ access_token: 'TK' + Date.now(), expires_in: 7200 }) };
    if (u.includes('img_sec_check')) {
      imgCalls++;
      // 第一次返回 token 失效，第二次应已换新 token 并成功
      return { text: async () => JSON.stringify(imgCalls === 1 ? { errcode: 40001 } : { errcode: 0 }) };
    }
    throw new Error('unstubbed ' + u);
  };
  try {
    const v = await checkImage(Buffer.from('img'), 'image/jpeg', { appId: 'a', appSecret: 'b' });
    assert.equal(v.pass, true);
    assert.equal(imgCalls, 2, '应在 token 失效后重试一次');
  } finally {
    globalThis.fetch = orig;
    resetTokenCache();
  }
});

test('checkImage: 非违规的接口异常抛出 api_error（供 fail-open/closed 决策）', async () => {
  resetTokenCache();
  const restore = stubFetch([
    ['cgi-bin/token', { access_token: 'TK', expires_in: 7200 }],
    ['img_sec_check', { errcode: 45009, errmsg: 'reach max api quota' }],
  ]);
  try {
    await assert.rejects(
      () => checkImage(Buffer.from('img'), 'image/jpeg', { appId: 'a', appSecret: 'b' }),
      (e) => e.code === 'api_error'
    );
  } finally {
    restore();
    resetTokenCache();
  }
});

test('checkText: risky 拦截，review/pass 放行', async () => {
  resetTokenCache();
  const restore = stubFetch([
    ['cgi-bin/token', { access_token: 'TK', expires_in: 7200 }],
    ['msg_sec_check', { errcode: 0, result: { suggest: 'risky', label: 20002 } }],
  ]);
  try {
    const v = await checkText('违规文本', 'openid-1', { appId: 'a', appSecret: 'b' });
    assert.equal(v.pass, false);
    assert.equal(v.risky, true);
  } finally {
    restore();
    resetTokenCache();
  }

  resetTokenCache();
  const restore2 = stubFetch([
    ['cgi-bin/token', { access_token: 'TK', expires_in: 7200 }],
    ['msg_sec_check', { errcode: 0, result: { suggest: 'review', label: 20006 } }],
  ]);
  try {
    const v = await checkText('边缘文本', 'openid-1', { appId: 'a', appSecret: 'b' });
    assert.equal(v.pass, true, 'review 视为通过，避免误杀');
  } finally {
    restore2();
    resetTokenCache();
  }
});

test('checkText: 空文本直接通过，不打接口', async () => {
  const v = await checkText('   ', 'openid-1', { appId: 'a', appSecret: 'b' });
  assert.equal(v.pass, true);
  assert.equal(v.reason, 'empty');
});
