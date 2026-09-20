# 15-账号注册与 Web 端身份能力设计

> 状态：设计文档（2026-09-08 起草）。
> 目标：把「小程序 agent 测试用户建号」（docs/14）与「微家事 Web 端注册」合并成**同一个账号能力包**来设计与排期，避免重复造轮子。
> 配套：实现前先记文档（沿用 docs/14 的「先记文档、后续实现」纪律）。

---

## 0. TL;DR

- 当前**完全没有"创建账号"接口**：`account.js` 只有 `verify`（密码校验），`admin.js` 只有 `users` 列表/启停/重置，**无 INSERT**。
- 但"账号跑通业务"的其余链路**已经齐备**：`users` 表存在、`hashPassword` 现成、`/api/account/login`（email→T2 JWT）已上线、`data.js` 的 `ownerOf` 已把 `users.id` 当作 owner 主键。**只差"写入第一条 users 行"这一步**。
- 因此本设计的核心是**补"写"接口**，而非重构身份体系。一个能力包同时服务两件事：
  1. **Web 端自助注册**（`POST /api/account/register`，公开、限频）；
  2. **管理员/平台建号**（`POST /api/admin/users`，T4），直接复用为 docs/14 的 agent 测试用户建号手段。
- **Web 用户与微信用户目前是两套互不连通的命名空间**（web 用 `users.id`、小程序用 `openid`）。本设计先保证"各自能注册能登录能 CRUD"，**账号关联（web↔wechat 合并）列为 P2**，不阻塞 Web 端上线。
- ⚠️ **2026-09-08 补充：见 §11**。Web 端首选登录应改为「**小程序码扫码登录**」——因扫码是在同一 appid 的小程序内确认，**openid 天然一致，Web 与小程序自动同一身份**，既绕开微信平台资质门槛，又直接消灭上述 P2 割裂难题。邮箱注册降级为备选。

---

## 1. 现状盘点（基于代码实测，非推测）

### 1.1 双轨身份模型
| 维度 | 微信小程序（T1/X-Sync-Key） | 邮箱密码 Web（T2/Ed25519 JWT） |
|---|---|---|
| 身份主键 | `owner_openid`（微信 openid） | `users.id`（数据湖 `users` 表） |
| 登录入口 | 网关 `/api/login`（code→openid） | 网关 `/api/account/login`（email/password） |
| 网关签发 | T1 会话令牌 / T1 JWT（`openid` 为 sub） | T2 JWT（`sub = users.id`，`typ=account`） |
| 数据湖 owner | 网关注入 `X-User-Id: openid` | `dualGuard` 置 `c.set('userId', users.id)` |
| 业务数据键 | `todos.owner_openid = openid` | `data.js:69 ownerOf = c.get('userId') \|\| X-User-Id` → 即 `users.id` |

**关键实测**：`src/routes/data.js:69` 已兼容两种来源 `c.get('userId') || c.req.header('X-User-Id')`。所以一个 email 注册的 web 用户，其 todo/task/archive 直接以 `users.id` 为 owner 存储，**无需改数据路由、无需改 schema**。

### 1.2 已具备、可直接复用的能力
- `src/lib/password.js`：`hashPassword` / `verifyPassword`（PBKDF2-SHA256，100k 迭代，Worker/Node 通用）。
- `src/lib/ratelimit.js`：`rateLimit` + `clientIp`，`account.js` 已用于登录限频（邮箱 5/min、IP 30/min）。
- 网关 `/api/account/login`：email/password → 数据湖 `/internal/account/verify` → 签 T2 JWT（server.js:428-452）。
- 网关公开通道模式：`/api/login`、`/api/admin/login`、`/api/admin/recover` 均在鉴权守卫**之前**按路径直接处理，是注册通道的同款落点。

