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
    description: '在「小红书工具」粘贴一篇笔记的分享链接，保存图文、视频或实况素材。也可以选取自己的图片和视频，在本机合成实况照片。',
  },
  {
    id: 'terminal', name: 'Brclio 终端', platforms: desktop,
    icon: '<rect x="2" y="4" width="20" height="16" rx="3.5"/><path d="m7 9 3 3-3 3m6 0h4"/>',
    description: '从侧栏打开终端。用标签页切换项目，或把同一工作区分成多个窗格，并排查看命令与输出。切换到其他工具时，会话仍在运行。',
  },
  {
    id: 'chat', name: '聊天室', platforms: desktop,
    icon: '<path d="M21 11.5a9 8.5 0 0 1-9 8.5c-1.7 0-3.1-.3-4.4-1L3 21l1.4-4.8A8.1 8.1 0 0 1 3 11.5a9 8.5 0 0 1 18 0Z"/><path d="M8 11.5h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.5"/>',
    description: '登录后从侧栏进入聊天室，与其他用户交流。可以发送文字，也可以粘贴或拖入图片。点击「刷新消息」查看新的群聊内容。',
  },
  {
    id: 'ideas', name: '功能建议广场', platforms: desktop,
    icon: '<path d="M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9Zm1 4h4M12 17v-6m-2-2 2 2 2-2"/>',
    description: '登录后打开「功能建议广场」，写下希望改进的地方。也可以给已有建议评分，或在讨论里回复具体的想法。',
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
