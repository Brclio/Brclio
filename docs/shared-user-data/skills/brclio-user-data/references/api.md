# 统一身份与应用数据 API

中央 origin：`https://tools.brclio.com`。以下路径均以 `/api/account` 开头。上线前对实际部署验证，本文不能证明接口已经发布。

这些账号接口只读写 `GITHUB_DATA_REPOSITORY=BrclioData/BrclioUserData`。全局程序配置由中央服务的 `src/config.js` 使用 `GITHUB_PROGRAM_DATA_REPOSITORY=BrclioData/BrclioData`，不通过用户数据接口保存；最新分库调整的部署状态独立核验。UserData 根 `apps/<appId>.json` 是账号数据 schema 清单，程序公共资料另放 ProgramRepo。

## 会话与代理

同源网页：`credentials:'same-origin'`，服务端设置 `__Host-brclio_user` HttpOnly/Secure/SameSite=Lax Cookie，写请求携带 session 返回的 `X-CSRF-Token` 和同源 `Origin`。网页会话当前有效期七天。

桌面或服务端代理：发送 `X-Brclio-Client: native`，请求不带 `Origin`；注册/登录返回 `token`，后续请求发送 `Authorization: Bearer <token>`。默认原生会话有效期三十天。新版桌面和 Android 客户端在请求上额外发送 `X-Brclio-Persistent-Session: 1`，新签发的原生会话无固定到期时间。持仍有效的旧 Bearer 查询 `GET /api/account/session` 时，带此请求头可在响应的 `token` 字段获得长期会话令牌。主进程应原子替换本地令牌，同一登录会话的两个令牌可通过一次退出共同撤销。Bearer 是当前用户会话，不是 GitHub App installation token 或其他 GitHub 凭据。会话服务端可撤销；不能仅检查本地 token 到期时间就认为仍有效。

原生小程序由 `wx.request` 访问 `https://pocket.bornforthis.cn/api/account/*`；不携带浏览器 Origin，代理转发时使用 native 方式。浏览器网页若另行接入，则使用自身同源代理并保持正常 Origin 行为。代理检查来源规则、固定允许的路径/方法与上游 `https://tools.brclio.com`，去掉 Cookie，不转发客户端指定的上游地址、Host 或任意敏感头。代理和客户端均不持有 GitHub App 私钥、App JWT、installation token 或个人 Token，不得以 GitHub 凭据代替用户登录。新程序只接中央 API，不创建各自 GitHub 凭据。登录令牌留在当前用户客户端会话中，不能写入业务云数据。微信合法域名、原生小程序/H5 各自接入和部署状态另行核实。

## 身份端点

| 方法与路径 | 请求 JSON / 说明 | 成功数据 |
| --- | --- | --- |
| `POST /code` | `{email}`，注册验证码，邮箱 trim 后小写 | `{ok,retryAfter,...}`；已注册邮箱可返回 `409 EMAIL_EXISTS` |
| `POST /register` | `{username,email,password,code}` | `{user,csrf,token?}`；native 返回 token |
| `POST /login` | `{identifier,password}`，identifier 为账号或邮箱 | `{user,csrf,token?}` |
| `GET /session` | Cookie 或 Bearer | `{user,csrf,passwordEnabled,passwordSessionPolicies,providerUnlinkEnabled,googleEnabled,githubEnabled,emailEnabled}`；未登录 user 为 null |
| `POST /logout` | `{}`，当前用户会话 | `{ok:true}`，撤销当前会话 |
| `PUT /profile` | `{username,nickname}` | `{user}`；用户名冲突返回 409 |
| `POST /oauth/unlink` | 会话声明 `providerUnlinkEnabled: true` 时，用户确认后提交 `{provider,expectedUserId,confirmed:true}`。支持 `google` 与 `github`。 | `{ok:true,user}`。当前账号变化、身份归属冲突或仅剩最后一种可用登录方式时返回 409。再次使用已解绑身份，需要先登录并显式关联。 |
| `POST /password/devices` | `{expectedUserId,currentPassword?,newPassword,sessionPolicy}`。账号须与发起修改时一致。已有密码须提供当前密码。会话接口返回 `passwordSessionPolicies: true` 时，新客户端可传 `keepAll` 保留全部登录，或传 `signOutAll` 退出所有设备（含当前设备）。 | `{ok:true,passwordEnabled:true,sessionPolicy}`。全部退出时额外返回 `signedOutAll:true` 并清除登录 Cookie。 |
| `POST /password` | 兼容端点。省略 `sessionPolicy` 时仅保留发起请求的会话。 | `{ok:true,passwordEnabled:true}`。携带选择时沿用上方响应。 |