### 1.3 真实缺口（接口级）
| 缺口 | 现状 | 影响 |
|---|---|---|
| **创建业务账号** | `account.js` 无 register；`admin.js` 的 `/admin/users` 仅 GET | Web 端无法注册；管理员也无法经 API 建号 |
| **T2 自助改密** | 改密只在 `admin.js /admin/me/password`（T4 自改），T2 用户无入口 | Web 用户忘记/想改密码只能走 admin 重置，体验差 |
| **登出 / 令牌吊销** | T2 JWT 无状态 Ed25519，无吊销/短期刷新机制 | Web 端"退出登录"无法真正失效令牌（P3） |
| **邮箱验证 / 激活** | 注册即 `status=active`，无验证 | 可被恶意批量注册（P1 补邮箱验证） |
| **web↔wechat 账号关联** | 两套命名空间完全隔离 | 同一用户用小程序和 Web 看到不同数据（P2） |
| **种子配置** | `apps.auth_methods` 默认 `'wechat'`，未含 `password` | 目前网关不校验该字段故不阻断，但作为未来网关级开关需补齐（低优先） |

> 注：`users` / `admin_accounts` 两表定义在 `src/lib/schema.js` 的 `CREATE_STATEMENTS`（非 `schema.sql`，但 `/__setup` 与 migrate 都引用同一来源），线上已建表。无需新增表或列。

---

## 2. 能力清单（需要增加的接口）

按"被谁调用 / 是否需要令牌"分两组：

### 组 A：公开注册（无令牌，网关前置处理）
| # | 端点 | 方法 | 说明 |
|---|---|---|---|
| A1 | `/api/account/register` | POST | **Web 端自助注册**：email + password → 建 `users` 行（weijiashi 租户） |
| A2 | `/api/account/email/verify` | POST | 邮箱验证码校验（P1，注册后激活） |
| A3 | `/api/account/password/reset` | POST | 公开找回密码（T2 版，复用现有 recovery 思路） |

### 组 B：管理员/平台建号（T4 令牌，网关转发 X-Sync-Key）
| # | 端点 | 方法 | 说明 |
|---|---|---|---|
| B1 | `/api/admin/users` | POST | **平台/管理员建号**：指定 tenant/app/email/password → 建 `users` 行（docs/14 的 agent 测试用户即用此） |
| B2 | `/api/admin/users/:id/status` | POST | 已存在（启停） |
| B3 | `/api/admin/users/:id/reset` | POST | 已存在（重置密码） |

### 组 C：T2 用户自助（需 T2 JWT，走 /api/v1 契约）
| # | 端点 | 方法 | 说明 |
|---|---|---|---|
| C1 | `/api/v1/me/profile` | GET | 取当前 email/注册时间等（owner 由 `userId` 推导） |
| C2 | `/api/v1/me/password` | POST | **T2 自助改密**（区别于 T4 的 `/admin/me/password`） |
| C3 | `/api/v1/me` | DELETE | 已存在（账号注销，需联动清 `users` 行 + `owner_openid` 数据，见 §6） |

> **本阶段（P0）只做 A1 + B1 + C2**，其余为增量。A1/B1 即为用户所问的"创建接口"；C2 是 Web 端必备配套。

---

## 3. 设计框架（架构原则）

沿用 docs/11/13 确立的总纲：**契约归网关、实现归数据湖**。

```
浏览器/小程序 (Web 端 / 小程序)
        │
        ▼
  网关 home.inkspcl.com  ── 契约层：公开/鉴权路由、限频、签发令牌
   (server.js)
        │  X-Sync-Key 内部通道（仅网关↔数据湖）
        ▼
  数据湖 data.kapibala.icu  ── 实现层：PBKDF2 校验/写入 users 表
   (account.js / admin.js)
```

