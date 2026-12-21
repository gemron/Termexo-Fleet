// Exercise the bundled app in a fresh browser context. The preview backend is local
// to each tab, so this script never needs Termexo accounts or a desktop profile.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBrowserExecutable, loadPlaywright, startStaticServer } from './ui-preview.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'apps/desktop-ui/dist/desktop-ui/browser');
const screenshots = process.argv.includes('--screenshots');
assert.ok(existsSync(path.join(dist, 'index.html')), 'Build the desktop UI first with npm run build');
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
const preview = await startStaticServer(dist);
const errors = [];
const views = ['.prompt-goal-input', '.swarm-tree', '.inbox-controls', '.simulator-box', '.node-grid', '.kpi-grid'];
const ready = async page => {
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(preview.url);
  await page.locator(views[0]).waitFor();
  await page.evaluate(() => document.fonts.ready);
};
const active = (page, selector) => page.waitForFunction(s => document.activeElement?.matches(s), selector);
const capture = async (page, name) => {
  if (!screenshots) return;
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(root, 'docs/preview/screenshots', name + '.png'), animations: 'disabled' });
};

async function layout(page, view) {
  await page.locator(view).first().waitFor();
  const issues = await page.evaluate(() => {
    const problems = [];
    const bar = document.querySelector('.telemetry-bar').getBoundingClientRect();
    // A hidden mobile table header once scrolled the entire window off the screen.
    if (Math.abs(bar.top) > 1 || scrollY || document.documentElement.scrollHeight > innerHeight + 1) {
      problems.push('window scrolled outside the workspace');
    }
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest('[inert], svg') || !el.clientWidth) continue;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (r.width < 4 || style.visibility === 'hidden' || el.tagName === 'OPTION') continue;
      if (r.right > innerWidth + 2 || r.left < -2) problems.push('outside viewport ' + el.className);
      if (el.scrollWidth > el.clientWidth + 4 && style.textOverflow !== 'ellipsis'
        && !el.matches('input, textarea, select, kbd')) problems.push('overflow ' + el.className);
    }
    return problems.slice(0, 6);
  });
  assert.deepEqual(issues, [], page.viewportSize().width + ' px, ' + view);
}

