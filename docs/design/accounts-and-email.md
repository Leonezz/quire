# 账号体系与邮件订阅（2026-11-25，草案 v2）

v3 变更：查证 Cloudflare 子域收信限制（子域不支持 catch-all、每域 200 条规则、Free 计划 Email Worker 仅 10 ms CPU），改为"每用户 1 条规则 + 别名走子地址"；入站 Worker 改"薄"（不解析 MIME、不压缩，正文识别移到桌面端），Free / Paid 由实测决定。

v2 变更：登录改为 GitHub OAuth + deep link 回跳（开发版用 loopback 回退）；v1 去掉邮箱验证码与一切出站邮件；每账号地址数设上限；明确 Cloudflare 组件清单；域名定为 `quire.zhuwenq.cc`。

## 要解决什么

README 的第一句是"读你订阅的一切"，但 Newsletter 今天只能靠 RSS 进来：Beehiiv、Buttondown 的部分刊物、Mailchimp / ConvertKit 发的个人通讯、大量中文周报只发邮件。用户只能在邮箱里读，或者手动粘贴"在浏览器中查看"的链接。

收邮件需要一台 24 小时在线、有 MX 记录的服务器，服务器需要知道"这封信是谁的"——这就是账号的唯一理由。所以两件事一起设计：**账号是邮件订阅的前提，邮件订阅是账号的第一个用途。**

## 原则

1. **本地优先不变。** 不登录时 Quire 的一切照旧可用；账号只解锁需要服务器的能力（v1 只有"收信"）。登出、删号都不碰本地库。
2. **服务器是邮差，不是图书馆。** 服务器只做两件事：认识你是谁、替你收信并暂存到设备取走。库、批注、阅读记录、agent 会话不上传。暂存上限 30 天。
3. **邮件是又一种来源。** 一个发信人 = 一个 `sources` 行，一封信 = 一个 `items` 行；Inbox 三键、Queue、Sources 健康度、质量标签、Rebuild with the agent 全部沿用。
4. **邮件 HTML 是敌意输入。** 与网页走同一条净化路径，另加追踪像素剔除；永不自动点击邮件里的任何链接。
5. **v1 服务器不发任何邮件。** 登录走 GitHub，通知走 app 内；省掉出站通道、发信域名信誉与退信处理。

## 域名规划

全部挂在 `zhuwenq.cc` 这个 Cloudflare zone 下（前提：`zhuwenq.cc` 的 DNS 托管在 Cloudflare）。

| 主机名 | 用途 | 记录 |
|---|---|---|
| `quire.zhuwenq.cc` | **收信域**：`quiet-river.k7m2qa@quire.zhuwenq.cc` | Email Routing 子域自动生成的 MX / SPF TXT |
| `api.quire.zhuwenq.cc` | API Worker、GitHub OAuth 回调、"打开 Quire"落地页 | Worker Custom Domain |

收信与 API 分开主机名：MX 只在 `quire.zhuwenq.cc`，不影响 `zhuwenq.cc` 根域已有的邮箱（如果有）；以后换正式域名时，API 与收信可以分别迁移。

### 子域收信的限制（已查证，2026-11-25，Cloudflare Email Service 文档）

| 限制 | 值 | 来源 | 对 Quire 的影响 |
|---|---|---|---|
| **catch-all 只支持根域** | 子域必须逐个写字面地址规则 | Email routing rules › Configure rules with Wrangler："Catch-all entries support apex domains only. To route mail sent to an Email Routing subdomain, list each literal recipient address" | `*@quire.zhuwenq.cc → Worker` 不可行；每个地址都要一条规则 |
| 每个域名的路由规则 | **200** 条 | Limits › Email Routing limits | 子域上最多 200 个可收信地址（子域是否与根域共享这 200 条文档未写明，保守按共享算，并扣掉根域已有规则） |
| 每个 zone 的 Email 域名数 | 30（含根域） | Limits › Zone limits | 理论上可以开多个子域摊规则，但属于绕限制，不采用 |
| 子地址（`+`） | 支持（RFC 5233），需在 Email Routing › Settings 打开；`user+x@` 回落到 `user@` 的规则，`+x` 保留在 `message.to` | Email routing addresses › Subaddressing | **别名不占规则**：用 `+` 实现 |
| 单封大小 | 25 MiB，超出在 SMTP 阶段拒收 | Limits | 我们自己的 10 MB 上限在 Worker 里再拒 |
| DMARC | 按发信方 DMARC 策略认证失败的信在进 Worker **之前**就被拒；RBL 上的 IP 也被拒 | Email lifecycle › Stage details | "未验证发信人"只会出现在 `p=none` 的发信方；`p=reject` 的伪造信根本到不了 |
| Email Worker 的 CPU | 按普通 Worker 计：**Free 10 ms / Paid 5 min**；Free 计划下"复杂处理可能超限导致这封信处理失败（`EXCEEDED_CPU`）" | Limits › Routing to Workers on the Workers Free plan | 只计 CPU，不计等待 I/O 的时间。入站 Worker 做成"薄"的（见"入站 CPU 预算"），典型信件预计 1–3 ms，Free 可行；是否上 Paid 由第 0 刀实测决定 |
| 出站 Email Sending | Free 只能发给已验证的目标地址；Paid 可发任意地址（2026-11-24 changelog） | Changelog | 上 Paid 后 `mailto:` 退订可以做 |