### 3.1 三条硬规则
1. **注册/建号永远不进 `routes.json`**：`routes.json` 只映射已登录业务的 `/api/v1/*`。注册是"无令牌也能调"的公开/管理员动作，必须由网关按路径单独处理（同 `/api/login`）。数据湖实现路径保持 `/internal/account/register`、`/admin/users`，**不对外暴露**。
2. **数据湖侧一律走 X-Sync-Key 内部通道**：`account.js` / `admin.js` 的写接口只允许 `X-Sync-Key` 或 T4 JWT 到达（全局 `dualGuard` 已强制），杜绝来自公网的直连写。
3. **密码不出数据湖**：注册/改密时，网关只转发明文 email/password 给数据湖（经 X-Sync-Key 加密链路），数据湖用 `hashPassword` 落库，`pwd_hash` 永不回传。

### 3.2 公开注册（A1）的网关落点
在 server.js 的 `/api/v1` 处理块**之前**新增路径分支（与 `/api/login` 同位置）：
```
POST /api/account/register
  → 参数校验（email 格式、password>=8）
  → rateLimit(email 5/min, IP 30/min) + 新增"每 IP 每小时最多 N 个新账号"
  → fetch 数据湖 /internal/account/register (X-Sync-Key)
  → 透传 409(邮箱已存在)/400/500
```
注册成功即 `status=active`（P1 再叠加邮箱验证；P0 先放行，靠限频防滥用）。

### 3.3 管理员建号（B1）的网关落点
```
POST /api/admin/users   (需 T4 JWT，网关校验 role∈{platform,app,tenant})
  → fetch 数据湖 /admin/users (X-Sync-Key)，body 含 tenant_id/app_id/email/password
  → 数据湖按传入 tenant 落库；tenant 为空时拒绝（防越权到别的租户）
```

### 3.4 T2 自助改密（C2）
新增 `/api/v1/me/password`：网关 `/api/v1` 契约已要求 T2 JWT，命中后转发到数据湖 `/admin/me/password` 的 T2 变体（复用 `pbkdf2Verify` 旧密 + `hashPassword` 新密，写回 `users.pwd_hash`）。需在 `routes.json` 追加一条 `"/api/v1/me/password" → "/t/{tenant}/me/password"`（数据湖侧新增该路径，从 JWT `sub=users.id` 取账号，而非 openid）。

---

## 4. 端点设计明细（P0 三个核心接口）

### 4.1 `POST /internal/account/register`（数据湖，X-Sync-Key）
- **入参**：`{ email, password, app_id?, tenant_id? }`（app/tenant 缺省 = `weijiashi`）
- **逻辑**：
  1. 校验 email 非空且格式合法、password≥8；
  2. `SELECT 1 FROM users WHERE email = ?` 存在 → `409 { error:'email already registered' }`；
  3. `hashPassword(password)` → `INSERT INTO users(id, app_id, tenant_id, email, pwd_hash, provider, status, created_at)`（`id=uuid/crypto.randomUUID()`，`provider='native'`，`status='active'`）；
  4. 返回 `{ user_id, app_id, tenant_id }`（**不返回 pwd_hash**）。
- **限频**：复用 `ratelimit.js`，邮箱 5/min + IP 30/min；可加"新账号/IP/小时"硬上限。

### 4.2 `POST /admin/users`（数据湖，T4 或 X-Sync-Key）
- **入参**：`{ email, password, app_id?, tenant_id?, role? }`（管理员/平台调用，可指定租户）
- **逻辑**：同 4.1 的写入，但 **tenant_id 必填且须与调用者权限匹配**（T4 `tenant` 角色只能建自己租户下的号；`platform` 可跨租户）。这正是 docs/14 agent 测试用户的建号入口（建到隔离租户 `agent-test`）。
- **返回**：`{ user_id }`。

### 4.3 `POST /api/v1/me/password`（网关契约 → 数据湖）
- **鉴权**：T2 JWT（`typ=account`，`sub=users.id`）。
- **逻辑**：`{ old_password, new_password }` → 数据湖校验旧密（`pbkdf2Verify`）→ 新密 `hashPassword` → `UPDATE users SET pwd_hash=? WHERE id=?`。
- **routes.json 追加**：`{ "match":"/api/v1/me/password", "to":"/t/{tenant}/me/password", "methods":["POST"] }`，数据湖在 `data.js` 或 `account.js` 新增 `/me/password` 处理（owner 取 `userId` 而非 X-User-Id）。

