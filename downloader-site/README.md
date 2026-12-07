# Brclio 方寸桌面客户端下载

[官网下载页](https://tools.brclio.com/downloads) 提供三个桌面客户端安装包，分别对应 macOS Apple Silicon、macOS Intel 和 Windows x64。主站 Worker 根据 GitHub 当前正式版本显示直达 DMG 或 EXE 的链接、文件大小和 SHA-256 校验清单。每个平台还可以展开“使用下载器安装”，选择以下两个辅助渠道。

- `/downloader/lite/{platform}` 提供便捷版下载器。独立 Worker 从 `lite-stable/latest.json` 获取文件大小和 SHA-256，完整校验文件后返回。同一摘要的文件可通过边缘缓存传输。
- `/downloader/full/{platform}` 提供带独立窗口的完整版下载器。Worker 依据 `downloader-stable/latest.json` 重定向至官方 GitHub Release。

两条路径都接受 `mac-arm64`、`mac-x64` 和 `windows-x64`。下载器索引缓存 60 秒，便捷版单文件上限为 16 MiB。

## 路由与发布

主站 Worker `brclio-client-services` 提供 `/downloads` 页面，并将 `/downloader` 导向新地址。独立 Worker `brclio-downloader-site` 继续承接 `tools.brclio.com/downloader/*`。旧书签 `/downloader/` 及 `/downloader/index.html` 使用 HTTP 302 跳转至 `/downloads`，响应带有 `Cache-Control: no-store`。已缓存旧永久跳转的浏览器也可直接访问新地址。

在仓库根目录运行以下命令，验证和发布独立 Worker。

```sh
node --test downloader-site/worker.test.mjs
npm ci --prefix cloudflare
(cd downloader-site && ../cloudflare/node_modules/.bin/wrangler deploy --dry-run)
(cd downloader-site && ../cloudflare/node_modules/.bin/wrangler deploy)
```

变更下载页或首页入口时，还需按 [主站 Worker 说明](../cloudflare/README.md) 发布主站。两端发布后，在仓库根目录执行 `node downloader-site/verify.mjs`。脚本核对官网入口、旧书签、三个客户端正式安装包、三个便捷版下载器的大小和摘要，以及三个完整版下载器的重定向。