### 结论与做法

**alpha 阶段继续用 `quire.zhuwenq.cc`，但每个用户只占 1 条路由规则**：

- 每个用户的**基础地址**（`quiet-river.k7m2qa@quire.zhuwenq.cc`）= 1 条"该地址 → Worker"规则，由 API Worker 在创建账号时调 Cloudflare API 建立、停用 / 删号时删除（API token 只授予该 zone 的 Email Routing Rules 编辑权限，存 Secret）。
- **别名全部用子地址实现**：`quiet-river.k7m2qa+stratechery@quire.zhuwenq.cc`。别名登记在 D1，停用后由 Worker `setReject`；不占规则。
- 主地址轮换期间旧地址保留 14 天 → 单用户峰值 2 条规则。
- 预算：200 − 根域已有规则 − 10 条余量 − 轮换余量 ≈ **150 个用户**。API 在剩余规则 < 10 时关闭新用户收信开通（登录不受影响），Settings › Account 显示"邮件订阅名额已满，候补中"。
- **公开发布前换专用域名**（例如另购一个短域名，整个 zone 只给 Quire），在根域上开 catch-all → Worker，规则数不再是瓶颈；`quire.zhuwenq.cc` 的地址按"待定问题 3"保留转收期。

不采用的办法：在 `zhuwenq.cc` 根域开 catch-all（会吞掉根域所有邮件，且地址不带 quire 品牌）；开多个子域分摊规则（绕限制、地址不统一）；入站换 AWS SES（多一个云，alpha 不值得）。

## 总体结构

```mermaid
flowchart LR
  subgraph Sender["发信方"]
    NL["Substack / Beehiiv / Mailchimp …"]
  end
  subgraph CF["Cloudflare（zhuwenq.cc zone）"]
    ER["Email Routing（quire.zhuwenq.cc）"]
    EW["Worker: email() 入站"]
    API["Worker: fetch() API（api.quire.zhuwenq.cc）"]
    CRON["Cron Trigger：过期清理"]
    D1[("D1：users / devices / addresses / senders / messages")]
    R2[("R2：原始 .eml（加密，≤ 30 天）")]
  end
  GH["GitHub OAuth"]
  subgraph Mac["Quire 桌面（Tauri）"]
    ACC["account.rs：登录、令牌、Keychain、deep link"]
    MAIL["mail.rs：拉取、MIME、入库"]
    SQL[("quire.sqlite")]
  end
  NL -- SMTP --> ER --> EW
  EW --> R2
  EW --> D1
  API <--> D1
  API <--> R2
  CRON --> D1
  CRON --> R2
  API <--> GH
  ACC <--> API
  MAIL -- "GET /v1/mail?after=seq" --> API
  MAIL --> SQL
```

## 一、账号体系

### 身份：只用 GitHub

- v1 唯一登录方式是 **GitHub**。Quire 的用户（读 arXiv、技术博客、用 Codex CLI 的人）几乎都有 GitHub 账号；不做密码、不做邮箱验证码，服务器因此不需要出站邮件。
- 用 **GitHub OAuth App**（不是 GitHub App）：只为登录，scope 为 `read:user user:email`。拿到资料后**立即丢弃 GitHub access token**，不保存、不代用户调用 GitHub。
- 身份键是 GitHub 的**数字 user id**（login 可以改名，id 不变）。login、头像、主邮箱（已验证的 primary email，可能为空）只作展示。
- 账号恢复 = 能登录 GitHub。丢了 GitHub 账号就丢了 Quire 账号；可接受，因为服务器上只有 30 天内的待取信件，库在本地。
- 以后需要非 GitHub 用户时再加 Sign in with Apple；`users` 表为此留 `apple_sub` 列。

