// Static directory data is rendered in the Worker, including for visitors without JS.
const desktop = '桌面';
const devices = '桌面 · Android';
const tools = [
  {
    id: 'files', name: '复制路径', platforms: devices,
    icon: '<rect x="8" y="8" width="13" height="13" rx="3"/><path d="M16 5a2 2 0 0 0-2-2H6a3 3 0 0 0-3 3v8a2 2 0 0 0 2 2m7-1 2 2 4-5"/>',
    description: '在 Finder 或资源管理器中选中文件，用右键菜单或快捷键复制路径。Android 可从文件管理器分享给 Brclio 方寸。需要把路径贴进项目文档时，可在工具内切换为相对路径。',
  },
  {
    id: 'media', name: '小红书素材', platforms: devices,
    icon: '<rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="9" cy="9" r="2"/><path d="m21 15-4-4a2 2 0 0 0-2.8 0L5 20"/>',
    description: '在「小红书工具」粘贴笔记链接，保存原图、文案、视频或实况素材，也可在本机合成实况照片。会员可下载原视频，还能在桌面端批量下载主页笔记，暂停后可续传。',
  },
  {
    id: 'terminal', name: 'Brclio 终端', platforms: desktop,
    icon: '<rect x="2" y="4" width="20" height="16" rx="3.5"/><path d="m7 9 3 3-3 3m6 0h4"/>',
    description: '用标签页、分屏或独立窗口运行命令，切换工具时会话仍在运行。打开「连接中心」可管理 SSH 主机、通过 SFTP 传输文件，或查看会话日志与书签。',
  },
  {
    id: 'youtube', name: 'YouTube 原视频下载', platforms: desktop,
    icon: '<rect x="2" y="4.5" width="20" height="15" rx="4"/><path d="m10 9 5 3-5 3Z"/>',
    description: '用 Brclio 会员账号登录 macOS 或 Windows 客户端，粘贴公开视频、Shorts 或直播回放链接。点击「解析视频」，确认后以最高可用画质保存到本机。',
  },
  {
    id: 'parenting', name: '育儿', platforms: devices,
    icon: '<path d="M9 17V6l11-3v12M9 10l11-3"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="17" cy="16" rx="3" ry="2.5"/>',
    description: '搜索儿歌，在音频和视频之间切换。跟着中英双语歌词唱，点击歌词就能跳到对应段落。还可开启桌面歌词，切换工具后用迷你播放器暂停或切歌。',
  },
  {
    id: 'settings', name: '通用设置', platforms: devices,
    icon: '<path d="M4 7h8m4 0h4M4 17h3m4 0h9"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    description: '切换深色外观、检查更新或运行系统诊断。桌面端还可设置复制快捷键和开机启动。遇到问题时，打开「问题反馈与软件日志」，登录后可随反馈附上日志。',
  },
  {
    id: 'chat', name: '聊天室', platforms: desktop,
    icon: '<path d="M21 11.5a9 8.5 0 0 1-9 8.5c-1.7 0-3.1-.3-4.4-1L3 21l1.4-4.8A8.1 8.1 0 0 1 3 11.5a9 8.5 0 0 1 18 0Z"/><path d="M8 11.5h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.5"/>',
    description: '登录后进入聊天室，发送文字、粘贴或拖入图片。未发送的内容会自动保存为本机草稿。点击「刷新消息」查看新的群聊内容。',
  },
  {
    id: 'ideas', name: '功能建议广场', platforms: desktop,
    icon: '<path d="M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9Zm1 4h4M12 17v-6m-2-2 2 2 2-2"/>',
    description: '登录后发布功能建议、给已有建议评分或参与讨论。收到评论或回复后，打开「消息通知」，点击消息就能回到对应的讨论。',
  },
];

export const directory = tools.map(tool => `
  <article class="tool surface ${tool.id}" data-devices="${tool.platforms}">
    <div class="tool-heading">
      <span class="tool-icon"><svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${tool.icon}</svg></span>
      <span class="tool-devices">${tool.platforms}</span>
    </div>
    <h3>${tool.name}</h3>
    <p>${tool.description}</p>
  </article>`).join('');
