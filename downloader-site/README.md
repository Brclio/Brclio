# Brclio 下载器旧链接

旧网页 `https://tools.brclio.com/downloader/` 和 `/downloader/index.html` 通过 HTTP 308 永久跳转至 [Brclio 首页](https://tools.brclio.com/)。重定向目的地固定，带查询参数的旧书签也会回到首页。

已有文件直链继续由独立 Worker `brclio-downloader-site` 处理。

- `/downloader/lite/{platform}` 从 GitHub 的 `lite-stable/latest.json` 读取版本、大小和 SHA-256。Worker 完整校验文件后返回，并按摘要缓存已校验的内容。
- `/downloader/full/{platform}` 从 `downloader-stable/latest.json` 获取版本，重定向至官方 GitHub 安装包。

平台标识为 `mac-arm64`、`mac-x64` 和 `windows-x64`。发布索引缓存 60 秒，便捷版单文件上限为 16 MiB。部署账号和原有 `tools.brclio.com/downloader/*` 路由见 [wrangler.toml](wrangler.toml)。

## 验证与部署

在仓库根目录执行以下命令。

```sh
node --test downloader-site/worker.test.mjs
npm ci --prefix cloudflare
(cd downloader-site && ../cloudflare/node_modules/.bin/wrangler deploy --dry-run)
(cd downloader-site && ../cloudflare/node_modules/.bin/wrangler deploy)
```

发布后执行 `node downloader-site/verify.mjs`，检查旧页面的重定向、三个便捷版安装包的大小与 SHA-256、三个完整版文件链接，以及主站首页与客户端服务。