### 回答：deep link 更好吗？

**用 GitHub 登录时，需要一种"浏览器把结果交回 app"的方式，deep link 是发布版的最佳选择，loopback 作为开发版与兜底。**

| 方式 | 体验 | 安全 | 工程 |
|---|---|---|---|
| **Deep link** `quire://auth/callback` | 浏览器授权后弹"打开 Quire？"，确认即回到 app 并置前 | 自定义 scheme 在 macOS 上不独占，别的 app 可抢注 → 必须配 PKCE | 需引入 `tauri-plugin-deep-link`，scheme 写进 Info.plist；**`tauri dev` 的裸二进制收不到**，要 `tauri build --debug` 装到 /Applications 才能测 |
| Loopback `http://127.0.0.1:<随机端口>/callback` | 浏览器留一个"可以关掉此页"的标签，app 需主动置前 | 只监听本机；同样配 PKCE | 无需注册，开发版直接可用；要临时起一个 HTTP 监听 |
| Device flow（在 github.com 输入 8 位码） | 要手动输码，最差 | 无需 client secret | 最简单，但体验不符合 Quire |

另外，deep link 以后还有别的用途（浏览器扩展 / 分享菜单 `quire://open?url=…` 直接存进库），一次接入长期受益。

所以：**发布版走 deep link，开发版（以及 deep link 未被系统处理时）走 loopback**，服务器接受两种 `redirect`，app 通过编译期标志选择。

### 登录流程（双层 PKCE）

GitHub 的 OAuth App 换 token **必须带 client_secret**（PKCE 只是附加保护），所以换 token 只能在服务器上做。桌面 ↔ 服务器之间再用一层 PKCE，防止抢注 `quire://` 的恶意 app 截走回调里的一次性码。

```mermaid
sequenceDiagram
  participant App as Quire 桌面
  participant B as 系统浏览器
  participant S as api.quire.zhuwenq.cc
  participant G as GitHub
  App->>App: 生成 state、code_verifier（PKCE-A）
  App->>B: 打开 /v1/auth/github/start?state&code_challenge&redirect=deeplink
  B->>S: GET start
  S->>S: 存 pending（10 分钟），生成自己的 state 与 PKCE-B
  S-->>B: 302 → github.com/login/oauth/authorize
  B->>G: 用户授权
  G-->>B: 302 → /v1/auth/github/callback?code
  B->>S: GET callback
  S->>G: code + client_secret + PKCE-B → access token
  S->>G: GET /user、/user/emails
  S->>S: 丢弃 GitHub token；按 github_id upsert 用户；签发一次性 login_code（60 秒，绑定 PKCE-A）
  S-->>B: 落地页：自动跳 quire://auth/callback?code&state，附"没有打开？点这里"
  B->>App: deep link（或 loopback）
  App->>App: 校验 state
  App->>S: POST /v1/auth/exchange {code, code_verifier, device}
  S-->>App: {accessToken, refreshToken, user, deviceId}
```

桌面端要点：
- `tauri.conf.json` 加 `plugins.deep-link.desktop.schemes: ["quire"]`；Rust 侧 `on_open_url` 收到 URL 后交给 `account.rs`，只接受与内存里 pending `state` 匹配的回调，5 分钟内有效，其余一律忽略。
- 开发版：`account.rs` 在 `127.0.0.1:0` 起一个一次性监听，`redirect=loopback:<port>`，收到回调或 5 分钟超时即关闭。
- 服务器只允许两种回跳目标：`quire://auth/callback` 与 `http://127.0.0.1:<port>/callback`，不接受任意 URL。
- Settings › Account 在等待回跳期间显示"在浏览器里完成登录…"与 Cancel；超时给出"重新打开浏览器"。

### 令牌与会话

| 项 | 设计 |
|---|---|
| Access token | Ed25519 签名 JWT（Workers WebCrypto 原生支持），6 小时，只在内存里；每次请求校验设备 `revoked_at`，远程踢设备仍即时生效 |
| Refresh token | 不透明随机串，每设备一条且保持稳定（不在每次刷新时轮换，避免断网/丢回包误杀会话）；服务器只存哈希；登出、移除设备或删号时吊销 |
| 存储 | refresh token 存 macOS Keychain（复用已有的 `security-framework` 依赖，单独一个 item `Quire Account`）；`settings.json` 只存 userId / login / deviceId 等非机密信息 |
| 设备 | 每次登录登记一台设备（主机名、平台、版本）；Settings › Account 列出并可移除，移除即吊销 |
| 刷新 | `account.rs` 内单飞（同一时刻只有一个刷新请求），401 时刷新一次再重试 |
| 离线 | 令牌过期不影响任何本地功能；邮件来源显示"需要重新登录" |
| 通知 | 新设备登录、删号请求不发邮件，改为下次任一设备启动时在 Settings › Account 显示一条提示 |

