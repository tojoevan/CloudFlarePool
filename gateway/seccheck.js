// 微信内容安全检测（小程序审核整改：内容安全机制）
// ---------------------------------------------------------------------------
// 为什么放在网关：网关是唯一持有 WX_APPID / WX_APPSECRET 的服务端（已用于 code2session），
// 不把密钥下沉到数据湖 Worker。小程序前端也绝不能持有密钥。
// 依赖：Node 18+ 内置 fetch / FormData / Blob，零第三方依赖（与网关其余部分一致）。
//
// 对外只暴露 pass / risky 两个结论：微信返回的违规标签、命中详情一律只写服务端日志，
// 前端提示统一为「内容含违规信息」，符合审核要求第 2 条。
// ---------------------------------------------------------------------------

const WX_API = process.env.WX_API_BASE || 'https://api.weixin.qq.com';

// img_sec_check 官方上限：单张图片 ≤ 1MB（另建议尺寸 ≤ 750x1334，超限由前端压缩规避）
export const IMG_MAX_BYTES = 1024 * 1024;

// msg_sec_check v2 单次 content 上限（官方 2500 字节，保守取 2000）
const MSG_CHUNK_BYTES = 2000;
// 单条文本最多切 20 段送检，避免超长文本刷接口
const MSG_MAX_CHUNKS = 20;

let _tokenCache = { value: '', expiresAt: 0 };
let _tokenInflight = null;

export function resetTokenCache() {
  _tokenCache = { value: '', expiresAt: 0 };
  _tokenInflight = null;
}

async function fetchJson(url, init) {
  const r = await fetch(url, init);
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return {};
  }
}

// access_token：有效期 7200s，提前 5 分钟刷新；并发调用共享同一次请求（避免打爆配额）
export async function getAccessToken(appId, appSecret) {
  if (!appId || !appSecret) {
    throw Object.assign(new Error('wx appid/secret not configured'), { code: 'no_credential' });
  }
  if (_tokenCache.value && _tokenCache.expiresAt > Date.now() + 300000) return _tokenCache.value;
  if (_tokenInflight) return _tokenInflight;

  _tokenInflight = (async () => {
    const url =
      `${WX_API}/cgi-bin/token?grant_type=client_credential` +
      `&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
    const j = await fetchJson(url);
    if (!j.access_token) {
      throw Object.assign(new Error('wx token failed'), { code: 'token_failed', wx: j });
    }
    const ttl = Number(j.expires_in) || 7200;
    _tokenCache = { value: j.access_token, expiresAt: Date.now() + ttl * 1000 };
    return _tokenCache.value;
  })();

  try {
    return await _tokenInflight;
  } finally {
    _tokenInflight = null;
  }
}

function isTokenErr(j) {
  const c = Number(j && j.errcode);
  return c === 40001 || c === 42001 || c === 40013; // token 无效/过期/AppID 无效
}

// ---------------------------------------------------------------------------
// 图片检测：POST /wxa/img_sec_check（同步，multipart media 字段）
// 返回 { pass, risky, reason, errcode }；接口异常（非违规）时 throw code='api_error'，
// 由调用方按 fail-open / fail-closed 策略决定放行还是拦截。
// ---------------------------------------------------------------------------
export async function checkImage(buf, contentType, cfg) {
  if (!buf || !buf.length) return { pass: false, risky: false, reason: 'empty' };
  if (buf.length > IMG_MAX_BYTES) return { pass: false, risky: false, reason: 'too_large' };

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessToken(cfg.appId, cfg.appSecret);
    const fd = new FormData();
    fd.append('media', new Blob([buf], { type: contentType || 'image/jpeg' }), 'image');
    const j = await fetchJson(
      `${WX_API}/wxa/img_sec_check?access_token=${encodeURIComponent(token)}`,
      { method: 'POST', body: fd }
    );
    const code = Number((j && j.errcode) || 0);
    if (isTokenErr(j)) {
      resetTokenCache(); // token 失效：清缓存后重试一次
      continue;
    }
    if (code === 0) return { pass: true, risky: false, reason: 'ok' };
    if (code === 87014) return { pass: false, risky: true, reason: 'risky', errcode: code }; // 内容含违规信息
    throw Object.assign(new Error('img_sec_check failed: ' + code), { code: 'api_error', wx: j });
  }
  throw Object.assign(new Error('img_sec_check token retry exhausted'), { code: 'api_error' });
}

// ---------------------------------------------------------------------------
// 文本检测：POST /wxa/msg_sec_check（v2，需 openid + scene）
// result.suggest: pass / review / risky
//   risky  → 拦截；review（嫌疑需人工复核）→ 放行但记日志，避免正常内容被误杀
// ---------------------------------------------------------------------------
export async function checkText(content, openid, cfg) {
  const text = String(content || '').trim();
  if (!text) return { pass: true, risky: false, reason: 'empty' };

  for (const chunk of splitByBytes(text, MSG_CHUNK_BYTES)) {
    let j = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getAccessToken(cfg.appId, cfg.appSecret);
      j = await fetchJson(
        `${WX_API}/wxa/msg_sec_check?access_token=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            content: chunk,
            version: 2,
            scene: cfg.scene || 2, // 2=评论（UGC 文本）
            openid: openid || '',
          }),
        }
      );
      if (isTokenErr(j)) {
        resetTokenCache();
        continue;
      }
      break;
    }
    const code = Number((j && j.errcode) || 0);
    if (code !== 0) {
      throw Object.assign(new Error('msg_sec_check failed: ' + code), { code: 'api_error', wx: j });
    }
    const suggest = j.result && j.result.suggest;
    if (suggest === 'risky') {
      return { pass: false, risky: true, reason: 'risky', label: (j.result && j.result.label) || 0 };
    }
  }
  return { pass: true, risky: false, reason: 'ok' };
}

