'use strict';

const { expect } = require('@playwright/test');

async function verifyCapturedMarker(page, active, command, windows) {
  const rule = '^QA-CAPTURE$';
  const marker = 'QA-CAPTURE';
  await page.locator('#trigger-pattern').fill(rule);
  await page.locator('#trigger-action').selectOption('capture');
  let worker;
  try {
    [worker] = await Promise.all([
      page.waitForEvent('worker', { predicate: item => item.url().endsWith('/trigger-worker.js'), timeout: 10000 }),
      page.locator('#trigger-add').click(),
    ]);
    await expect(page.locator('#trigger-rules')).toContainText(rule + ' → 捕获输出');
    // Observe only the synthetic marker. An anchored capture must receive the
    // complete output line, regardless of the runner's shell or prompt length.
    await worker.evaluate(marker => {
      self.qaCapture = { lines: 0, exact: 0, embedded: 0 };
      self.addEventListener('message', ({ data }) => {
        if (typeof data.line !== 'string') return;
        self.qaCapture.lines++;
        if (data.line === marker) self.qaCapture.exact++;
        else if (data.line.includes(marker)) self.qaCapture.embedded++;
      });
    }, marker);
    await page.locator('#trigger-action').selectOption('highlight');
    await page.locator('#actions-close').click();
    await expect(active.locator('.session-badge')).toContainText('QA ');
    // A CRLF positions the cursor but can leave old cells to its right after a redraw.
    // Erase only the sample row before writing the anchored marker.
    await command(windows ? "[Console]::WriteLine(('QA-' + 'CAPTURE'))" : "printf '\\r\\n\\033[2KQA-%s\\r\\n' CAPTURE");
    const output = active.locator('.xterm-rows > div').filter({ hasText: /^QA-CAPTURE\s*$/ });
    await expect(output.first()).toBeVisible();
    await page.locator('#terminal-actions').click();
    const result = page.locator('#trigger-captures button');
    await expect(async () => {
      await page.locator('#trigger-captures-show').click();
      await expect(result).toContainText(marker, { timeout: 400 });
    }).toPass({ timeout: 5000 });
    await result.click();
  } catch (error) {
    const visible = await active.evaluate(pane => {
      const rows = Array.from(pane.querySelectorAll('.xterm-rows > div'), row => row.textContent.trimEnd());
      const shellInfo = [pane.querySelector('.pane-title'), document.querySelector('#status-components'),
        document.querySelector('#status')].map(element => element?.textContent).join(' ');
      return {
        renderer: [innerWidth, innerHeight], paneWidth: pane.clientWidth, paneState: pane.dataset.state,
        shell: shellInfo.match(/\b(?:zsh|bash|pwsh|powershell|cmd|sh)\b/i)?.[0],
        ruleListed: document.querySelector('#trigger-rules').textContent.includes('^QA-CAPTURE$ → 捕获输出'),
        triggerStatus: document.querySelector('#trigger-status').textContent,
        exactOutputRows: rows.filter(line => line === 'QA-CAPTURE').length,
        outputRowsContainingMarker: rows.filter(line => line.includes('QA-CAPTURE')).length,
        capturedRows: document.querySelectorAll('#trigger-captures button').length,
      };
    }).catch(() => ({}));
    const queue = worker && await worker.evaluate(() => self.qaCapture).catch(() => 'worker closed');
    console.error('Isolated terminal capture fixture', { ...visible, worker: queue });
    throw error;
  }
}

async function verifyWorkspaceTools(page, command, windows) {
  const active = page.locator('.pane.active:visible');
  const open = () => page.locator('#terminal-actions').click();
  const close = () => page.locator('#actions-close').click();
  const id = await active.getAttribute('data-id');
  await open();
  await page.locator('#keymap-action').selectOption('find');
  await page.locator('#keymap-record').click();
  await page.keyboard.press('Control+Shift+F8');
  await expect(page.locator('#keymap-list')).toContainText('搜索当前窗格');
  await close();
  await active.locator('textarea.xterm-helper-textarea').focus();
  await page.keyboard.press('Control+Shift+F8');
  await expect(page.locator('#find-bar')).toBeVisible();
  await page.locator('#find-close').click();

  await open();
  await page.locator('#keymap-list button').click();
  await page.locator('#inspect-note').fill('QA memo');
  await page.locator('#inspect-add').click();
  await expect(page.locator('#inspect-notes')).toContainText('QA memo');
  await page.locator('#inspect-badge').fill('QA {tab}');
  await page.locator('#inspect-badge-set').click();
  await page.locator('#inspect-times').check();
  await verifyCapturedMarker(page, active, command, windows);
  await open();
  await page.locator('#group-name').fill('QA group');
  await page.locator('#group-set').click();
  await page.locator('#group-hide').click();
  await expect(page.locator('#hidden-tabs option')).toHaveCount(1);
  await page.locator('#tab-show').click();
  await expect(active).toHaveAttribute('data-id', id);
  await expect(active.locator('.xterm-rows')).toContainText('QA-CAPTURE');
  await open();
  await page.locator('#paste-preview').fill('terminal✓\n');
  await page.locator('#paste-trim').check();
  await page.locator('#paste-convert').selectOption('base64');
  await page.locator('#paste-send').click();
  await expect(page.locator('#paste-progress')).toHaveText('粘贴完成。');
  await close();
  await expect(active.locator('.xterm-rows')).toContainText(Buffer.from('terminal✓').toString('base64'));
  await active.locator('textarea.xterm-helper-textarea').focus();
  await page.keyboard.press('Control+c');
  await require('./verify-terminal-snippets.cjs').verifySnippetTemplates(page);
  await page.locator('#connection-center').click();
  await page.locator('[data-center=sessions]').click();
  const sessions = page.locator('#inspect-panes');
  for (const layout of ['grid', 'compact', 'list']) {
    await page.locator('#inspect-layout').selectOption(layout);
    await expect(sessions).toHaveAttribute('data-layout', layout);
    await expect(sessions.locator('[aria-pressed=true]')).toContainText('运行中');
  }
  await expect(sessions.locator('[aria-pressed=true]')).toContainText('最近输出');
  await sessions.locator('[data-pane-id="' + id + '"]').click();
  await expect(active).toHaveAttribute('data-id', id);
}

module.exports = { verifyWorkspaceTools };