---

## 5. 时序图

### 5.1 Web 端注册 → 登录 → CRUD（A1 主线）
```
Web  ──POST /api/account/register──▶ 网关(限频+校验)
                                      │ X-Sync-Key
                                      ▼
                                  数据湖 /internal/account/register
                                      │ hashPassword + INSERT users
                                      ▼
Web  ◀──{user_id}─────────────────────┘
Web  ──POST /api/account/login────────▶ 网关 ─▶ /internal/account/verify ─▶ 签 T2 JWT
Web  ──Bearer T2──▶ /api/v1/todos ─────▶ 网关(契约路由) ─▶ 数据湖 /t/weijiashi/todos (owner=users.id)
```

### 5.2 agent 测试用户建号（复用 B1，docs/14）
```
Agent ──POST /api/admin/users{tenant:agent-test,email:agent@..}──▶ 网关(T4) ─▶ /admin/users
                                                                      │ INSERT users(agent-test)
                                                                      ▼
smoke-miniapp.sh: POST /api/account/login(agent@..) ─▶ T2 JWT ─▶ /api/v1/todos CRUD 断言
```
> docs/14 原"方案 A"即本设计的 B1；"方案 B（直接 D1 INSERT）"废弃——走接口更优雅且可被限频/审计覆盖。

---

## 6. 数据模型与种子（结论：几乎零改动）

- **`users` 表**：已含 `id/app_id/tenant_id/email(UNIQUE)/pwd_hash/provider/status/created_at`，**无需加列**。
- **注册即写**：`provider='native'`、`status='active'`、默认 `app_id=tenant_id='weijiashi'`（Web 端）。
- **种子配置**（低优先，未来网关级开关用）：将 `apps` 表中 `weijiashi` 的 `auth_methods` 由 `'wechat'` 改为 `'wechat,password'`，使网关未来可按 app 限制可用登录方式。当前网关不读此字段，不阻断。
- **注销联动（C3 注意点）**：`DELETE /api/v1/me` 当前按 `owner_openid` 清数据；web 用户 `owner_openid` 实际为 `users.id`，需同时 `DELETE FROM users WHERE id=?`（在 24h 宽限期之后），否则残留孤儿账号。列为实现时的关联检查项。

---

## 7. 分阶段排期

| 阶段 | 内容 | 阻塞关系 |
|---|---|---|
| **P0** | A1 公开注册 + B1 管理员建号 + C2 T2 改密；routes.json 追加 me/password；smoke-miniapp.sh 接入 B1 建号（docs/14 落地） | 无，独立小任务，可在发版间隙做 |
| **P1** | A2 邮箱验证（注册→发码→激活，未验证账号禁止登录）、A3 公开找回密码（T2 版 recovery） | 依赖 P0 注册链路 |
| **P2** | **web↔wechat 账号关联**：在 `users` 表加 `linked_openid`，登录时合并两命名空间的 owner 查询；Web 端"绑定微信"按钮 | 产品决策后做，不阻塞 Web 端首发 |
| **P3** | T2 令牌吊销/短期刷新（登出真正失效）、网关级 `auth_methods` 开关 | 安全加固 |

---

## 8. 与 docs/14 的关系

- docs/14 的"agent 测试用户"不再需要"方案 B 直接 D1 INSERT"；改为**本文 B1 管理员建号** + 既有 `/api/account/login` + `smoke-miniapp.sh`。
- 实现 P0 时，docs/14 的验收脚本可直接跑通，**两件事一次解决**。
- docs/14 §3 的"账号创建入口缺失"在本文 P0 被消除。

---

## 9. 验收标准（P0 实现后）