### 防滥用

- `auth/github/start`、`auth/exchange`、`auth/refresh` 走 Workers Rate Limiting（按 IP / 按用户）。
- pending 与 login_code 都单次使用、短时过期、存哈希。
- GitHub 账号注册时间 < 7 天的，地址上限减半（拦批量注册）。

### 删号

`DELETE /v1/me` → 立即停用全部地址（之后来信拒收）、吊销所有设备；7 天冷静期内重新用 GitHub 登录可撤销；到期由 Cron 硬删除 D1 行与 R2 原信。地址进入墓碑表，永不再分配给别人。本地库不受影响。

### 服务端数据（D1）

```sql
users          (id, github_id INTEGER UNIQUE, github_login, avatar_url, email NULL,
                apple_sub UNIQUE NULL, plan TEXT NOT NULL DEFAULT 'free',
                created_at, delete_requested_at)
auth_pending   (id, state_hash, app_code_challenge, redirect, gh_state, gh_verifier,
                created_at, expires_at)
login_codes    (code_hash PRIMARY KEY, user_id, app_code_challenge, expires_at, used_at)
devices        (id, user_id, name, platform, app_version, created_at, last_seen_at,
                refresh_hash, refresh_family, revoked_at, mail_cursor)
```

## 二、邮件订阅

### 地址与上限

- 用户在 Settings › Account 点"获取收信地址"后（`POST /v1/addresses/enable`）才分配**主地址**——登录本身不占路由规则，规则只留给真正用邮件订阅的人：`<词>-<词>.<6 位 base32>@quire.zhuwenq.cc`，如 `quiet-river.k7m2qa@quire.zhuwenq.cc`。好读、好口述，不可枚举。主地址对应 Cloudflare 上的 1 条路由规则（见"子域收信的限制"）。
- **别名 = 登记过的子地址**：`quiet-river.k7m2qa+stratechery@quire.zhuwenq.cc`。为单份刊物建别名；某发信方泄露地址后单独停用即可（Worker 拒收该 `+tag`）。别名不占 Cloudflare 规则，但占 Quire 的地址名额。
- 未登记的 `+tag` 也照收，**不算名额**，投递时记下 tag 便于分组；Settings 提供"只接收已登记的别名"开关，打开后未登记 tag 一律拒收。

**上限**（按 `users.plan` 查配置，服务端在 D1 事务里强制；超出返回 `ADDRESS_LIMIT` 并附当前用量）：

| 限制 | free | 说明 |
|---|---|---|
| 同时启用的地址 | **5**（主地址 + 4 个别名） | 停用后释放名额 |
| 30 天内新建地址 | **10** | 防止"建了停、停了建"规避上限；停用不退回此额度 |
| 主地址轮换 | 30 天 1 次 | 轮换 = 新建主地址 + 旧主地址 14 天后停用（给用户时间改订阅） |
| 已停用地址 | 不可重新启用 | 进墓碑，全局不再分配 |
| 单地址每小时来信 | 200 封 | 超出照收但标 `throttled`，连续触发则自动停用并提示 |
| 单封大小 | 10 MB | SMTP 阶段拒收 |
| 账号暂存总量 | 500 MB | 超出拒收新信，提示用户打开 app 取信 |

新 GitHub 账号（注册 < 7 天）：同时启用 2 个、30 天新建 4 个。

```sql
addresses  (id, user_id, local_part UNIQUE, label, is_primary, created_at, disabled_at, disable_reason)
address_tombstones (local_part PRIMARY KEY, disabled_at)
```

### 入站（Email Worker）

Worker 的 `email()` 处理器收到一封信：