用户名 trim/NFKC 后 3–32 字符，仅中央服务现有规则允许的字母、数字和 `_.-`，首字符必须为字母或数字。密码长度 8–128；注册验证码六位。昵称 trim/NFKC 后至多 40 字符，禁止控制符和换行类字符。客户端校验服务于交互；以中央服务校验为准。

`user` 是 `{id,username,nickname,email,avatarUrl,providers}` 的公开资料投影；不含密码、密码派生记录或 sessions。普通客户端不能通过邮箱读取其他用户的资料。需要扩展资料或邮箱变更时，在中央身份服务增加原子索引更新，不在业务数据中另建身份。

### 第三方登录与客户端授权

网页根据 `GET /session` 返回的 `googleEnabled` 和 `githubEnabled` 显示入口。浏览器访问 `GET /github/start` 后，Worker 用独立签名 Cookie 绑定 state 和 PKCE 验证值，以 `user:email` 权限发起授权。`GET /github/callback` 用授权码读取 GitHub 用户 ID 与已验证的主邮箱。首次可以关联同邮箱且已验证的现有账号，或创建新账号。之后按 GitHub 用户 ID 登录，GitHub 邮箱变更时保持原 Brclio 身份与资料。

Google 网页使用 `GET /google/start` 和 `GET /google/callback`。首次登录可用 Gmail 或 Google Workspace 托管的已验证邮箱自动创建账号或关联同邮箱的已验证 Brclio 账号。第三方邮箱用户收到 `/account?error=google_email_proof` 后，先用邮件验证码注册或用原方式登录，再从账号设置显式关联 Google。设备登录页先确认本次客户端登录。完成关联后，再次登录按 Google `sub` 识别原用户。

网页在「账号设置」发起 `GET /{google|github}/start?link=1&expectedUserId=<id>`，OAuth 回调使用发起绑定的网页会话。原生客户端使用当前 Bearer 调用 `POST /device/link/start` 并提交 `{challenge,provider,expectedUserId}`。浏览器授权后，同一客户端用原会话和 verifier 轮询 `GET /device/poll`。收到 `{linkReady:true,provider,email}` 后向用户展示第三方邮箱，确认后以 `POST /device/link` 提交 `{id,verifier}`，取得 `{ok:true,user}`。不同邮箱可以关联，已经属于其他 Brclio 账号的第三方身份或邮箱会被拒绝。

普通客户端登录流程如下。

1. 原生端生成随机 verifier，将其 SHA-256 摘要编码为无填充 base64url，作为 `challenge` 发送至 `POST /device/start`。请求体为 `{challenge,provider}`，其中 `provider` 可以是 `github` 或 `google`，旧客户端省略时沿用 Google。服务器返回 `{id,url}`，请求有效期为五分钟。
2. 客户端在系统浏览器打开返回的 URL。GitHub 登录成功回到 `/account?device=<id>`，用户在网页明确批准本次设备登录，网页以当前会话和 CSRF 提交 `POST /device/approve`，请求体为 `{id}`。取消或失败回到 `/account?error=github`，若签名 Cookie 绑定了设备，则附上 `device`。
3. 原生端以 `GET /device/poll?id=<id>&verifier=<verifier>` 轮询。等待授权时返回 `{pending:true}`，批准后返回当前用户与客户端专用的 Brclio Bearer。成功领取一次即消费该设备请求。

## Brclio 数据兼容接口

`GET /data` 返回 `{userId,preferences,updatedAt,revision}`。`PUT /data` 请求为 `{preferences,revision?}`，成功返回同形响应。新版客户端必须使用读到的 revision；旧版省略 revision 的行为仅作兼容，对相同偏好仍可能后写覆盖。