// 按 UTF-8 字节数切分（不切断字符）
export function splitByBytes(s, maxBytes) {
  const out = [];
  let cur = '';
  let bytes = 0;
  for (const ch of String(s || '')) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) {
      if (cur) out.push(cur);
      cur = ch;
      bytes = b;
    } else {
      cur += ch;
      bytes += b;
    }
  }
  if (cur) out.push(cur);
  return out.slice(0, MSG_MAX_CHUNKS);
}

// ---------------------------------------------------------------------------
// 零依赖 multipart/form-data 单文件解析：wx.uploadFile 以 name="file" 提交图片。
// 返回 { data:Buffer, contentType, filename }，未找到返回 null。
// ---------------------------------------------------------------------------
export function extractMultipartFile(buf, contentType, field = 'file') {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  if (!m) return null;
  const delim = Buffer.from('--' + (m[1] || m[2]));
  const sep = Buffer.from('\r\n\r\n');
  const crlf = Buffer.from('\r\n');

  let idx = buf.indexOf(delim);
  while (idx >= 0) {
    const hEnd = buf.indexOf(sep, idx);
    if (hEnd < 0) return null;
    const header = buf.slice(idx, hEnd).toString('utf8');
    const dataStart = hEnd + sep.length;
    const dataEnd = buf.indexOf(Buffer.concat([crlf, delim]), dataStart);
    if (dataEnd < 0) return null;

    const nm = /name="([^"]*)"/i.exec(header);
    if (nm && nm[1] === field) {
      const ct = /content-type:\s*([^\r\n]+)/i.exec(header);
      const fn = /filename="([^"]*)"/i.exec(header);
      return {
        data: buf.slice(dataStart, dataEnd),
        contentType: ct ? ct[1].trim() : 'application/octet-stream',
        filename: fn ? fn[1] : '',
      };
    }
    idx = buf.indexOf(delim, dataEnd);
  }
  return null;
}