0. （Cloudflare 已在此之前拒掉：> 25 MiB、按 DMARC 策略认证失败、RBL 上的发信 IP、没有对应路由规则的收件人。）
1. 解析收件人：从 `message.to` 拆出基础地址与 `+tag`，查 `addresses`；基础地址不存在 / 已停用 / 在墓碑里，或该 tag 是已停用的别名，或开了"只接收已登记别名"而 tag 未登记 → `message.setReject()`。
2. 大小、频率、账号暂存总量检查，不通过 → 拒收或标记。
3. 直接读运行时已解析好的 `message.headers`（不在 Worker 里跑 MIME 解析）：`From`、`Subject`、`Message-ID`、`List-Id`、`List-Unsubscribe`、`List-Unsubscribe-Post`、`Date`，以及 `Authentication-Results` 里的 SPF / DKIM / DMARC。
4. **发信人键**：有 `List-Id` 用它，否则用 `From` 地址（小写）。按 `(user_id, key)` upsert `senders`；已屏蔽 → 静默丢弃（不拒收，避免暴露地址有效）。
5. 原信读入内存后 AES-GCM 加密（WebCrypto；每用户数据密钥，由 Worker Secret 中的主密钥包装）写 R2，**不压缩**；`messages` 插一行，`seq` 单调递增，`expires_at = now + 30d`。
6. 只按头打廉价标记：`gmail-forwarding`（`From` 为 `forwarding-noreply@google.com`）。需要读正文的识别（订阅确认信、抽 Gmail 确认码）放到桌面端做——桌面端本来就要完整解析 MIME。

#### 入站 CPU 预算

Free 计划每次调用 10 ms CPU；等待 D1 / R2 的时间不算。超限时调用以 `EXCEEDED_CPU` 失败，这封信处理不了。**Cloudflare 此时回给发信服务器的是临时错误（发信方会重试）还是永久拒收，文档没写，第 0 刀要实测。** 无论哪种，后果都一样严重：CPU 开销按信件大小走，同一封信重试还会超限，最终被退回；Substack、Mailchimp 等平台几次退信后会把这个地址标成无效并停止发送，用户只会看到"这份刊物不来了"。

所以入站 Worker 只做廉价的事：

| 步骤 | 开销（200 KB 的信，估算） | 说明 |
|---|---|---|
| 读 `message.headers`、查 D1 | < 0.5 ms | 头由运行时解析好；D1 是 I/O |
| 把 `message.raw` 读进内存 | < 0.5 ms | 只是复制字节 |
| AES-GCM 加密 | < 0.5 ms | 原生实现（BoringSSL），每 MB 约 1 ms 量级 |
| 写 R2、写 D1 | ≈ 0 | I/O |
| ~~gzip~~ | 2–4 ms，2 MB 的信 20 ms 以上 | **去掉**：R2 很便宜，没必要压缩 |
| ~~在 Worker 里解析 MIME 与正文~~ | 随大小与 HTML 复杂度增长，不可控 | **去掉**：放到桌面端 |

这样典型信件预计 1–3 ms，10 MB 上限的大信约 10 ms 上下（边缘情况）。Newsletter 的图片几乎都是远程链接，典型大小 50–300 KB；内嵌 base64 图片的大信是少数。

决策规则（第 0 刀）：用 20 封真实 Newsletter（含 2–3 封 > 2 MB）走一遍，在 Workers Logs 里看每次调用的 `cpuTime`。p99 < 5 ms → 留在 Free；否则上 Workers Paid（$5/月，每次 30 s 默认、最高 5 min CPU）。同时用一个故意空转耗尽 CPU 的测试 Worker，看发信方收到的是 4xx 还是 5xx。

**实测（2026-12-04，线上 `quire-server`，`wrangler tail`）**：8 封入站，12 KB ×2、70–94 KB ×6，CPU 分别为 12 / 8 / 6 / 5 / 6 / 4 / 10 / 6 ms，中位数 6 ms，最大 12 ms，全部 `outcome: ok`。CPU 与信件大小无关，以固定开销为主——同一 Worker 上直接返回 404 的请求也要 2–7 ms。估算（1–3 ms）偏低，p99 < 5 ms 的门槛没有达到。

```sql
senders  (id, user_id, key, display_name, first_seen_at, last_seen_at, message_count,
          list_unsubscribe, list_unsubscribe_post, blocked_at, unsubscribed_at)
messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id, user_id, address_id, plus_tag,
          sender_id, message_id, subject, received_at, size, auth TEXT, flags TEXT,
          blob_key, expires_at)
```

### 投递到设备（拉取）

- 沿用现有 `SyncCoordinator`：每次 tick（≤ 15 分钟）、启动后、手动 Sync now 时额外跑 `mail::pull`，与 feed 同步共用一把锁。
- `GET /v1/mail?after=<seq>&limit=20` 返回元数据 + 原信（服务端解密后经 HTTP `Content-Encoding` 压缩传输；单批 ≤ 20 封，控制在 Free 计划每请求的子请求上限内）；处理完一批 `PUT /v1/devices/self/cursor {seq}`。
- **每台设备一个游标**，各设备各自入库；服务器到期即删，与是否取走无关——新设备登录可以补回最近 30 天。
- 前台实时推送（SSE / WebSocket）v1 不做；需要时再引入 Durable Objects。