1. `POST /api/account/register`（新邮箱）→ `200 {user_id}`；重复邮箱 → `409`；弱密码 → `400`。
2. 注册所得账号 `POST /api/account/login` → `200` 拿到 T2 JWT；用该 JWT 调 `/api/v1/todos` 增删改查均 `2xx` 且数据以 `users.id` 为 owner。
3. `POST /api/admin/users`（T4，tenant=agent-test）→ `200 {user_id}`；越权建其他租户被拒。
4. `POST /api/v1/me/password`（T2）→ 旧密错 `401`、新密 `2xx`，再次登录用新密成功、旧密失败。
5. `bash scripts/smoke-miniapp.sh`（docs/14）全绿，无需人工点小程序。

---

## 10. 风险与对策

| 风险 | 对策 |
|---|---|
| 公开注册被批量灌号 | 邮箱 5/min + IP 30/min + 每 IP/小时新账号上限；P1 叠加邮箱验证 |
| 明文密码在网关→数据湖链路泄露 | 仅 X-Sync-Key 内部通道（HTTPS + 共享密钥），`pwd_hash` 永不出数据湖 |
| 管理员建号越权到别的租户 | B1 强制 `tenant_id` 必填且受 T4 role 约束 |
| web 用户与微信用户数据割裂 | P2 账号关联解决；P0 明确告知"两套身份暂不互通" |
| 注销残留孤儿账号 | C3 实现时联动清 `users` 行 |

---

## 11. 微信扫码登录与身份打通（2026-09-08 补充，结论优先于上文 §0/§7）

> 起因：用户提出"Web 端能否微信扫码登录、手机号能否自动关联微信、微信登录如何自动绑定手机号"。
> 结论：**Web 端首选登录方式应从"邮箱注册"改为「小程序码扫码登录」**，它顺带解决了 §7 P2 的"web↔wechat 数据割裂"难题。

### 11.1 微信平台硬约束（2026-09 核实）
| 能力 | 门槛 | 微家事现状（个人主体 + 未认证，推断） |
|---|---|---|
| **标准微信扫码登录**（开放平台「网站应用」） | 必须**非个人主体**（企业/组织）+ 300 元/年开发者资质认证 + 备案域名 + 对公账户 | ❌ 不可行 |
| **`getPhoneNumber` 手机号快速验证** | 必须**非个人主体 + 已完成微信认证**；且付费 0.03 元/次（1000 次体验额度） | ❌ 不可行 |
| **小程序码 `wxacode.getUnlimited`** | 仅需 `access_token`；数量不限、5000 次/分钟 | ✅ 可行 |
| **`unionid`** | 需小程序绑定微信开放平台账号；绑定后 `code2session` 直接返回 | ⚠️ 待确认；`server.js:197` 已返回 unionid 但**全仓未落库** |

### 11.2 推荐方案：小程序码扫码登录（复用已有小程序）
```
① Web 请求登录 → 网关生成一次性 scene（随机串 + 过期时间）
② 网关/数据湖 用 access_token 调 wxacode.getUnlimited
   { scene, page: "pages/login/confirm" } → 返回小程序码图片
③ Web 展示小程序码，前端轮询 GET /api/login/scan?scene=xxx
④ 用户微信扫码 → 打开微家事小程序「确认登录」页，读到 scene
⑤ 用户点「确认登录」→ 小程序把 (scene + 本机登录态 openid) 提交后端
⑥ 后端校验 openid 合法 → 标记该 scene = 已确认 + 绑定 openid
⑦ Web 轮询得到已确认 → 网关签发 T1/T2 令牌（sub = openid）→ 登录完成
```

### 11.3 为什么这是最优解（关键洞察）
**扫码登录时，用户是在「微家事」这个同一个 appid 的小程序里确认的**——
所以 Web 端拿到的 `openid` 与小程序端**完全一致**。这意味着：

