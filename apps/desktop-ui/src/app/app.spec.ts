import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { App } from './app';
import { FleetBackendService } from './core/services/fleet-backend.service';

async function setup() {
  const fixture = TestBed.createComponent(App);
  const service = TestBed.inject(FleetBackendService);
  const host: HTMLElement = fixture.nativeElement;
  const render = async () => {
    // A mocked bridge promise may settle before Angular has scheduled its render.
    await Promise.resolve();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const find = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
  const enter = (selector: string, value: string) => {
    const input = find(selector);
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const key = (target: HTMLElement | Window, key: string, props = {}) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...props }));
  await render();
  return { service, host, render, find, enter, key };
}

describe('Fleet workspace', () => {
  it('searches by branch, combines filters and lets ordinary typing through', async () => {
    const { find, key, render, enter } = await setup();
    expect(key(find('fleet-search input'), 'x')).toBe(true);
    enter('fleet-search input', 'FLEET/t-sub-audit');
    await render();
    expect(find('.mission-card')).toBeTruthy();
    find('.filter-pill:last-child').click();
    await render();
    expect(find('.mission-card')).toBeNull();
    find('.empty-zen button').click();
    await render();
    expect(find('fleet-search input').value).toBe('');
    expect(find('.mission-card')).toBeTruthy();
  });

  it('finds terminals outside the six shown by default', async () => {
    const { service, find, render, enter, key } = await setup();
    const task = service.tasks()[0];
    service.overview.update(s => ({ ...s, tasks: Array.from({ length: 9 }, (_, i) => ({
      ...task, id: 'search-' + i, title: 'Search test ' + i, termexoTerminalId: 'terminal-' + i,
    })) }));
    key(window, 'k', { ctrlKey: true });
    await render();
    enter('.cmd-search-input', '终端 search test 8');
    await render();
    expect(find('.cmd-item-title').textContent).toContain('Search test 8');
  });

  it('keeps the last output on refresh failure and ignores a response for a closed terminal', async () => {
    const { service, host, find, render, key } = await setup();
    let release!: (text: string) => void;
    const first = new Promise<string>(resolve => release = resolve);
    vi.spyOn(service, 'readTerminalTail')
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce('second terminal')
      .mockRejectedValueOnce(new Error('connection lost'));
    const buttons = host.querySelectorAll<HTMLButtonElement>('.terminal-action-btn');
    buttons[0].click();
    await render();
    key(window, 'Escape');
    buttons[1].click();
    await render();
    release('first terminal');
    await render();
    expect(find('.terminal-output').textContent).toBe('second terminal');
    find('[title="立即刷新终端输出"]').click();
    await render();
    expect(find('.terminal-output').textContent).toBe('second terminal');
    expect(find('.terminal-drawer [role=alert]').textContent).toContain('connection lost');
  });

  it('handles IME, repeated sends, failed writes and separate drafts for each terminal', async () => {
    const { service, host, find, render, enter, key } = await setup();
    const send = vi.spyOn(service, 'replyTerminal').mockRejectedValueOnce(new Error('offline'));
    const buttons = host.querySelectorAll<HTMLButtonElement>('.terminal-action-btn');
    buttons[0].click();
    await render();
    enter('.drawer-term-input', '请汇报进度');
    const field = find('.drawer-term-input');
    expect(key(field, 'a')).toBe(true);
    key(field, 'Enter', { isComposing: true });
    key(field, 'Enter', { repeat: true });
    expect(send).not.toHaveBeenCalled();
    key(field, 'Enter');
    key(field, 'Enter');
    await render();
    expect(send).toHaveBeenCalledTimes(1);
    expect(field.value).toBe('请汇报进度');
    expect(find('.terminal-drawer [role=alert]').textContent).toContain('offline');
    key(window, 'Escape');
    buttons[1].click();
    await render();
    expect(find('.drawer-term-input').value).toBe('');
    key(window, 'Escape');
    buttons[0].click();
    await render();
    expect(find('.drawer-term-input').value).toBe('请汇报进度');
  });

  it('shares a draft between an inbox item and its drawer without clearing it on a quick reply', async () => {
    const { service, find, render, enter, key } = await setup();
    service.overview.update(s => ({ ...s, attention: [{
      id: 'attention', nodeId: 'node-local', nodeName: 'Local', workspaceId: 'ws',
      terminalId: 'term-1', missionTaskId: null, title: 'Test', detail: '', kind: 'waiting_input',
      detectedAtMs: Date.now(),
    }] }));
    key(window, '3', { altKey: true });
    await render();
    enter('.inbox-reply-form input', '草稿');
    find('.quick-chip').click();
    await render();
    find('.inbox-head button').click();
    await render();
    expect(find('.drawer-term-input').value).toBe('草稿');
  });

  it('rejects invalid guardrails and never silently swaps an explicitly removed target', async () => {
    const { service, find, enter, render, key } = await setup();
    const create = vi.spyOn(service, 'createMission');
    enter('.prompt-goal-input', 'build');
    find('.adv-toggle-btn').click();
    await render();
    enter('[title="最大递归深度"]', '4.5');
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true });
    expect(create).not.toHaveBeenCalled();
    enter('[title="最大递归深度"]', '2');
    const select = find('.target-select');
    select.value = 'node-mac';
    select.dispatchEvent(new Event('change'));
    await service.removeNode('node-mac');
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    expect(find('.forecast-empty').textContent).toContain('原节点已移除');
  });

  it('keeps unsaved notification settings on navigation and stops on save errors', async () => {
    const { service, find, enter, key, render } = await setup();
    vi.spyOn(service, 'saveNotificationSettings').mockRejectedValueOnce(new Error('save failed'));
    const send = vi.spyOn(service, 'sendTestNotification');
    key(window, '6', { altKey: true });
    await render();
    find('[aria-label="启用 Webhook"]').click();
    enter('[aria-label="Webhook 地址"]', 'https://example.invalid/hook');
    key(window, '2', { altKey: true });
    await render();
    key(window, '6', { altKey: true });
    await render();
    expect(find('[aria-label="Webhook 地址"]').value).toBe('https://example.invalid/hook');
    find('.view-intro-bar button').click();
    await render();
    expect(send).not.toHaveBeenCalled();
    expect(find('.notify-feedback').textContent).toContain('save failed');
  });
});