### 入库（桌面）

```
mail.rs
 ├─ pull()：拉一批 → 对每封：
 │    1. 按 message_id 去重（mail_messages 表）
 │    2. Rust 侧 mail-parser 解析 MIME：选 text/html（无则 text/plain → Markdown）、内联 cid 图片
 │    3. 找发信人对应的 source；没有 → 新建 kind = "email"
 │    4. normalizer.normalize_email(html, meta) → reader 文档 + markdown + plain
 │    5. items.upsert(source, [ItemInput{ external_id = Message-ID, content = Some(..), summary_only = false, meta.kind = "newsletter" }])
 │    6. 原信写 <userData>/mail/<item>.eml.gz，作为"保留的原始页面"
 └─ 推进游标；发 `mail:received` 事件刷新 Inbox
```

本地 schema v5：

```sql
-- sources 复用：kind = 'email'，locator = 'email:<sender key>'，site_url = 刊物主页（从邮件链接推断）
ALTER TABLE sources ADD COLUMN remote_id TEXT;      -- 服务器 senders.id，用于退订 / 屏蔽
CREATE TABLE IF NOT EXISTS mail_messages (
  message_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  source_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  raw_path TEXT NOT NULL,
  auth TEXT NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]'
);
```

`items.link`：邮件里有"在浏览器中查看"就用它；没有则为 `quire-mail://<item>`，"打开原文"显示原始邮件（隔离渲染、禁远程资源）。邮件来源的健康度用"最近收到时间"表达（超过平均间隔 3 倍显示"安静了"，不是"失败"）。

### normalizeEmail（`packages/normalize`）

| 处理 | 说明 |
|---|---|
| 布局表格展开 | 按"单列 / 宽 100% / 无表头"识别布局表并展平，数据表保留 |
| 预览文本剔除 | `display:none` / `max-height:0` / `mso-hide` 的 preheader |
| 头尾剔除 | "View in browser"、社交按钮、退订 / 偏好 / 邮寄地址页脚；按平台指纹（Substack、Beehiiv、Buttondown、Ghost、Mailchimp、ConvertKit）+ 通用链接密度规则，记入 `rulesApplied` |
| 追踪像素 | 1×1、隐藏 img、已知追踪域直接删除，不抓取 |
| 图片 | 内容图片走现有图片缓存；Settings 提供"Newsletter 不加载远程图片"开关（入库时抓图会被发信方记为一次打开） |
| 元数据 | 标题 = Subject（去 `[刊名]` 前缀）；作者 = From 显示名；出版物 = List-Id 名 / 发信人名；日期 = Date 头 |
| 质量信号 | 退回纯文本时打 `EMAIL_TEXT_FALLBACK`，沿用低质量横幅与 Report… |

评测：`eval/email/` 收 20–30 封真实 `.eml`（覆盖上表平台与 3–5 份中文周报），沿用 golden + judge；用户报告 bundle 附 `.eml.gz` 即可成为语料。

### 发信人管理

- **Unsubscribe**：有 `List-Unsubscribe-Post: List-Unsubscribe=One-Click`（RFC 8058）→ 服务器代为 POST；只有 https 链接 → 在浏览器打开让用户完成；只有 `mailto:` → v1 不支持（服务器不发信），提示改用 Block。
- **Block**：服务器丢弃该发信人后续来信。
- **Pause**：只在本地生效，新信直接进 dismissed。

### 特殊信在 Inbox 的样子

- **订阅确认信**：卡片变体"确认订阅 · 刊名"，主按钮在系统浏览器打开确认链接，确认后自动 dismissed。
- **Gmail 转发确认**：卡片直接显示确认码与"复制"。
- **DMARC 未通过**（只会是发信方策略为 `p=none` 的信，`p=quarantine/reject` 的已被 Cloudflare 拒收）：照常入库，来源名旁显示"未验证发信人"。

## 三、Cloudflare 组件