- ✅ **天然同一身份**，Web 与小程序 100% 打通，数据（todos/tasks/archive）本就是按 `owner_openid` 存的，**无需任何账号关联**；
- ✅ **不需要 unionid**、不需要绑开放平台、不需要企业资质、不需要 300 元认证；
- ✅ **直接消灭 §7 的 P2 难题**（web↔wechat 账号关联），不用做 `linked_openid` 那套合并逻辑；
- ✅ 比 §0 的邮箱注册路径更好——邮箱注册会造出 `users.id` 这个**新的孤立命名空间**（与 openid 割裂），而扫码登录不会。

### 11.4 手机号的答案
- **"手机号登录自动关联已登录微信号"**：用扫码方案则**无需关联**（本就同一 openid）。若坚持做独立手机号登录，微信**不会主动把手机号给开发者**，只能二选一：① 同一会话内先微信登录、再让用户补填手机号（主动绑定）；② 靠 `unionid` 匹配（需绑开放平台，个人主体存疑）。
- **"微信登录如何自动绑定手机号"**：正解是 `getPhoneNumber` 组件，但**当前主体不可用**。个人主体下的替代方案＝**小程序内手动输入手机号 + 自研短信验证码**（接第三方短信服务商，需备案签名/模板），验证后写回该 openid。
- **建议**：手机号**不作为登录方式**，仅作可选补充资料；真需要时再考虑主体升级（企业认证后可启用 `getPhoneNumber`）。

### 11.5 对上文的影响（修订）
- §0 TL;DR 与 §2 的 **A1 邮箱注册降级为"无微信用户/不愿扫码者的备选"**，不再是 Web 端首选。
- §7 **P2（web↔wechat 账号关联）在"扫码登录为主"前提下可整体取消**；仅当保留邮箱注册时才需要。
- §4 的 A1/B1/C2 依然要做（B1 仍是 agent 测试用户建号手段），但优先级排序调整为：**扫码登录 > B1 建号 > A1 注册 > C2 改密**。
- 新增待办：网关需小程序 `access_token` 管理能力（获取/缓存 2 小时有效期）与 scene 状态存储（可用 D1 `rate_limits` 同款 KV 思路，或新建 `login_scenes` 表）。

### 11.6 主体确认后的最终简化方案（2026-09-08 用户确认）

> 用户确认：**个人主体**，不计划升级企业主体，Web 端主要给自己和朋友免费使用（用户量个位数～数十人）。

**因此出局的能力**：标准微信扫码登录（开放平台网站应用）、`getPhoneNumber`、短信验证码、手机号登录——全部因资质或成本不可用。

**最终方案（大幅简化）**：
1. **Web 端唯一登录方式 = 扫码/确认码登录**（用户在小程序侧确认），人类用户**零注册、零密码、零成本**，身份与小程序天然一致。
2. **砍掉**：A1 公开注册、A3 找回密码、邮箱验证、手机号/短信、P2 账号关联（§7）。
3. **保留**：B1 管理员建号——**仅用于 agent 测试用户**（docs/14），不开放给人类。
4. **可砍**：C2 改密——除测试账号外无人持有密码。

**登录实现二选一**：
| 方案 | 流程 | 代价 | 适用 |
|---|---|---|---|
| **S1 小程序码**（体验好） | Web 展示小程序码 → 微信扫码 → 小程序确认 | 网关需管 `access_token`（2h 缓存）+ 调 `wxacode.getUnlimited` + scene 存储 | 想要成品级体验时 |
| **S2 数字码**（推荐先做） | Web 显示 6 位随机码 → 用户在小程序内输入并确认 | 无需 access_token、无需生成图片；仅依赖 `wx.login`+`code2session` | 个人/朋友规模完全够用，实现量与风险最小 |

> 两者拿到的都是**同一个 openid**，身份打通效果完全一致。S2 可先落地，日后想升级体验再加 S1，无需改数据模型。

**agent 测试用户**（脚本无法扫码，仍需 email/password）：
- 推荐 **D1 一次性 INSERT**（`password.js` 的 `hashPassword` 算哈希后写入），零接口代码、不动网关、零风险；
- 若希望留可复用能力再做 B1 建号接口。
