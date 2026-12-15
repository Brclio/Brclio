# Brclio 客户端服务

`cloudflare/` 提供公开工具手册、用户账号、管理员后台和客户端所需的代理配置。账号与更新服务共用同一 Worker。账号及用户所属数据存入私库 `BrclioData/BrclioUserData`，程序全局资料存入私库 `BrclioData/BrclioData`。内置更新代理在客户端本地运行；安装包与 SHA256SUMS 清单只保存在 GitHub，由客户端直接通过代理连接 GitHub 下载。Cloudflare 不保存或中转安装包。

## 部署

单一 Worker 为 `brclio-client-services`，账号固定为 `cacceff607775c81f667b7a951d4639f`。主入口 `https://tools.brclio.com` 的根路径提供工具目录和文件路径示例，用户账号为 `/account`，管理员后台为 `/admin`。不需要 Pages、第二个 Worker 或付费存储。

同一 Worker 的生产别名 `https://brclio-client-services.aiyuechuang.workers.dev` 仅作为配置引导备用入口：只允许 GET `/api/client/update-proxy` 和 GET `/api/health`，主页、后台、登录和其它路径全部 404。已先部署该限制，再在正确账号控制台启用生产别名，配置持久化为 `workers_dev = true`；预览入口保持关闭。自定义域名上已确认的 Bot Fight Mode 质询不通过关闭整区防护解决。备用域名在各网络中的可达性需实际验证。

GitHub Builds 构建根目录为 `cloudflare`，构建命令 `npm ci && npm test`，部署命令由正确账号执行 `npm run deploy`。本地 CLI 若登录其它账号，不应用于部署。

Wrangler 在部署前执行 `npm run bundle:browser`，把原 `src/entry.js` 的 JavaScript、HTML/TXT 图预编译为 `dist/browser/brclio-client-services.mjs`。构建检查单输出、默认导出和仅运行时内建依赖；`no_bundle = true`、`find_additional_modules = false`、`upload_source_maps = false` 保证实际只上传这一个产物。真实 CLI 隔离验收中，八模块即使关闭 map 仍在激活后失败；同一业务的单文件连续两次上传与激活均健康，修复候选的新字节产物也通过重复部署。平台内部失效机制尚未确证，不能把 source map 认作唯一原因。该构建配置也适用于直接调用 Wrangler。

`npm run deploy` 的 `postdeploy` 门禁只向正式入口执行五项匿名 GET：首页、健康检查、匿名账号会话、固定客户端配置和正式版本摘要。门禁校验响应大小、内容类型及数据结构，并确认 GitHub、Google 和邮箱入口可用。支持 GitHub 登录的 Worker 还会返回 `githubEnabled` 配置标志。门禁不携带 Cookie 或 Authorization，不登录或写入用户数据。五项检查共享 60 秒总时限，每次请求最多 15 秒，暂态失败的接口最多尝试三次；任何必需项仍失败即退出 1。上传先于门禁完成，失败时线上已上传的版本仍需维护者复核和恢复。直接运行 Wrangler 后可在 `cloudflare/` 执行 `npm run verify:deployment` 补做同一门禁。输出仅包含固定接口标签、状态、错误枚举、登录入口可用布尔值及公开版本号，不输出配置节点、URL、响应正文、请求头或凭据。

同名重建 Worker 后，旧 GitHub Builds 连接及历史属于原 Worker 身份，需重新连接当前身份并核验实际部署；源码修改本身不代表控制台连接已经恢复。

控制台保留现有 `ADMIN_EMAIL`、`ADMIN_PASSWORD`、`SESSION_SECRET`、`PROXY_SUBSCRIPTION_URL` 配置。账号库为 `GITHUB_DATA_REPOSITORY=BrclioData/BrclioUserData`，程序资料库为 `GITHUB_PROGRAM_DATA_REPOSITORY=BrclioData/BrclioData`；两者独立配置，全局配置缺失时不能回退账号库。GitHub 凭据改为 `GITHUB_APP_ID`、`GITHUB_APP_INSTALLATION_ID` 和 Secret `GITHUB_APP_PRIVATE_KEY`，不再读取个人 `GITHUB_TOKEN`。`keep_vars = true` 保留控制台值；源码、公开 JSON 和日志不得包含秘密值。初次切换前先完成停写、迁移核验和 App 配置，不能提前让线上指向空库。

