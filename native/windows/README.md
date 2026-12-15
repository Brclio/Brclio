# Windows 11 资源管理器菜单

`BrclioExplorerCommand.dll` 实现 `IExplorerCommand` 和 `IObjectWithSite`。稀疏 MSIX 用 `windows.comServer`（STA COM surrogate）及 `windows.fileExplorerContextMenus` 为文件、文件夹和文件夹空白处注册“复制路径 · Brclio 方寸”和“启动终端 · Brclio 方寸”。两项共用现有的右键菜单开关，菜单的排列和分组由 Windows 决定。

Windows 11 22H2（build 22621）及以上还通过 [desktop10:ItemType](https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop10-itemtype) 为驱动器和桌面空白处注册“启动终端”。建议用 Windows SDK 10.0.22621 或更新版本打包。清单将 `desktop10` 标记为可忽略，最低版本保留为 22000。21H2 仍使用原有的三个 `desktop5` 注册位置。

```sh
node scripts/windows-build-shell.cjs --arch x64 --version 0.1.6 --output native/windows/build/x64
node native/windows/test.cjs
node --test native/windows/build.test.cjs
node scripts/windows-verify-package.cjs --dir release/win-unpacked --version 0.1.8 --report artifacts/windows-package.json
```

完整构建需要 Windows、Visual Studio C++ x64 工具及 Windows 10/11 SDK。`scripts/windows-after-pack.cjs` 将结果写入 `<install>/resources/windows-shell/`，供 Electron 打包钩子调用；该目录在 `app.asar` 外。Windows 版本目前仅支持 x64，构建不注册菜单、不更改系统策略、不向信任证书存储写入。

输出包含版本目录中的 `<package-version>/BrclioExplorerCommand.dll`、`AppxManifest.xml`、仅含标识清单的 `BrclioShell.msix`、公开叶证书 `BrclioShell.cer`、共享校验函数 `VerifyShellSignature.ps1`、图标，以及记录版本、架构、SHA-256、签名者信息的 `shell-build.json`。包的外部位置必须指向安装目录，清单中的可执行文件、DLL 和图标均相对该位置解析。DLL 使用独立版本目录，使新版安装不会覆盖仍被旧 COM surrogate 加载的旧版 DLL。

默认构建生成一个仅用于该次构建的 Brclio 自签代码签名叶证书，用它签署 DLL、MSIX 和证书助手。私钥仅存在于临时内存/临时 PFX，构建结束或失败后删除；安装文件中只包含公开证书。此证书不会因为“已签名”自动被 Windows 信任。运行时注册流程必须验证实际签名和随附公开证书，并按产品的启用流程处理当前用户及机器的专用证书信任；构建元数据不能代替签名验证。

`BrclioShellTrust.exe` 是同一证书签名的原生辅助程序，编译时固定本次公开叶证书的 SHA-256。首次启用时，运行时验证该程序的签名及完整文件散列后，通过 Windows UAC 提权，将该公开叶证书加入 `LocalMachine\TrustedPeople`，供 Appx 部署服务验证；不写入 Root，不修改开发者模式。`--add <公开 CER>` 新增时返回 10，已存在且未改动时返回 0；预先存在的证书不会被标记为 Brclio 所有。`--remove <公开 CER>` 只撤回本次构建的证书，`--cleanup` 处理 Brclio 标记的未使用证书；两者都会保留仍被任一用户的 Brclio 标识包使用、或使用状态无法确认的证书。HKLM 所有权标记同时核对公开证书散列和发布者。

生产证书也可通过 `BRCLIO_WINDOWS_SHELL_CERTIFICATE_FILE` 和可选的 `BRCLIO_WINDOWS_SHELL_CERTIFICATE_PASSWORD` 指定。该路径应指向构建环境中已有的 PFX，不能提交或打包私钥。`BRCLIO_WINDOWS_SHELL_PUBLISHER` 可覆盖默认 `CN=Brclio`，必须与证书 Subject 一致；`BRCLIO_WINDOWS_SHELL_TIMESTAMP_URL` 可配置 RFC 3161 时间戳服务。外部证书构建还通过 SignTool 验证证书链。

