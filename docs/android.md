# Android 客户端

Android 客户端使用 Kotlin Activity 和离线 WebView，共用 `web/` 中的 Brclio 方寸界面。包名为 `com.brclio.toolbox`，调试包为 `com.brclio.toolbox.debug`，本版为 [v0.2.39](https://github.com/Brclio/Brclio/releases/tag/v0.2.39)（versionCode 33），最低 Android 8.0（API 26）。

v0.2.20 恢复签名 APK 发布，并与 v0.2.8 的官方安装包比对签名证书。安装包与 SHA-256 清单见[正式发布页](https://github.com/Brclio/Brclio/releases/latest)。

## 使用方式

1. 打开 Brclio 方寸，选择文件或文件夹。文件选择支持多选，文件夹选择由系统 Storage Access Framework 提供。
2. 在应用内设置绝对/相对路径、相对路径基准目录、引号、分隔符、文件夹末尾斜杠和多项连接方式。
3. 点击复制，或长按应用内的路径预览进行复制。
4. 在支持文件分享的文件管理器中，选择文件后使用“分享 → Brclio 方寸”。客户端接收 `ACTION_SEND`、`ACTION_SEND_MULTIPLE` 和 `ACTION_VIEW`。

Android 没有跨所有文件管理器的统一右键扩展接口，因此本版提供系统选择器、分享入口和应用内长按复制。它不会显示已经安装了系统右键扩展。Android 也不提供本应用中的“开机启动”选项。

当前源码新增「小红书工具」：本地解析单篇分享链接，保存/复制/分享原图，保存视频与原视频、实况素材和文案 ZIP；可在设备 WebView 支持编码时制作本地实况，并通过系统文件选择器导出。主页批量下载在桌面客户端使用；Android 保留在线 Python 备用解析。详情见[小红书客户端说明](xhs-client.md)。现有 Brclio 账号、路径偏好和更新流程沿用原实现。

## 儿歌后台播放

在「育儿 → 儿歌」播放一首歌后，可以回到手机桌面或锁屏继续听。通过通知栏、锁屏或耳机按键控制播放，点媒体通知可回到当前歌曲。切到 Brclio 方寸的其他工具时，迷你播放器提供暂停、切歌和停止。连续播放会沿用当前筛选的曲目顺序。

打开播放器里的「桌面歌词」，首次使用时在 Android 系统设置中允许 Brclio 方寸显示在其他应用上层。歌词会跟随播放进度和所选语言。可以拖动歌词到合适位置，点关闭按钮收起后音乐继续播放。

Android 通过 Media3 前台媒体服务播放曲库音频，并使用同一组随包歌词更新系统媒体信息和悬浮窗。[Android 后台媒体播放](https://developer.android.com/media/media3/session/background-playback)

## 路径与系统限制

- `com.android.externalstorage.documents` 的 `primary:` 文档标识可对应主共享存储的路径，例如 `/storage/emulated/0/Documents/计划.pdf`。客户端仅对这个已知映射返回绝对路径，拒绝 `..`、前导斜杠、空字符等异常标识。
- 云盘、下载 Provider、第三方文件管理器和未知外置存储卷可能只提供 `content://...`。客户端保留并标记原始 URI，不拼接一个貌似有效的文件路径。
- URI 不是本机文件系统路径，不能使用文件系统的相对路径或分隔符转换。共享界面应明确显示 URI 类型。复制 URI 不会将该文件的访问权限授予接收文本的其他应用。
- 已知的绝对路径是位置文本；Android 的沙盒限制仍然决定其他应用是否能访问该位置。
- Android 11 及以上对某些文件夹的选择施加限制，包括存储根目录、下载目录根目录和 `Android/data`、`Android/obb`。这些限制由系统选择器执行。
- 路径功能不读取文件内容，不请求所有文件访问或旧版广泛存储权限。路径选择所获 URI 仅用于获取名称和位置。小红书工具使用网络权限读取公开笔记与官方媒体，使用系统选择器读入实况素材、保存用户选择的下载文件；它与账号服务、原生在线更新分开处理。安装更新需用户授予 Brclio 方寸安装应用的权限。

## 在线更新

v0.2.27 支持在设置或关于窗口手动检查。v0.2.36 还会在启动时查询一次，发现适用的新版本时弹窗，每个版本只提醒一次。客户端从 `Brclio/Brclio` 的 GitHub Releases 读取稳定的 `vX.Y.Z` 版本。Android 附件名必须为 `Brclio-X.Y.Z-android.apk`，并在 `SHA256SUMS.txt` 中具有唯一校验记录。

下载在原生后台线程执行，展示累计字节数和百分比；不限制下载总时长，保留单次连接 15 秒、读取空闲 30 秒超时，最多跟随 6 次 HTTPS 重定向。首次失败后最多自动重试 10 次，共最多 11 次尝试；网络中断保留同一安装包的已下载部分，自动重试、手动继续和重启后都可续传。仅接受 GitHub 官方下载域名。完成后核对整个文件的大小与 SHA-256，再验证包名、版本号、版本代码和当前应用签名；安全、完整性和本地文件错误直接停止并清理不可信片段。

在设置中检查新版本后，点击“下载并安装更新”。校验通过的 APK 存在应用私有缓存 `updates/` 中，随后使用受限 `FileProvider` URI 交给系统安装程序。首次安装需进入系统设置允许 Brclio 方寸安装应用，再返回点击“安装更新”。覆盖安装仍需用户在系统界面中确认，客户端不执行静默安装。

Brclio 方寸在打开安装程序前，将本次用户发起安装的目标 `versionCode` 和时间保存到私有偏好。覆盖完成后，不对外导出的 `UpdateRelaunchReceiver` 接收仅系统可发送的 `ACTION_MY_PACKAGE_REPLACED` 广播：先清除一次性标记，再检查已安装版本代码与目标一致，且请求在 30 分钟内，才尝试打开 Brclio 方寸。缺失、过期、版本不符或无法清除的标记不会触发启动。取消安装或关闭授权页、原更新 Activity 返回前台时，会清除标记；打开系统窗口失败时同样清除，避免后续无关安装意外拉起客户端。

授权页或安装器打开期间，原生更新操作会暂时锁定，拒绝再次检查、下载或安装，防止重复打开窗口或覆盖安装器正在读取的 APK。原更新 Activity 返回前台后会解锁，并通过 `brclio:update` 重新发送已下载状态，让界面退出安装中的等待状态、恢复安装按钮。在应用进程仍然存在时，取消后可再次安装已校验的下载包。应用进程重启后，再次下载同一安装包会恢复匹配的续传缓存；已完成的文件仍需通过完整校验后才能安装。

安装后自动打开受 Android 的后台 Activity 启动限制约束。Android 15（API 35）模拟器实测：系统已成功覆盖安装，Receiver 也收到广播并消费标记，但 `ActivityTaskManager` 以 `BAL_BLOCK` 拦截自动进入前台。此时请点击系统安装成功页中的“打开”（英文系统为“Open”）；该入口已实际验证，可进入 `0.1.3`（`versionCode 4`），关于窗口版本正确，重启后设置仍保留。不能将启动请求已提交或安装界面已打开视为更新成功，需确认新版客户端实际打开。本地签名包验收不代表所有 Android 版本、厂商设备均能自动返回。[Android 官方后台启动限制](https://developer.android.com/guide/components/activities/secure-bal)、[MY_PACKAGE_REPLACED 广播](https://developer.android.com/reference/android/content/Intent#ACTION_MY_PACKAGE_REPLACED)。

调试包和正式包使用不同包名及签名，因此不能互相作为原位更新安装。

## 构建

需要完整 JDK 17、Android SDK 35 和 Build Tools 35.0.0。构建版本固定为 AGP 8.9.2、Gradle 8.11.1、Kotlin 2.2.21、AndroidX WebKit 1.12.1。

设置 `JAVA_HOME` 和 `ANDROID_HOME` 后执行：

```sh
cd android
./gradlew --no-daemon :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

Gradle 的 `syncWebAssets` 会自动将项目的 `web/` 和 `core/` 拷贝进 APK，并将 `core/path-engine.cjs` 生成到 `assets/web/path-engine.js`，不需要先运行 npm。生成的 assets 不纳入版本控制。

调试 APK：`android/app/build/outputs/apk/debug/app-debug.apk`。调试版本启用 WebView 调试功能，正式版本关闭。

正式 APK 必须显式配置以下环境变量；缺少任意一项会停止正式打包：

```text
ANDROID_SIGNING_STORE_FILE
ANDROID_SIGNING_STORE_PASSWORD
ANDROID_SIGNING_KEY_ALIAS
ANDROID_SIGNING_KEY_PASSWORD
```

密钥库路径相对于 `android/`，也可以使用绝对路径。不要将密钥库或密码纳入版本控制。配置后运行 `./gradlew :app:assembleRelease`。

Gradle Wrapper JAR 的 SHA-256 固定为 `2db75c40782f5e8ba1fc278a5574bab070adccb2d21ca5a6e5ed840888448046`；Gradle 分发包的 SHA-256 由 `gradle-wrapper.properties` 校验。

## 原生桥接协议

共享界面调用：

```js
AndroidBridge.postMessage(JSON.stringify({
  id: 'request-1',
  method: 'pickPaths',
  payload: { kind: 'file' }
}));
```

原生完成后调用 `window.__brclioResolve(id, { result, error })`。`error` 成功时为 `null`，失败时为可展示的中文字符串。选取取消返回空数组。

| 方法 | payload | result |
| --- | --- | --- |
| `getPlatform` | `{}` | `{platform:'android', version, capabilities}` |
| `getSettings` | `{}` | 规范化设置对象 |
| `saveSettings` | `{settings}` | 已持久化设置对象 |
| `pickPaths` | `{kind:'file'\|'directory'\|'base'}` | `[{path, name, kind:'file'\|'directory', isUri}]` |
| `copyText` | `{text}` | `{ok:true}` |
| `getIntegrationStatus` | `{}` | `{supported:false, enabled:false, message}` |
| `setIntegration` | 任意 | 平台不支持的错误信息 |
| `checkForUpdates` | `{}` | 更新状态对象 |
| `downloadUpdate` | `{}` | 校验完成后的 `downloaded` 状态 |
| `installUpdate` | `{}` | 状态与 `requiresPermission` 或 `installerOpened` 标记 |

从文件管理器接收的路径通过 `window.dispatchEvent(new CustomEvent('brclio:paths', {detail: paths}))` 送入共享界面。文件选择通过原请求返回，不重复发送事件。

更新进度通过 `brclio:update` 自定义事件发送，`detail` 为 `{status, currentVersion, version, notes, progress, downloadedBytes, totalBytes, error, assetName}`。状态包括 `checking`、`up-to-date`、`available`、`downloading`、`downloaded`、`error`。界面桥接需为下载保留足够的异步等待时间。

设置使用应用私有 `SharedPreferences`，严格校验枚举和类型。Android 始终将 `launchAtLogin` 设为 `false`。本版一次接收最多 128 个共享/选择条目。

桥接使用 `WebViewCompat.addWebMessageListener`，仅允许 `https://appassets.androidplatform.net` 的主框架。主界面从 `/assets/web/index.html` 加载。育儿播放器按需读取曲库指定的 HTTPS 音视频，其他远程子资源和本地资源缺失时的网络回退均被阻止。远程网页链接仅可在用户点击后交给外部浏览器。需要支持 `WEB_MESSAGE_LISTENER` 的系统 WebView；过旧的版本会提示先更新 Android System WebView。

## 验证清单

本地 JUnit 用于验证主存储映射、防目录穿越、设置规范化及 JSON 往返。Gradle lint 与 APK 打包验证原生编译和资源。发布前还应在真实设备上完成：

- 系统文件/文件夹选择、取消和文件多选；中文名与空格。
- 主存储绝对路径、云盘/下载 URI 的明确标记与原样保留。
- 从文件管理器分享单文件、多文件，以及应用已打开时接收分享。
- 引号、相对基准目录、复制按钮、长按预览复制。
- 重启后设置保留、横竖屏布局、输入法和系统返回键。

官方参考：[Storage Access Framework](https://developer.android.com/training/data-storage/shared/documents-files)、[加载本地 Web 内容](https://developer.android.com/develop/ui/views/layout/webapps/load-local-content)、[WebView 原生桥接安全](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges)、[AGP 8.9 兼容性](https://developer.android.com/build/releases/agp-8-9-0-release-notes)、[Kotlin Gradle 兼容性](https://kotlinlang.org/docs/gradle-configure-project.html)。