## 账号与会员管理

打开 [管理后台的账号与会员页](https://tools.brclio.com/admin?module=accounts)，选择「使用 Google 管理账号与会员」。管理员邮箱由 `cloudflare/wrangler.toml` 的 `ACCOUNT_ADMIN_EMAIL` 指定。此入口使用已有的 Google Web 客户端和回调地址，使用独立的登录请求与签名 Cookie。服务端要求 Google 验证邮箱归属并匹配指定邮箱。登录只授予账号与会员管理权限，不创建普通账号，不读取反馈或代理配置。

原有的后台密码登录继续管理反馈和更新配置。只有 `ADMIN_EMAIL` 与 `ACCOUNT_ADMIN_EMAIL` 一致时，后台密码登录才同时具有账号管理权限。普通 Brclio 网页会话和客户端令牌均不能调用管理接口。修改 `ACCOUNT_ADMIN_EMAIL` 后，原 Google 管理员会话在下次请求时失效。

- 按账号名、邮箱或用户 ID 搜索，点「管理」查看详细信息、会员有效期和最近操作。登录会话数包含有效网页会话和客户端令牌，不代表设备实时在线。
- 已验证的管理员账号登录客户端或官网后自动享有永久会员。服务端核对 `ACCOUNT_ADMIN_EMAIL`、已验证的主邮箱与邮箱索引对应的用户 ID。管理员本人的会员状态只可查看。更换管理员邮箱后，原账号不再自动享有永久会员，独立授予的权益仍保留。
- 在普通账号的「管理」窗口选择「设置永久会员」或「取消永久会员」，填写原因并确认。永久资格不授予管理权限。永久期间原有定期会员照常计时，已支付的订单和邀请奖励照常入账。取消永久后保留尚未到期的权益，若没有剩余时间则恢复普通账号。
- 「退出所有设备」撤销登录会话和已批准的设备授权，清除待绑定请求。「停用账号」还会阻止后续登录。恢复账号后用户需要重新登录。管理员不能停用自己或通过此处退出自己的所有设备。
- 「开通会员」从当前时间起算，「续期会员」从有效期末起算，每次可增加 1 至 3650 天。也可以按浏览器本地时区指定未来到期时间，或立即取消现有会员。手动调整不扣款、不退款，保留原订单和收据。停用账号不会暂停计时。服务端立即更新，使用本地会员缓存的客户端在下次成功同步后显示变更。
- 操作需填写 1 至 120 字的原因。状态变更与操作记录一次提交，最近 50 条记录保存在对应账号的 `apps/brclio-admin/data.json`。此路径只供服务端使用。遇到版本冲突时，请核对最新状态后再操作。

手动授予的永久资格保存在上述管理记录的 `permanent` 字段中，与付费和赠送时长分开。管理员列表的 `membership.expiresAt` 保留定期权益的实际到期时间。客户端会员与福利接口在永久状态下返回 `permanent: true`，并仅为兼容旧版的有效期校验返回 `9999-12-31T09:59:59.999Z`。这个日期不会写入订单、计时区间或奖励记录。新版显示「永久会员」，隐藏续费和试领入口，保留订单查询和邀请。离线状态可继续使用本地有效凭证，取消永久后需要成功同步才会更新。

后台复用官网的页面框架、账号中心样式和客户端的 `web/design-tokens.css`。在项目根目录运行 `npm run test:cloudflare` 和 `node scripts/verify-admin-accounts-ui.mjs`，可用隔离数据验证权限、模拟 Google 回调、账号变更、会员有效期和桌面及手机布局。

回滚时需保留服务端对 `credentials.disabled` 的检查。早期版本无法识别停用标记，直接恢复早期版本会允许被停用的账号重新登录。账号与会员管理使用单独的会话签名，旧版控制台无法将其识别为完整的后台会话。

## 用户账号配置

在同一 Worker 配置以下变量，禁止把实际凭据写入源码、公开仓库、发布说明或安装包：

| 变量 | 用途与配置 |
| --- | --- |
| `SMTP_EMAIL` | 发件 Gmail 邮箱；验证码发件人和 SMTP 登录账号使用同一地址。 |
| `SMTP_APP_PASSWORD` | 该 Gmail 账号的应用专用密码，建议使用 Worker Secret；发送前自动去掉排版空格。 |
| `GOOGLE_CLIENT_ID` | Google Auth Platform 创建的 Web application OAuth 客户端 ID。 |
| `GOOGLE_CLIENT_SECRET` | 上述 OAuth 客户端的密钥，建议使用 Worker Secret。 |
| `GITHUB_OAUTH_CLIENT_ID` | 登录用 OAuth App 的 Client ID。 |
| `GITHUB_OAUTH_CLIENT_SECRET` | 同一 OAuth App 的 Client secret，存入 Worker Secret。 |
| `SESSION_SECRET` | 复用已有至少 32 字符的随机会话密钥；用户会话与管理员会话使用不同的签名命名空间。 |
| `GITHUB_DATA_REPOSITORY` | `BrclioData/BrclioUserData`；服务会检查仓库为 private。 |
| `GITHUB_PROGRAM_DATA_REPOSITORY` | `BrclioData/BrclioData`；全局配置 `config/update-proxy.json` 的独立来源。 |
| `GITHUB_APP_ID`、`GITHUB_APP_INSTALLATION_ID` | 安装到 BrclioData 组织的 GitHub App ID 与安装 ID；按所有者选择 All repositories，Contents 读写、Metadata 只读。每次请求仍仅换取目标单仓库的短期令牌。 |
| `GITHUB_APP_PRIVATE_KEY` | GitHub App 下载的 PEM 私钥，配置为 Worker Secret。服务签发 RS256 JWT 换取单仓库短期安装令牌，提前续期；不使用个人 Token，也不把 App 凭据交给各程序。 |

Google OAuth 的 Authorized JavaScript origins 使用 `https://tools.brclio.com`，Authorized redirect URIs 使用 `https://tools.brclio.com/api/account/google/callback`。无需为 Electron 或 Android 再创建内嵌 WebView OAuth 客户端。两者在系统浏览器打开服务端设备登录链接，网页完成 Google 登录后由用户确认授权，原生端凭一次性随机验证证明换取自身会话；请求五分钟过期，界面可取消。Google 客户端密钥只用于服务端交换授权码；ID token 通过 Google 公钥、签发者、受众、有效期、nonce 与已验证邮箱校验。

发信使用 Worker 原生 TLS Socket 连接 `smtp.gmail.com:465`，以 Gmail 应用专用密码认证。注册邮件验证码为 6 位数字，10 分钟有效、60 秒重发间隔，错误验证最多 5 次，并有每 IP 及全局发送限流。邮箱已注册时返回 `409 EMAIL_EXISTS`，提示直接登录并到账号设置完善资料。SMTP 最终接受邮件与用户邮箱实际收件是不同证据，发布验收需分别记录。

用户目录在首次写入账号记录时创建，无需额外存储服务：

```text
users/
  _index.json
  <用户ID>/
    profile.json      # 账号名、邮箱、登录提供方和创建时间
    credentials.json  # 明文密码、验证用密码哈希、Google / GitHub 身份关联、会话摘要和登录限流记录
    data.json         # 旧账号已有时保留；新路径缺失才只读回退
    apps/
      brclio/data.json  # 复制格式偏好、revision、更新时间
      miniapp/data.json # 小程序数据、revision、更新时间
```

JSON 档案和偏好可在私库中直接阅读。按产品所有者明确要求，应用账号密码以 `passwordPlaintext` 明文保存，注册、成功密码登录和设置密码均同步写入；验证仍使用 PBKDF2-SHA256、100000 次迭代及每用户随机盐。旧哈希无法还原明文，历史账号在下次成功密码登录或设置密码后补写；使用 Google 或 GitHub 的用户首次设置密码时才会写入明文密码。明文密码只写入私库凭据文件，不返回账号 API、日志或客户端。仓库及其 Git 历史的读权限可直接看到密码。验证码摘要绑定邮箱与服务端密钥，会话索引仅保存随机标识摘要。账号索引与个人文件在同一次 Git 提交写入，使用非强制 ref 更新防并发覆盖，冲突时重新读取后重试。

首次 Google 登录时，Brclio 接受 Gmail（`@gmail.com`）或带有已签名 `hd` 声明的 Google Workspace 已验证邮箱，可以新建账号或关联同邮箱的已验证 Brclio 账号。使用第三方邮箱的新用户先用邮件验证码注册，已有账号则用原方式登录。用户随后可以在「账号设置」显式关联自己控制的 Google 账号。再次登录时按已绑定的 Google `sub` 识别用户，保留原账号资料。[Google 邮箱验证说明](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)

GitHub 首次登录按已验证的主邮箱关联同邮箱且已验证的 Brclio 账号，或创建新账号。服务端同时保存 GitHub 的数字用户 ID，再次登录时按该 ID 返回原 Brclio 账号，保留已有资料和邮箱。该 Brclio 账号已关联另一个 GitHub ID 时，本次关联会失败。账号设置允许修改昵称与唯一账号名。已有密码时须提供当前密码，Google 或 GitHub 用户首次设密码可使用当前已登录会话。改密时可选择保留所有设备的登录，或退出所有设备（包括当前设备）。两种选择都会取消本账号已批准、尚未兑换的客户端登录请求。未传选择的旧客户端沿用仅保留当前会话的行为。

在新版「账号设置」中，用户可以给当前账号设置密码、关联 Google 或关联 GitHub。显式关联允许第三方使用不同邮箱。服务端校验当前会话、第三方身份归属和邮箱冲突，将登录方式加入当前账号。原生客户端打开系统浏览器授权后，会显示第三方账号邮箱和当前 Brclio 邮箱，由用户回到发起绑定的客户端确认。

网页登录使用七天 HttpOnly、Secure、SameSite=Lax Cookie，写操作要求同源和 CSRF。新版桌面和 Android 客户端携带 `X-Brclio-Persistent-Session: 1` 请求长期登录，服务端签发可撤销、无固定到期时间的 Bearer。其余原生客户端沿用三十天会话。原生登录令牌仅保存在应用私有本机配置。原生账号桥仅允许固定 `https://tools.brclio.com/api/account/*` 操作，附加 `X-Brclio-Client: native` 且不发送 Origin。渲染层不能选择远程来源或读取 Bearer。原生客户端的 Google 和 GitHub 登录均交给系统浏览器。账号服务不经过内置更新代理，也不向备用 workers.dev 域名增加账号入口。

可跨设备手动同步的字段仅有 `pathMode`、`quoteMode`、`separator`、`trailingSlash` 和 `joinWith`。文件内容、实际路径、`basePath`、快捷键和开机启动设置不上传。复制路径与本机偏好功能无需登录。

### GitHub 登录应用

在 GitHub 的 **Settings → Developer settings → OAuth Apps → New OAuth App** 注册用户登录应用。表单中的名称和描述会出现在用户授权页。[GitHub 创建 OAuth App 说明](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

| GitHub 表单项 | 建议填写 |
| --- | --- |
| Application name | `Brclio` |
| Homepage URL | `https://tools.brclio.com` |
| Application description | `使用 GitHub 账号登录 Brclio。`（可选） |
| Authorization callback URL | `https://tools.brclio.com/api/account/github/callback` |
| Enable Device Flow | 保持关闭。客户端在系统浏览器中走网页授权流程。 |
| Expire user access tokens（若显示） | 保持默认。Brclio 在当前回调中读取身份后即丢弃 GitHub 令牌。 |

点击 **Register application**。将详情页的 **Client ID** 填入生产 Worker 的 `GITHUB_OAUTH_CLIENT_ID`。点击 **Generate a new client secret**，将生成值直接保存到生产 Worker 的 Secret `GITHUB_OAUTH_CLIENT_SECRET`。已有的 `GITHUB_APP_*` 配置继续供服务端访问资料库。

账号页从 `GET /api/account/session` 读取 `githubEnabled`，两项 OAuth 配置齐全时显示 GitHub 按钮。完整验收需在账号页完成一次真实授权，并在客户端验证浏览器确认后能回到应用。Brclio 只申请 `user:email`，以 PKCE S256 交换授权码，通过 GitHub API 读取用户 ID 和已验证的主邮箱。GitHub 授权取消后会返回 Brclio 账号页，可重新选择登录方式。[GitHub 网页授权流程](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)

## 接口

- `GET /` 提供工具手册。`GET /downloads` 提供 macOS 和 Windows 客户端下载。`GET /api/releases/latest` 返回官方稳定版本摘要。
- 版本摘要在服务端复用现有程序资料库范围的 GitHub App 短期令牌读取固定公开 latest 接口，避免共享出口的匿名限额；不使用个人 Token、不回退账号库、不转发重定向。60 秒缓存和入口限流保持，App 安装额度仍由安装共享。
- `GET /api/health`：非敏感服务状态。
- `GET /api/client/update-proxy`：每次操作都刷新私库配置与订阅，返回版本为 1 的固定节点配置，最多 16 条、32 KiB、`Cache-Control: no-store`，每 IP 每分钟 30 次。
- `GET /api/update?url=...`：仅保留官方 latest 元数据兼容；安装包和校验清单请求在读取代理配置前返回 410 升级提示，不传输文件。
- `POST /api/admin/login`、`POST /api/admin/logout`：同源管理员会话。
- `GET /api/admin/google/start` 发起账号管理员验证，复用 `/api/account/google/callback`，通过独立的签名状态与用户登录区分。
- `GET /api/admin/accounts?page=1&q=...` 返回匹配账号，每页最多 10 条。响应只含管理所需字段，不返回密码、会话令牌或第三方身份标识。
- `PUT /api/admin/accounts/<userId>` 要求同源、管理员 Cookie、CSRF 请求头、`revision`、`reason` 及 `action`。支持 `disable`、`enable`、`signOut`、`extend`（附 `days`）、`setExpiry`（附 UTC 格式的 `expiresAt`）和 `revoke`。数据迁移只读期间可查询，写入返回 503。
- `GET /api/admin/overview`：实际模块与配置状态，不包含订阅链接，也不声称代理健康。
- `GET /api/admin/config`、`PUT /api/admin/config`：管理员维护订阅，签名 Cookie、Origin、CSRF 和 GitHub 文件 SHA 防并发覆盖。
- `GET /account`：与客户端共用的用户注册、登录及偏好界面。
- `GET /api/account/session`：当前用户、CSRF 及 `googleEnabled`、`githubEnabled`、`emailEnabled` 配置状态。
- `POST /api/account/code`、`POST /api/account/register`、`POST /api/account/login`：发送注册验证码、注册并登录、账号或邮箱加密码登录。
- `PUT /api/account/profile`：更新昵称和账号名；新版客户端使用 `POST /api/account/password/devices` 首次设置或修改密码并选择如何处理登录设备。旧客户端继续使用 `POST /api/account/password`。
- `GET /api/account/google/start`、`GET /api/account/google/callback`：系统浏览器 Google 授权入口与回调。首次匿名登录需要额外邮箱证明时，回到 `/account?error=google_email_proof`，设备登录保留 `device` 参数。
- `GET /api/account/github/start`、`GET /api/account/github/callback` 提供 GitHub 授权入口与回调。
- `POST /api/account/device/start`、`GET /api/account/device/poll`、`POST /api/account/device/approve`：客户端一次性请求、带验证证明的轮询及已登录网页明确授权。开始请求携带 `challenge` 和可选的 `provider`（`google` 或 `github`），省略时沿用 Google。
- 网页在当前账号设置中访问 `GET /api/account/{google|github}/start?link=1&expectedUserId=<id>` 发起绑定，授权回调校验发起时的网页会话。
- 原生绑定以当前 Bearer 请求 `POST /api/account/device/link/start`，提交 `{challenge,provider,expectedUserId}`，在系统浏览器授权后，用原会话和 verifier 轮询 `GET /api/account/device/poll`。用户核对返回的邮箱并确认后，客户端调用 `POST /api/account/device/link`，提交 `{id,verifier}` 完成绑定。请求五分钟有效。
- `POST /api/account/logout`：撤销当前会话，网页同时清除 Cookie。
- `GET /api/account/data`、`PUT /api/account/data`：读取或更新当前用户的可跨设备复制偏好。
- `GET /api/account/apps/miniapp/data`、`PUT /api/account/apps/miniapp/data`：读取或同步小程序独立业务数据，PUT 必须携带读取到的 `revision`；过期返回 `409 REVISION_CONFLICT` 并保留原云端数据。

跨程序接入规范、GitHub App 配置和可复制 Skill 见 [共享用户数据说明](shared-user-data/README.md)。新 Brclio 客户端也发送 `revision`；兼容已安装客户端的无 revision 请求仍按字段合并，同字段的最后一次成功写入可能覆盖先前值。服务保留未知字段和其他应用目录，JSON 损坏或不支持版本时停止相关写入。`DATA_MIGRATION_READ_ONLY=true` 冻结账号写请求、Google 与 GitHub 回调、设备授权领取和管理员配置写入，供迁移窗口使用；切换后要明确恢复新库写入，不能保留双库写入方。

订阅初始值来自环境，后台保存后以程序资料库 `BrclioData/BrclioData` 的 `config/update-proxy.json` 为准；该配置不属于个人账号。昵称、个人偏好和每位用户的小程序数据始终属于 `BrclioUserData`。客户端每次检查/下载各取一次最新配置，无需重新打包客户端即可维护订阅。节点的 UUID、连接地址等是客户端使用代理所必需，能从客户端/接口提取；订阅原链接、管理密码、GitHub App 凭据与会话密钥不下发。

## 验证

```sh
npm --prefix cloudflare ci
npm --prefix cloudflare test
npm --prefix cloudflare run check
npm --prefix cloudflare run bundle:browser
```

真实下载 gate 需要根目录的生产依赖：

```sh
npm ci --omit=dev
npm --prefix cloudflare run smoke -- https://tools.brclio.com
npm --prefix cloudflare run smoke -- https://tools.brclio.com --large
```

脚本分别在检查与下载操作前刷新配置、探测全部节点选最快，复用桌面本地 CONNECT/WSS 桥，再以 Node 原生 TLS 从 GitHub 读取元数据、清单和完整安装包，验证大小及双重 SHA-256。不会保存、执行安装包，也不会让文件经过 Worker。正式发布 gate 同时验证小包与大于 100 MiB 的包；三个桌面平台构建另跑真实 Electron 双 TLS/WSS 连续流夹具。

后端部署、原生代理实际下载、签名构建、公开发布与已安装客户端覆盖/自动打开分别验收。详细契约和安全边界见 [服务端说明](../cloudflare/README.md) 与 [更新代理说明](update-proxy.md)。

账号验收另外覆盖邮箱实际收件与验证码过期、账号和邮箱两种密码登录、错误密码限流、Google 和 GitHub 网页回调与客户端确认、退出后会话撤销、私库用户独立目录、跨用户数据隔离、偏好手动同步，以及离线/未登录时原有路径工具可用。只记录实际验证的阶段；线上邮件收件和两种第三方账号的真实授权分别验收。

## 软件反馈与诊断

桌面端在本机按日保存固定事件和诊断字段。用户在「通用设置 → 查看日志与反馈」中预览、复制，也可登录并在提交时选择附加日志。服务器根据当前账号确定提交人，对时间、内容大小和日志字段再次校验。

反馈服务通过已有 GitHub App 换取仅限私库 `BrclioData/BrclioLogData` 的短期令牌，需要该库的 Contents 读写权限及已初始化的默认分支。首次提交在同一个 Git 提交中建立分片索引、报告、逐日附件和处理记录。账号资料与全局程序配置继续使用各自的数据仓库。

管理员从 `/admin` 中的「软件问题反馈」处理工单。问题链接要求管理员登录；复制给 AI 的文本包含脱敏报告、近期错误与日志节选。项目 Skill `$brclio-feedback-repair <反馈编号>` 可通过已有私库读取权限取得完整日志。上传窗口为提交前最近七天，已随工单归档的附件随工单保存。

## 功能建议广场

桌面客户端通过 `/api/account/suggestions` 访问广场。建议、评分和评论使用已有反馈专库 `BrclioData/BrclioLogData` 中的独立目录 `suggestions/v1/`。所有已登录账号可阅读建议和评论，作者显示账号昵称或账号名。私密反馈和日志仍由管理员通过反馈后台查看。

发布时可以选用常用类别或输入最长 40 字的自定义类别，留空时显示「功能建议」。列表和详情使用 `completed` 表示完成状态，新建议和没有该字段的旧建议均默认为未完成。

管理员在客户端打开建议详情即可切换完成状态。`GET /api/account/session` 仅向已验证的管理员返回 `canManageSuggestions: true`。客户端通过 `PUT /api/account/suggestions/:topicId/completion` 提交当前账号的 `expectedUserId` 和布尔值 `completed`。服务端每次核对登录账号、已验证的管理员邮箱和邮箱索引。重复提交相同状态不会重复写入，永久会员资格本身不授予管理权限。

在建议详情的「更多」菜单点击「复制 JSON」，即可把整条建议交给 AI。客户端会重新读取建议原文、作者、发布时间、平均分、评分人数和当前账号的评分，并自动获取全部评论页。每条留言保留原文、作者、时间和直接回复的对象，跨页也能还原讨论。所有分页读取成功后才写入剪贴板。

写操作使用现有账号会话。每个账号对每条建议只保留一份有效评分。发布建议和评论时，客户端生成请求编号，服务端据此识别重复提交。上线时先部署包含广场接口的 Worker，再发布带有广场入口的桌面客户端。

向 `/:topicId/comments` 提交评论时，可用 `replyToId` 指向该建议下已有的评论。其他人在帖下评论或回复时，建议作者都会收到提醒。定向回复也提醒被回复评论的作者，两者为同一账号时只发一条。评论者本人免收自己的提醒。评论、计数和收件箱记录随同一个 Git 提交写入。

带铃铛的客户端使用以下策略。表中统计通知额外产生的 Worker 入站请求。

| 操作 | 读取策略 | 入站请求 |
| --- | --- | --- |
| 启动或登录 | 在已有会话请求中附带 `include=suggestionUnreadCount`，使用已验证账号的未读数更新角标 | 0 |
| 其他浏览器标签切换账号 | 收起旧账号的收件箱、清空缓存，并重新校验当前会话 | 可触发 1 次账号请求 |
| 窗口空闲、从后台切回 | 通知模块不设轮询。若其他功能本来就要校验账号，同一账号至多每 30 分钟附带一次未读数 | 0 |
| 打开铃铛 | 首次打开或首页缓存失效时取一页，60 秒内重开可以复用同一账号的内存缓存 | 缓存命中 0，否则 1 |
| 手动刷新或加载更早消息 | 直接读取所选页及最新未读数 | 每次 1 |
| 标记单条或全部已读 | 一次提交对应消息编号或已加载的最大编号 | 每次 1 |

认证通过后，Worker 向 GitHub 读取个人收件箱。匿名会话跳过这项读取。认证成功后，摘要最多额外等 2.5 秒，超时或收件箱暂不可用时仍会正常返回账号会话。`GET /api/account/suggestions/notifications` 返回的每条通知都带有建议编号、评论编号和所在分页，支持直接打开对应评论。`PUT /api/account/suggestions/notifications/read` 接受单条消息的 `id`，或用 `throughId` 标记截至该次已加载编号的消息，保留后来收到的未读提醒。
