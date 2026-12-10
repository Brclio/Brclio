// Extra renderer controls use the same read-only environment and clipboard services as the existing views.
(() => {
  const host = window.BrclioHost;
  const byId = id => document.getElementById(id);
  const about = byId('about-dialog');
  const aboutStatus = byId('about-copy-status');

  function setAboutStatus(text) {
    aboutStatus.textContent = text;
    aboutStatus.hidden = !text;
  }

  async function copy(text, success, report) {
    try {
      await host.copyText(text);
      report(success);
    } catch {
      report('复制失败，可手动复制：' + text);
    }
  }

  byId('copy-version').addEventListener('click', () => {
    const version = byId('copy-version').querySelector('.version').textContent;
    void copy('Brclio 方寸 ' + version, '版本信息已复制。', setAboutStatus);
  });
  about.addEventListener('close', () => setAboutStatus(''));
  byId('about-credits').addEventListener('click', () => byId('credits-dialog').showModal());

  // The native webview only permits local navigation. Keep resource URLs usable there.
  if (window.brclio || window.AndroidBridge?.postMessage) {
    for (const link of about.querySelectorAll('[data-about-link]')) {
      link.title = '复制' + (link.title || link.textContent) + '链接';
      link.setAttribute('aria-label', link.title);
      link.querySelector('svg').removeAttribute('hidden');
      link.addEventListener('click', event => {
        event.preventDefault();
        void copy(link.href, '链接已复制，可在浏览器打开。', setAboutStatus);
      });
    }
  }

  const environment = byId('environment-detail');
  byId('copy-environment').addEventListener('click', () => {
    void copy(environment.textContent, '环境信息已复制。', message => {
      const status = byId('environment-copy-status');
      status.hidden = false;
      status.textContent = message;
    });
  });

  const check = byId('run-diagnostic');
  const result = byId('diagnostic-result');
  check.addEventListener('click', async () => {
    check.disabled = true;
    result.textContent = '正在读取本机状态…';
    try {
      const [platform, integration, logs] = await Promise.allSettled([
        host.getPlatform(), host.getIntegrationStatus(), host.getSoftwareLogs(),
      ]);
      const status = [
        platform.status === 'fulfilled' ? '环境读取正常' : '环境读取失败',
        integration.status === 'rejected' ? '系统入口读取失败'
          : integration.value.supported ? '系统入口读取正常' : '此环境无需系统入口',
        logs.status === 'fulfilled' ? '日志 ' + logs.value.entryCount + ' 条' : '日志读取失败',
      ];
      result.textContent = status.join(' · ');
    } catch {
      result.textContent = '诊断未完成，可在「查看日志与反馈」中查看本机记录。';
    } finally {
      check.disabled = false;
    }
  });
})();