包名固定为 `Brclio.Toolbox.Shell`，应用 ID 为 `Brclio`。两个 COM 类使用同一个版本目录中的 DLL。升级时保留包名、Publisher 和以下标识，已启用的旧版复制菜单随扩展更新，未启用的菜单保持关闭。

| 命令 | Verb ID | CLSID |
| --- | --- | --- |
| 复制路径 | `BrclioCopyPath` | `{CFD1E4D4-3973-45D3-8542-45A77E6C58C9}` |
| 启动终端 | `BrclioOpenTerminal` | `{979A6AB9-81C6-4FA8-BD91-4B731E06B811}` |

扩展通过 `SIGDN_FILESYSPATH` 取得原始路径，使用 `CreateProcessW` 启动相对 DLL 位置解析出的 `Brclio.exe`。支持 Unicode 和驱动器根目录。路径作为独立参数传递，不拼接 shell 指令，也不读取文件内容。

- 复制路径使用 `--copy-path -- <paths>`，保留用户的格式设置和整个选区。最多 1000 项，同时受 Windows 32,767 个 UTF-16 字符的进程命令行限制。超过限制会拒绝整组选区，避免只复制部分路径。
- 启动终端使用 `--brclio-terminal -- <path>`，多选时取第一项。由桌面端将文件解析为父目录，文件夹直接作为工作目录。右键空白处通过站点链的 `IFolderView` 和 `IPersistFolder2` 获取当前文件夹。桌面视图返回虚拟桌面根节点时，使用当前用户的桌面路径。

原生命令行测试可在 macOS/Linux 运行。Windows 下同一命令还编译真正的 DLL，直接激活其 COM 类，用模拟文件夹站点和真实 Shell 项验证多选、Unicode、驱动器根目录、空白处路径、生命周期，以及子进程真正收到的参数；它不安装包、不导入信任、不操作 Explorer。直接激活测试通过仍不能证明 Windows 11 菜单实际显示，发布前还需在安装后的 Windows 11 中检查菜单及剪贴板结果。

在隔离、已提升权限的 Windows CI 中可显式设置 `BRCLIO_ALLOW_SHELL_TRUST_SMOKE=1` 再运行该测试：它临时将本次构建的公开叶证书添加到当前用户 `TrustedPeople`，验证签名后的原生辅助程序，再用该程序建立专用机器叶证书信任，使用运行时相同的签名校验策略验证 DLL、MSIX 和辅助程序，并在 `finally` 中撤回本次新增的信任；预先存在的信任会保留。日志记录 Authenticode 状态和实际 WinVerifyTrust 代码。测试还分别篡改 DLL/辅助程序代码和 MSIX 清单、同步修改散列记录，确认原生签名校验仍会拒绝，并检查 Root 存储在测试前后相同。该测试不注册 Appx 包，不写入 Root 存储，也不修改开发者模式。

发布前对实际 `win-unpacked` 目录运行 `windows-verify-package.cjs`。它只读检查应用版本、原生 x64 PE、DLL/助手没有 Visual C++ 运行库 DLL 依赖、签名者及完整文件散列、公钥证书没有私钥、包内及 ASAR 中没有私钥文件名、实际 MSIX 清单和版本化 COM 路径、图标及共享校验脚本，并输出 JSON 报告。它不更改信任或包注册。实际产物的信任导入/撤回由隔离 CI 的 `TrustSmoke.ps1` 另行验证；NSIS 安装及升级、已注册 surrogate 激活、Explorer 菜单可见性和真实剪贴板结果分别保留各自的验收证据。

Microsoft 参考：[Explorer 菜单注册](https://learn.microsoft.com/en-us/windows/apps/desktop/modernize/integrate-packaged-app-with-file-explorer)、[IFolderView.GetFolder](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-ifolderview-getfolder)、[CertificateRequest.CreateSelfSigned](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.x509certificates.certificaterequest.createselfsigned)。