持久化路径：`users/<id>/apps/brclio/data.json`，封装为 `{version:1,revision:n,preferences:{},updatedAt}`。仅当新路径不存在，读取旧 `users/<id>/data.json`；首次后续写入会生成新路径，旧文件保留且只读。保留封装和 preferences 中未知字段。

允许的偏好：`pathMode` 为 absolute/relative；`quoteMode` 为 none/double/single/auto；`separator` 为 native/forward/backward；`joinWith` 为 newline/space/comma；`trailingSlash` 为 boolean。不能用此兼容 API 保存其他程序的业务数据。

## 应用数据接口

当前仅登记 `GET/PUT /apps/miniapp/data`。未来 appId 须同步修改应用清单和中央显式注册表及校验/测试；客户端请求任意其他 appId 返回 404。

不存在数据时 GET：

```json
{"userId":"<session-user-id>","appId":"miniapp","version":1,"revision":0,"data":{},"updatedAt":null}
```

PUT：

```json
{"revision":0,"data":{"duel":{"preferences":{"targetScore":3,"haptics":true,"names":["玩家一","玩家二"]},"matches":[]}}}
```

成功后 revision 加一，返回完整封装。服务端在一个 Git 事务内重新检查会话与 revision。客户端不得发送目标用户 ID；userId 始终来自会话。

`data` 是递归合并对象的 patch：两个值均为对象时递归合并；数组、数字、布尔、字符串、null 整体替换。省略不会删除。`null` 表示存储一个 JSON null，不表示删除对象键。所有未知 envelope/data 字段保留；应用升级不能只按已知字段重建整份记录。

`data` JSON 的 UTF-8 上限 12000 字节，完整请求上限 16384 字节，深度不超过 16，任一数组不超过 1000 项，任何深度禁止 `__proto__`、`constructor`、`prototype`。合并后的 data 同样必须满足上限。先预估字节并保留本机，不因 400 清空业务数据。

小程序业务键为 `duel.preferences:{targetScore:1|3|5,haptics:boolean,names:[string,string]}` 与 `duel.matches`。每局有 `{id,at,names,winner,scores,bestMs}`；`at` 是毫秒时间戳，winner 是 0/1，scores 是两个 0–5 整数，胜者得分为 1/3/5 且高于另一方，bestMs 为 0–5000 数字或 null。最多保留最近 20 局，稳定 id 用于识别重复比赛；沿用当前客户端对 id 字符和长度的校验。云端数组整体替换；需要合并本地/云端历史时先按 id 去重、按时间排序再截断，而非猜测服务端会合并数组。

中央服务读取已保存记录并在 PUT 递归合并后校验已知 `data.duel`，不满足时停止写入并保留原云端数据。`duel` 不存在时允许空数据及其他未知业务键；`duel` 一旦存在，必须含完整 `preferences` 和 `matches`。名字必须恰好两项，每项去除首尾空白后非空、原字符串最多 16 个 UTF-16 码元、无 U+0000–001F 或 U+007F 控制符。比赛 ID 为 1–80 位 `[A-Za-z0-9._:-]` 且同数组不重复，`at` 必须为至少 `1577836800000` 的 JavaScript 安全整数。未知对象字段保留，不根据已知 schema 重建或删除它们。

## 错误与重试

- `401`：保持本地数据，要求当前用户重新登录；不重放旧账号的待同步任务到新账号。
- `403`：修复 Origin、CSRF 或代理接入，不通过宽松 CORS 绕过。
- `409` + `REVISION_CONFLICT`：旧 revision 没有覆盖云端。先 GET 两边比较，保留本地，按业务规则或明确恢复选择处理；不得把旧 PUT 换上最新 revision 后盲目重试。
- `429`：遵守 Retry-After 与退避；不把限流当空用户或空数据。
- `5xx`、超时、JSON 不可解析：保留最后一次已知云端快照和本地未同步数据，先 GET 对账再判断是否重试。超时的 PUT 可能已成功，不能宣称必然失败。

“备份到云端”与“从云端恢复”先 GET 并展示预览。恢复必须得到用户对具体数据替换的明确选择；首次登录不自动清空本机或用默认值覆盖云端。交互已授权持续自动同步时，普通无冲突增量同步无需重复确认；冲突或恢复不能隐式选择丢弃一侧。