| 组件 | 用途 | 是否 v1 |
|---|---|---|
| **DNS**（`zhuwenq.cc` zone） | `api.quire` 的 Worker 自定义域；`quire` 的 MX / SPF | 是 |
| **Email Routing**（子域 `quire.zhuwenq.cc`，开启子地址） | 收信；每用户 1 条"基础地址 → Worker"规则，由 API 动态增删 | 是 |
| **Cloudflare API**（Email Routing Rules） | API Worker 调用它建 / 删路由规则；token 只给该 zone 的 Email Routing 编辑权限 | 是 |
| **Workers**（先 Free，按第 0 刀实测决定是否上 Paid） | 一个 Worker 两个入口：`email()` 入站、`fetch()` API 与 OAuth 回调落地页；框架用 Hono。入站保持"薄"，见"入站 CPU 预算" | 是 |
| **D1** | 用户、设备、地址、发信人、消息元数据、OAuth pending | 是 |
| **R2** | 原始 `.eml`（AES-GCM，不压缩），对象生命周期规则 35 天兜底删除 | 是 |
| **Secrets**（`wrangler secret`） | GitHub client secret、JWT 签名私钥、邮件数据主密钥 | 是 |
| **Rate Limiting binding** | 登录、刷新、拉取接口限流 | 是 |
| **Cron Triggers** | 每小时清理过期消息与 OAuth pending；每日硬删到期账号、检查暂存总量 | 是 |
| **Workers Logs / Observability** | 错误与入站拒收统计 | 是 |
| Queues | 入站后的重活（特殊信识别、发信人归类）异步化，入站量大时再上 | 否 |
| Durable Objects | 前台实时推送（SSE / WebSocket） | 否 |
| Email Sending | `mailto:` 退订、邮件通知；Paid 计划下可发任意地址，v1 仍不发信，第 D 刀再评估 | 否 |
| KV、Pages、Turnstile | 不需要：D1 足够；落地页由 Worker 直接返回；无网页表单 | 不用 |

`wrangler.toml` 骨架：

```toml
name = "quire-server"
main = "src/index.ts"
compatibility_date = "2026-11-01"

routes = [{ pattern = "api.quire.zhuwenq.cc", custom_domain = true }]

[[d1_databases]]
binding = "DB"
database_name = "quire"
database_id = "…"

[[r2_buckets]]
binding = "MAIL"
bucket_name = "quire-mail"

[[ratelimits]]
name = "AUTH_LIMIT"
namespace_id = "1001"
simple = { limit = 20, period = 60 }

[triggers]
crons = ["0 * * * *", "30 3 * * *"]

[observability]
enabled = true
```

`wrangler.toml` **不写** `addresses` 字段：Wrangler 会把它当作该 Worker 全部路由规则的唯一来源，部署时会覆盖 API 动态建的规则（写空数组会删光）。路由规则只由 API Worker 管理。部署由 GitHub Actions 跑 `wrangler deploy` 与 `wrangler d1 migrations apply`。

费用：Email Routing 免费。Workers 先用 Free：每天 10 万次请求（约 150 个用户、每台设备每 15 分钟拉一次，每天约 3–4 万次，够用）、每次 10 ms CPU、每账号 5 个 Cron Trigger（我们用 2 个）。触发以下任一条件就上 Workers Paid（$5/月）：入站 CPU p99 ≥ 5 ms、日请求量超过 6 万次、需要给任意地址发信（`mailto:` 退订）。

## 四、界面

| 位置 | 内容 |
|---|---|
| Settings › Account（新） | 未登录："登录后获得一个收 Newsletter 的邮箱地址；其他功能都不需要账号" + Sign in with GitHub。等待中：浏览器提示 + Cancel。已登录：GitHub 头像与 login、地址列表（主地址复制、新建别名、停用，显示"3 / 5 启用 · 本月还可新建 7 个"）、设备列表、Sign out、Delete account |
| Add 面板（⌘N） | 新分段"By email"：主地址与复制、"为这份刊物生成专用地址"、Substack / Beehiiv / Gmail 转发的改订阅指引；粘贴的链接没有 feed 时作为提示出现 |
| 侧栏 Sources | 邮件来源与 feed 并列，信封图标，未读数照旧 |
| Sources 管理 | 所用地址、最近收到、发信人验证状态、Unsubscribe / Block / Pause |
| 阅读器 | 与 feed 条目相同；质量 pill 显示"from email"；Info › About 可查看原始邮件 |

新控件进 `@read/ui`，带 story 与键盘测试（ADR 0001）。

## 五、接口一览