async function exerciseDesktop(page) {
  const el = selector => page.locator(selector);
  const go = async index => {
    await el('.nav-item').nth(index).click();
    await layout(page, views[index]);
  };
  await ready(page);
  await layout(page, views[0]);
  await capture(page, '01-mission-deck');
  await el('.templates-trigger').click();
  await el('.preset-chip').first().click();
  await active(page, '.prompt-goal-input');
  const draft = await el('.prompt-goal-input').inputValue();
  assert.ok(draft.length > 0);
  await el('.terminal-action-btn').first().click();
  await active(page, '.drawer-term-input');
  await page.keyboard.press('Control+f');
  await active(page, '.terminal-find-input');
  await el('.terminal-find-input').fill('Termexo');
  await el('.terminal-output mark').waitFor();
  await capture(page, '02-terminal-drawer');
  await page.keyboard.press('Escape');
  await active(page, '.terminal-output');
  await page.keyboard.press('Escape');
  await active(page, '.terminal-action-btn');
  await go(1);
  await capture(page, '03-swarm-tree');
  await go(2);
  await go(3);
  await el('.sim-sample-chip:not(.from-draft)').first().click();
  await el('.sim-match').waitFor();
  await capture(page, '04-routing-ladder');
  await el('.use-simulation').click();
  await active(page, '.prompt-goal-input');
  assert.notEqual(await el('.prompt-goal-input').inputValue(), draft);
  await el('.prompt-clear-btn').first().click();
  await page.waitForFunction(value => document.querySelector('.prompt-goal-input').value === value, draft);
  await go(4);
  await capture(page, '05-fleet-topology');
  await el('fleet-search input').fill('/Users/dev/Termexo');
  await el('.node-tile').nth(1).waitFor({ state: 'detached' });
  assert.equal(await el('.node-tile').count(), 1);
  await el('fleet-search input').press('Escape');
  await el('.node-tile').nth(1).waitFor();
  await go(5);
  await capture(page, '06-analytics-notify');
  await el('.notifications-tab').click();
  await active(page, '.notifications-tab');
  await layout(page, '.notification-panel');
  await capture(page, '08-notifications');
  const webhook = page.getByRole('checkbox', { name: '启用 Webhook' });
  await webhook.check();
  await webhook.press('Space');
  await el('.notify-channel.enabled').waitFor({ state: 'detached' });
  assert.equal(await webhook.isChecked(), false);
  await page.keyboard.press('Control+k');
  await active(page, '.cmd-search-input');
  await capture(page, '07-command-palette');
  await el('.cmd-search-input').fill('/Users/dev/Termexo');
  await el('.cmd-item-title').filter({ hasText: '编写任务' }).waitFor();
  await page.keyboard.press('Enter');
  await active(page, '.prompt-goal-input');
  assert.equal(await page.getByLabel('默认 Termexo 节点').inputValue(), 'node-mac');
  await go(4);
  await el('.header-connect').click();
  await active(page, '#node-address');
  await el('.node-preset-card').nth(1).click();
  await active(page, '#node-address');
  await capture(page, '09-connect');
  await page.keyboard.press('Escape');
  await active(page, '.header-connect');
  await page.reload();
  await el('.wf-seg-btn').nth(1).click();
  await el('.prompt-title-input').fill('跨平台版本验收');
  await el('.prompt-goal-input').fill('确认两台机器使用相同提交，分别运行测试并汇报结果。');
  assert.ok(await el('.launch-btn').isDisabled());
  await el('[data-node=node-mac] select').selectOption({ index: 1 });
  await el('[data-node=node-local] textarea').fill('验证 Windows 安装与启动');
  await el('[data-node=node-mac] textarea').fill('验证 macOS 构建和单元测试');
  await el('.launch-btn:enabled').waitFor();
  await el('.prompt-title-input').blur();
  await layout(page, '.participant-list');
  await capture(page, '10-multi-node');
  await el('.launch-btn').click();
  await el('.parallel-results').first().waitFor();
  assert.equal(await el('.parallel-results').count(), 1);
  await page.getByRole('button', { name: '复用分工' }).first().click();
  await active(page, '.prompt-goal-input');
  assert.equal(await el('[data-node=node-local] textarea').inputValue(), '验证 Windows 安装与启动');
  assert.equal(await el('.parallel-results').count(), 1);
}

async function exerciseTouch(page) {
  const el = selector => page.locator(selector);
  await ready(page);
  for (const [width, height] of [[320, 640], [390, 740], [640, 450], [760, 600], [1024, 768], [1280, 720]]) {
    await page.setViewportSize({ width, height });
    for (const [i, selector] of views.entries()) {
      if (width < 760) await el('.nav-trigger').tap();
      await el('.nav-item').nth(i).tap();
      await layout(page, selector);
    }
    await el('.notifications-tab').tap();
    await layout(page, '.notification-panel');
    const toggle = page.getByRole('checkbox', { name: '启用 Webhook' });
    await toggle.tap();
    await el('.notify-channel.enabled').waitFor();
    await toggle.tap();
    await el('.notify-channel.enabled').waitFor({ state: 'detached' });
    await el('.stats-tools button').first().tap();
    await layout(page, '.kpi-grid');
    await el('.header-connect').tap();
    await el('.node-options-trigger').tap();
    await layout(page, '#node-limit');
    await page.getByRole('button', { name: '关闭弹窗' }).tap();
  }
}

try {
  const options = { locale: 'zh-CN', reducedMotion: 'reduce' };
  await exerciseDesktop(await browser.newPage({
    ...options, viewport: { width: 1440, height: 900 }, deviceScaleFactor: screenshots ? 1.5 : 1,
  }));
  console.log('Desktop navigation, draft recovery, terminal, routing and multi-node preview passed.');
  await exerciseTouch(await browser.newPage({ ...options, hasTouch: true, isMobile: true }));
  assert.deepEqual(errors, []);
  console.log('Touch navigation, statistics and connection panels passed at six window sizes.');
} finally {
  await browser.close();
  preview.server.close();
}
