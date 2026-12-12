import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

function textContrast(element) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  function luminance(color) {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const channels = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(byte => {
      const value = byte / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  }
  // The measured labels sit on opaque, flat surfaces (rail, workspace or action button).
  let node = element;
  while (node && getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)') node = node.parentElement;
  if (!node) throw Error('Missing background behind ' + element.textContent);
  const foreground = luminance(getComputedStyle(element).color);
  const background = luminance(getComputedStyle(node).backgroundColor);
  return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
}

async function verifyMembershipLayout(panel, width, label) {
  // Wait for both independent requests, without scrolling any control into view.
  await panel.locator('.member-plan').nth(3).waitFor();
  await panel.locator('.member-order-disclosure').waitFor();
  const layout = await panel.evaluate(root => {
    const scroll = root.closest('.account-scroll');
    const viewport = scroll.getBoundingClientRect();
    const banner = root.querySelector('.member-banner').getBoundingClientRect();
    const methods = [...root.querySelectorAll('.member-method > span')].map(el => el.getBoundingClientRect());
    const buy = root.querySelector('[data-member="buy"]').getBoundingClientRect();
    const history = root.querySelector('.member-order-disclosure');
    const cards = [...root.querySelectorAll('.member-plans .member-plan > span')].map(el => {
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const overflow = [];
      while (text.nextNode()) {
        const node = text.currentNode;
        if (!node.textContent.trim()) continue;
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        const { fontSize } = getComputedStyle(node.parentElement);
        if (rect.left < box.left - 1 || rect.right > box.right + 1 || rect.top < box.top || rect.bottom > box.bottom ||
            rect.height > parseFloat(fontSize) * 1.8) overflow.push(node.textContent);
      }
      return { top: box.top, width: box.width, height: box.height, overflow,
        priceTop: el.querySelector('.member-plan-price').getBoundingClientRect().top };
    });
    return { cards, bannerHeight: banner.height, methods: methods.map(el => el.height), buyHeight: buy.height,
      historyOpen: history.open, historyHeight: history.getBoundingClientRect().height, selects: root.querySelectorAll('select').length,
      firstScreen: scroll.scrollTop === 0 && [banner, ...methods, buy].every(box => box.top >= viewport.top && box.bottom <= viewport.bottom),
      paymentAligned: methods.every(box => Math.abs((box.top + box.bottom) - (buy.top + buy.bottom)) <= 2) };
  });
  const { cards } = layout;
  assert.equal(cards.length, 4, label);
  assert(cards.every(card => card.height >= 126 && card.height <= 140 && card.height === cards[0].height &&
    Math.abs(card.width - cards[0].width) <= 1), 'Plan dimensions at ' + label);
  assert.deepEqual(cards.flatMap(card => card.overflow), [], 'Wrapped or clipped plan text at ' + label);
  assert.equal(layout.selects, 0, 'Native membership selector at ' + label);
  assert.equal(layout.historyOpen, false, label);
  assert(Math.abs(layout.historyHeight - 42) <= 2, 'Collapsed order height at ' + label);
  if (width >= 780) {
    assert(cards.every(card => card.top === cards[0].top && card.priceTop === cards[0].priceTop), 'Misaligned plans at ' + label);
    assert(layout.bannerHeight >= 76 && layout.bannerHeight <= 88, 'Membership banner height at ' + label);
    assert.deepEqual(layout.methods, [36, 36], label);
    assert.equal(layout.buyHeight, 38, label);
    assert(layout.paymentAligned && layout.firstScreen, 'Payment bar must fit above the fold at ' + label);
  } else if (width <= 390) {
    assert(cards[0].top === cards[1].top && cards[1].top < cards[2].top && cards[2].top === cards[3].top, 'Expected two plan columns at ' + label);
  }
  return layout;
}

export async function verifyAccountDialogLayout(page, directory) {
  const dialog = page.locator('#account-dialog');
  const tabs = dialog.getByRole('tablist').filter({ has: page.locator('[data-account-view]') });
  const view = id => tabs.locator(`[data-account-view="${id}"]`);
  const panel = id => dialog.locator('#account-panel-' + id);
  const ids = ['profile', 'membership', 'preferences', 'security'];
  const names = ['个人资料', 'Brclio 会员', '云端同步', '账号与安全'];
  assert.deepEqual(await tabs.getByRole('tab').evaluateAll(elements => elements.map(el => el.dataset.accountView)), ids);
  for (const [i, name] of names.entries()) assert.equal(await tabs.getByRole('tab', { name, exact: true }).getAttribute('data-account-view'), ids[i]);
  await view('profile').click();
  const save = dialog.locator('#account-profile-form button[type=submit]');
  const nick = dialog.locator('#account-nickname');
  const original = await nick.inputValue();
  assert.equal(await save.isDisabled(), true);
  await nick.fill(original + '审阅');
  assert.equal(await save.isEnabled(), true);
  await view('security').click();
  await view('profile').click();
  assert.equal(await nick.inputValue(), original + '审阅', 'switching tabs preserves profile draft');
  await nick.fill(original);
  assert.equal(await save.isDisabled(), true, 'reverting the draft restores the initial save state');
  const email = dialog.locator('#account-profile-email');
  assert.equal(await email.getAttribute('title'), await email.innerText());
  assert.equal(await dialog.getByText('MAKE YOURSELF AT HOME', { exact: true }).count(), 0);
  await view('profile').focus();
  await page.keyboard.press('ArrowDown');
  assert.equal(await view('membership').evaluate(el => el === document.activeElement && el.getAttribute('aria-selected') === 'true'), true);
  await page.keyboard.press('End');
  assert.equal(await view('security').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Home');
  assert.equal(await view('profile').getAttribute('aria-selected'), 'true');
  await view('security').click();
  const password = dialog.locator('#account-current-password');
  const reveal = dialog.locator('#account-reveal-password');
  await password.fill('only-in-test');
  await reveal.click();
  assert.equal(await password.getAttribute('type'), 'text');
  assert.equal(await reveal.getAttribute('aria-pressed'), 'true');
  await reveal.click();
  assert.equal(await password.getAttribute('type'), 'password');
  await password.fill('');
  const measurements = [];
  for (const theme of ['light', 'dark']) {
    await page.evaluate(dark => {
      const switcher = document.getElementById('appearance-dark');
      switcher.checked = dark;
      switcher.dispatchEvent(new Event('change', { bubbles: true }));
    }, theme === 'dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    for (const [width, height] of [[2560, 1440], [1280, 800], [900, 660], [780, 620], [390, 844], [320, 568], [667, 375]]) {
      await page.setViewportSize({ width, height });
      let reference;
      for (const id of ids) {
        await view(id).click();
        assert.equal(await panel(id).isVisible(), true);
        assert.equal(await tabs.locator('[aria-selected=true][tabindex="0"]').count(), 1);
        assert.equal(await dialog.locator('[role=tabpanel]:visible').count(), 1);
        const geometry = await dialog.evaluate((el, currentId) => {
          const panel = document.getElementById('account-panel-' + currentId);
          const rect = el.getBoundingClientRect();
          const close = el.querySelector('.account-close');
          const rail = el.querySelector('.account-rail');
          const heading = el.querySelector('.account-heading');
          const fits = node => node.scrollWidth <= node.clientWidth + 1;
          return { width: rect.width, height: rect.height, x: rect.x, y: rect.y,
            railWidth: rail.getBoundingClientRect().width, headerHeight: heading.getBoundingClientRect().height,
            dialogueFits: fits(el), panelFits: fits(panel), pageFits: fits(document.documentElement),
            closeIsReachable: close && document.elementFromPoint(close.getBoundingClientRect().x + close.offsetWidth / 2, close.getBoundingClientRect().y + close.offsetHeight / 2)?.closest('.account-close') === close };
        }, id);
        const label = `${theme} ${width}×${height} ${id}`;
        assert(geometry.dialogueFits && geometry.pageFits && geometry.panelFits, 'Horizontal overflow at ' + label + ': ' + JSON.stringify(geometry));
        assert(geometry.closeIsReachable, 'Unreachable close button at ' + label);
        assert(geometry.x >= -1 && geometry.y >= -1 && geometry.x + geometry.width <= width + 1 && geometry.y + geometry.height <= height + 1, label);
        assert(Math.abs(geometry.width - Math.min(780, width * 0.92)) <= 1, 'Dialog width at ' + label);
        assert(Math.abs(geometry.height - Math.min(580, height * 0.86)) <= 1, 'Dialog height at ' + label);
        if (width >= 780) {
          assert(Math.abs(geometry.railWidth - 224) <= 1, 'Sidebar width at ' + label);
          assert(Math.abs(geometry.headerHeight - 56) <= 1, 'Header height at ' + label);
        }
        if (reference) {
          assert(Math.abs(geometry.height - reference.height) <= 1 && Math.abs(geometry.width - reference.width) <= 1, 'Tab switch changed modal size at ' + label);
        } else reference = geometry;
        const measurement = { theme, viewport: { width, height }, id, ...geometry };
        if (id === 'membership') measurement.membership = await verifyMembershipLayout(panel(id), width, label);
        if (width === 1280) {
          const detail = { profile: '#account-nickname-hint', security: '#account-password-hint', membership: '[data-member="buy"]', preferences: '#account-upload' }[id];
          measurement.contrast = {};
          for (const selector of ['#account-title', '#account-profile-email', detail]) {
            const ratio = await dialog.locator(selector).evaluate(textContrast);
            assert(ratio >= 4.5, `Insufficient contrast for ${selector} at ${label} (${ratio.toFixed(2)}:1)`);
            measurement.contrast[selector] = Number(ratio.toFixed(2));
          }
        }
        measurements.push(measurement);
        if (width === 1280 || (width === 390 && theme === 'light' && ['profile', 'membership'].includes(id))) {
          await dialog.screenshot({ path: path.join(directory, `${theme}-${width}-${id}.png`), animations: 'disabled' });
        }
      }
    }
  }
  await writeFile(path.join(directory, 'layout.json'), JSON.stringify(measurements, null, 2) + '\n');
  await page.setViewportSize({ width: 1440, height: 1060 });
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('#account-button').click();
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#account-button').evaluate(el => el === document.activeElement), true);
  await page.evaluate(() => window.BrclioAccountSession.open('security'));
  await panel('security').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.dispatchEvent(new Event('brclio:open-membership')));
  await panel('membership').waitFor();
  assert.equal(await view('membership').getAttribute('aria-selected'), 'true');
}
