# Finder 复制路径与启动终端扩展

安装 Brclio 方寸并启用现有 Finder 扩展 `BrclioFinderSync.appex` 后，可在 Finder 中使用两项右键操作。

- “复制路径 · Brclio 方寸”按桌面客户端已有的格式设置将选中项目的路径写入剪贴板，支持多选。
- “启动终端 · Brclio 方寸”在选中的文件夹或所选文件的父目录中启动本地终端。右键点击文件夹或桌面的空白处时，使用 Finder 提供的当前位置，即使仍有其他项目被选中。多选时只使用 Finder 返回的第一项。此操作不写入剪贴板。

扩展还提供 Finder 顶部工具栏的复制图标。点击图标后选择“复制路径 · Brclio 方寸”：有选中项目时复制选中路径；没有选中项目时，若 Finder 提供当前文件夹位置，则复制该文件夹路径。Finder 未提供有效位置时显示不可点击的“请先选择文件或文件夹”。首次启用后若工具栏未显示图标，可在 Finder 的“显示 → 自定义工具栏”中添加“复制路径 · Brclio 方寸”（旧系统可能称“自定工具栏”）。工具栏按钮由 Finder 打开菜单，仍需选择菜单项。右键菜单相对系统菜单项的位置由 Finder 决定，公开接口不提供插到“显示检查器”上下的设置。

```sh
node scripts/build-mac-finder-extension.mjs --arch arm64 --version 0.1.1
node scripts/build-mac-finder-extension.mjs --arch x64 --version 0.1.1 --output /path/Brclio.app/Contents/PlugIns/BrclioFinderSync.appex
node native/macos/test.mjs
```

需要 macOS 和 Xcode 命令行工具。默认输出 `native/macos/build/<arch>/BrclioFinderSync.appex`。构建脚本编译、使用独立沙盒权限 ad-hoc 签名，再验证签名、权限及架构；构建不会注册或启用扩展。Bundle ID 为 `com.brclio.toolbox.finder-sync`，主类为 `BrclioFinderSync.FinderSync`。

扩展将 `/` 登记为 Finder UI 覆盖范围，请求包含主目录、系统文件夹及外置卷。它不遍历磁盘、不读取文件内容，也不处理徽章或目录观察回调。它仅申请 App Sandbox 和用户所选文件只读权限，不申请 App Groups、Apple Events 或网络权限。

Finder Sync 不能保证所有 Finder 视图都显示菜单：[Apple DTS 说明](https://developer.apple.com/forums/thread/766680)部分特殊 Applications 视图会绕过扩展，多个扩展对同一文件夹的覆盖也可能冲突。应分别验证 Desktop、普通实体文件夹、外置卷和当前系统版本，不把根目录登记视为全盘可用的证明。

沙盒扩展的 `NSWorkspace.OpenConfiguration.arguments` 会被系统忽略，因此这里采用定向到容器的 `NSWorkspace.open(_:withApplicationAt:configuration:)` URL 事件，允许复用另一个磁盘位置上、已运行且能处理该 URL 的 Brclio 副本，避免单实例锁丢失事件。复制使用 `brclio://copy-path?payload=<base64url(JSON paths)>`，最多 1000 项。启动终端使用 `brclio://open-terminal?payload=<base64url(JSON paths)>`，数组中仅含一项原始路径，由主应用判断文件类型并确定工作目录。两者的 JSON 均不得超过 128 KiB，仅接受绝对路径，拒绝 C0/C1 控制字符，保留 emoji 的零宽连接符。路径传递不通过 shell，不依赖默认 URL handler。

编译和 ad-hoc 签名完整性并不代表已获 Developer ID、公证或 Gatekeeper 信任。用户必须在 macOS 系统设置中允许 Finder 扩展。安装完整 Brclio.app 后，应分别验证扩展加载、菜单显示、复制结果及终端初始目录。

Apple 参考：[Finder Sync 扩展](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/Finder.html)、[沙盒调用者的 arguments 限制](https://developer.apple.com/documentation/appkit/nsworkspace/openconfiguration/arguments)。

Finder 的远程菜单不保留任意 `representedObject`。菜单用 `tag` 关联扩展内的选区快照（最多 32 份），点击后消费快照；不能在点击时重新读取可能已经变化的选区。