```
GET    /v1/auth/github/start?state&code_challenge&redirect   → 302 GitHub
GET    /v1/auth/github/callback                              → 落地页，跳 quire:// 或 127.0.0.1
POST   /v1/auth/exchange   {code, code_verifier, device}     → {accessToken, refreshToken, user, deviceId}
POST   /v1/auth/refresh    {refreshToken}                    → {accessToken, refreshToken}
POST   /v1/auth/logout                                       → 204
GET    /v1/me · DELETE /v1/me
GET    /v1/devices · DELETE /v1/devices/:id
PUT    /v1/devices/self/cursor   {seq}
GET    /v1/addresses                                         → {addresses[], limits, usage, acceptOnlyRegisteredAliases}
POST   /v1/addresses/enable                                  → 分配主地址（开通收信）
POST   /v1/addresses {tag, label?} · PATCH /v1/addresses/:id {disabled|label} · POST /v1/addresses/rotate-primary
PUT    /v1/addresses/settings {acceptOnlyRegisteredAliases}
GET    /v1/mail?after=&limit=                                → {messages[], next}
GET    /v1/senders · PATCH /v1/senders/:id {blocked}
POST   /v1/senders/:id/unsubscribe                           → {method: "one-click"|"browser"|"unsupported", url?}
```

桌面端 Tauri 命令：`account_status`、`account_sign_in`、`account_cancel_sign_in`、`account_sign_out`、`account_delete`、`account_devices`、`account_remove_device`、`mail_addresses`、`mail_create_alias`、`mail_disable_address`、`mail_sync_now`、`source_unsubscribe`、`source_block`；事件 `account:changed`、`mail:received`。新增 Rust 模块 `account.rs`（OAuth 编排、deep link / loopback 回调、令牌、Keychain）与 `mail.rs`（拉取、`mail-parser` 解析、入库）；新增依赖 `tauri-plugin-deep-link`、`mail-parser`。服务端新增 `apps/server`，共享类型放 `packages/protocol`。

## 六、隐私与安全清单

- 服务器能读到：GitHub id / login / 主邮箱、设备名、暂存期内的来信、发信人列表。读不到：库、批注、阅读行为、哪封信被读过。不保存 GitHub token。
- 原信 30 天硬过期（R2 生命周期 35 天兜底）；删号 7 天后硬删。
- 不做已读回执；追踪像素入库时删除；不自动点击邮件内任何链接。
- 以后可升级端到端：设备登录时上传公钥，Worker 只解析必要头，正文用设备公钥 sealed box 加密。v1 不做。

## 七、分刀

| 刀 | 内容 | 做到什么算完 |
|---|---|---|
| 0 打通 | `zhuwenq.cc` 的 Email Routing 加子域 `quire`、开子地址；手工建一条 `test@quire.zhuwenq.cc → Worker` 规则；用 API 建 / 删一条规则；查根域已占用的规则数 | 发往 `test+a@quire.zhuwenq.cc` 的信进 Worker 且 `message.to` 带 `+a`；发往未建规则地址的信被拒；20 封真实 Newsletter 的入站 `cpuTime` p99 已测出，并据此定下 Free 还是 Paid；CPU 超限时发信方收到的错误类型已知 |
| A 账号 | `apps/server`（Workers + D1）、GitHub OAuth、deep link + loopback、令牌轮换、设备、Settings › Account | 发布构建经 deep link 登录、开发构建经 loopback 登录；两台 Mac 可互相移除设备；断网无功能退化 |
| B 收信 | Email Worker、地址与上限、R2、`/v1/mail`、`mail.rs`、`email` 来源；排版先用现有 `normalize_html` | 订阅一份 Newsletter 与一份中文周报，新刊 15 分钟内进 Inbox 可读可划线；第 6 个地址被拒并显示用量 |
| C 排版 | `normalizeEmail`、`eval/email` 20 封 + golden + judge | 通过率 ≥ 85%，judge 无 MAJOR |
| D 管理 | 别名、Unsubscribe / Block / Pause、确认信与 Gmail 转发卡片、DMARC 标记 | 一键退订成功；Gmail 转发全流程可在 Quire 内完成 |
| E 以后 | Sign in with Apple、实时推送、Email Sending、端到端加密、正式域名迁移 | — |

## 待定的问题

1. ~~`zhuwenq.cc` 的 DNS 是否已在 Cloudflare~~：已确认托管在 Cloudflare。
2. ~~上限数值~~：已确认 5 启用 / 30 天 10 个 / 500 MB。
3. 以后换正式域名时，旧的 `@quire.zhuwenq.cc` 地址需要保留转收，迁移前要定保留期。
4. 子域上约 150 个用户的收信名额是否够 alpha；不够就提前买专用域名。
