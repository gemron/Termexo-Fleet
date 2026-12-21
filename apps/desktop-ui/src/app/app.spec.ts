import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { App } from './app';
import { FleetBackendService } from './core/services/fleet-backend.service';
import { codexApprovalCommand } from './core/services/terminal-context';

const approvalPrompt = [
  'Would you like to run the following command?',
  'Environment: local',
  '  $ node verify.cjs   ',
  '',
  '› 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for commands that start with `node verify.cjs` (p)",
  '  3. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel',
].join('\r\n');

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
  it('pastes a Termexo configuration without exposing the secret or contacting a sample IP', async () => {
    const { find, host, render, service } = await setup();
    const probe = vi.spyOn(service, 'probeNode');
    const save = vi.spyOn(service, 'upsertNode');
    find('.wf-seg-btn:nth-child(2)').click();
    await render();
    find('.assignment-tools .btn-outline').click();
    await render();
    find('.node-preset-card:nth-child(2)').click();
    await render();
    const address = find('.modal-panel input[placeholder*="192.168"]');
    expect(address.value).toBe('');
    const token = 'only-local-qa-test-value';
    const input = JSON.stringify({ mcpServers: {
      termexo: { url: 'http://127.0.0.1:7421/mcp', headers: { Authorization: 'Bearer ' + token } },
    } });
    const paste = (text: string) => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
      return address.dispatchEvent(event);
    };
    expect(paste(input)).toBe(false);
    await render();
    expect(address.value).toBe('');
    expect(find('.modal-panel input[type=password]').value).toBe(token);
    expect(find('.connect-hint').textContent).toContain('对端');
    expect(paste(input.replace('127.0.0.1', '192.168.0.2'))).toBe(false);
    await render();
    expect(address.value).toBe('http://192.168.0.2:7421/mcp');
    expect(paste(input)).toBe(false);
    await render();
    expect(address.value).toBe('http://192.168.0.2:7421/mcp');
    expect(find('.connect-hint').textContent).toContain('保留原对端地址');
    expect(host.textContent).not.toContain(token);
    expect(probe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('requires a deliberate workspace choice on another machine without a unique name match', async () => {
    const { find, enter, render, service } = await setup();
    enter('.prompt-goal-input', 'verify');
    const select = find('.target-selector-group .target-select');
    select.value = 'node-mac';
    select.dispatchEvent(new Event('change'));
    await render();
    expect(find('[aria-label="目标工作区"]').value).toBe('');
    expect(find('.launch-btn').disabled).toBe(true);
    expect(find('.forecast-empty').textContent).toContain('明确选择');
    const workspace = find('[aria-label="目标工作区"]');
    workspace.value = service.snapshots()['node-mac'].workspaces[0].id;
    workspace.dispatchEvent(new Event('change'));
    await render();
    expect(find('.launch-btn').disabled).toBe(false);
    expect(find('.forecast-path').textContent).toContain('/Users/dev/Termexo');
  });

  it('selects an unambiguous peer, blocks changed paths and restores assignments for reuse', async () => {
    const { find, enter, render, service, host, key } = await setup();
    const original = structuredClone(service.overview());
    original.snapshots['node-mac'].workspaces[0].name = 'Termexo';
    service.overview.set(original);
    const create = vi.spyOn(service, 'createMission');
    find('.wf-seg-btn:nth-child(2)').click();
    enter('.prompt-goal-input', 'verify both environments');
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    expect(host.querySelectorAll('.participant-row.chosen')).toHaveLength(1);
    find('.add-participant').click();
    await render();
    enter('[data-node="node-local"] .assignment-input', 'UI tests');
    enter('[data-node="node-mac"] .assignment-input', 'API tests');
    await render();
    expect(find('.launch-btn').disabled).toBe(false);
    const updated = structuredClone(original);
    updated.snapshots['node-mac'].workspaces[0].projectPath = '/Users/dev/other';
    service.overview.set(updated);
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true });
    expect(create).not.toHaveBeenCalled();
    expect(find('.participant-issue').textContent).toContain('路径');
    service.overview.set(original);
    await render();
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true });
    await render();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].collaborationTargets).toMatchObject([
      { nodeId: 'node-local', workspaceId: 'ws-termexo', instruction: 'UI tests' },
      { nodeId: 'node-mac', workspaceId: 'ws-termexo-mac', instruction: 'API tests' },
    ]);
    expect(host.querySelectorAll('.parallel-results .dag-node-card')).toHaveLength(2);
    const latestId = service.missions().find(m => m.workflowTemplate === 'multi_node')!.id;
    service.overview.update(s => ({
      ...s, tasks: s.tasks.map(task => task.missionId === latestId ? {
        ...task, status: 'completed', resultSummary: task.assignedNodeId + ' passed',
      } : task),
    }));
    await render();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    try {
      const copy = Array.from(host.querySelectorAll('button')).find(b => b.textContent.includes('复制汇总'))!;
      copy.click();
      await render();
      expect(writeText).toHaveBeenCalledOnce();
      const text = writeText.mock.calls[0][0];
      for (const detail of ['verify both environments', 'UI tests', 'API tests', 'node-local passed',
        'node-mac passed', 'D:/devlop/Termexo', '/Users/dev/Termexo']) expect(text).toContain(detail);
    } finally {
      vi.unstubAllGlobals();
    }
    find('.mission-card [title="填入下发区，不自动执行"]').click();
    await render();
    expect(find('[data-node="node-mac"] .assignment-input').value).toBe('API tests');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('separates finished runs from actual replies and finds errors in the returned output', async () => {
    const { find, enter, render, service, host } = await setup();
    const original = structuredClone(service.overview());
    original.snapshots['node-mac'].workspaces[0].name = 'Termexo';
    service.overview.set(original);
    find('.wf-seg-btn:nth-child(2)').click();
    enter('.prompt-goal-input', 'Run the launcher tests');
    await render();
    find('.add-participant').click();
    await render();
    find('.launch-btn').click();
    await render();
    const id = service.missions().find(m => m.workflowTemplate === 'multi_node')!.id;
    service.overview.update(s => ({
      ...s,
      missions: s.missions.map(m => m.id === id ? { ...m, status: 'completed' } : m),
      tasks: s.tasks.map(t => t.missionId === id ? {
        ...t, status: 'completed', termexoTerminalId: 'term-' + t.id,
        resultSummary: t.assignedNodeId === 'node-local' ? 'Test runner exited with EPERM' : '   ',
      } : t),
    }));
    await render();
    enter('fleet-search [role="searchbox"]', 'eperm');
    await render();
    expect(host.querySelectorAll('.mission-card')).toHaveLength(1);
    expect(find('.mission-title-row').textContent).toContain('执行结束');
    expect(find('.mission-sub').textContent).toContain('1/2 节点已回复');
    expect(find('.parallel-results .node-summary').textContent).toContain('EPERM');
    expect(find('.no-reply .mini-chip').textContent).toContain('未收到摘要');
    expect(find('.no-reply .result-empty').textContent).toContain('实时终端');
  });

  it('can exclude the original node and restore its multi-line assignment without changing projects', async () => {
    const { find, enter, render, service } = await setup();
    const original = structuredClone(service.overview());
    original.snapshots['node-mac'].workspaces[0].name = 'Termexo';
    service.overview.set(original);
    find('.wf-seg-btn:nth-child(2)').click();
    await render();
    const check = '[data-node="node-local"] input[type=checkbox]';
    expect(find(check).disabled).toBe(true);
    find('.add-participant').click();
    await render();
    enter('[data-node="node-local"] textarea', 'first line\nsecond line');
    await render();
    expect(find(check).disabled).toBe(false);
    find(check).click();
    await render();
    expect(find('.participant-row.chosen').dataset['node']).toBe('node-mac');
    expect(find(check).checked).toBe(false);
    find(check).click();
    await render();
    expect(find('[data-node="node-local"] textarea').value).toBe('first line\nsecond line');
    expect(find('[data-node="node-mac"] .project-path').textContent).toContain('/Users/dev/Termexo');
  });

  it('allows explicit pairing of differently named checkouts and never drops an offline participant', async () => {
    const { find, enter, render, service } = await setup();
    find('.wf-seg-btn:nth-child(2)').click();
    enter('.prompt-goal-input', 'test');
    await render();
    const select = find('[data-node="node-mac"] select');
    expect(select.value).toBe('');
    select.value = 'ws-termexo-mac';
    select.dispatchEvent(new Event('change'));
    await render();
    expect(find('[data-node="node-mac"] .project-choice small').textContent).toContain('名称不同');
    expect(find('.launch-btn').disabled).toBe(false);
    service.overview.update(s => ({
      ...s, nodes: s.nodes.map(n => n.id === 'node-mac' ? { ...n, status: 'offline' } : n),
    }));
    await render();
    expect(find('[data-node="node-mac"] input[type="checkbox"]').checked).toBe(true);
    expect(find('.launch-btn').disabled).toBe(true);
    enter('[data-node="node-mac"] .assignment-input', 'safe to edit while offline');
    await render();
    expect(find('[data-node="node-mac"] .assignment-input').value).toBe('safe to edit while offline');
    expect(find('.launch-btn').disabled).toBe(true);
    await service.removeNode('node-mac');
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    expect(find('.assignment-panel').textContent).toContain('移除失效分工');
  });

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

  it('recognizes a local Codex request with a reason without discarding unexpected lines', () => {
    const withReason = approvalPrompt.replace('Environment: local', 'Environment: local\nReason: Run the launcher tests once?');
    expect(codexApprovalCommand(withReason)).toBe('node verify.cjs');
    expect(codexApprovalCommand(withReason.replace('once?', 'once?\n$ another command'))).toBeNull();
    expect(codexApprovalCommand(withReason.replace('local', 'remote'))).toBeNull();
    expect(codexApprovalCommand(withReason.replace('node verify.cjs', 'node \u202everify.cjs'))).toBeNull();
  });

  it('never guesses the approval keys for partial, multi-line or stale prompts', () => {
    expect(codexApprovalCommand(approvalPrompt)).toBe('node verify.cjs');
    for (const text of [
      approvalPrompt.replace('(esc)', '(n)'), approvalPrompt.replace('› 1.', '1.'),
      approvalPrompt.replace('node verify.cjs', 'node verify.cjs\nsecond command'),
      approvalPrompt + '\nTask finished', approvalPrompt.slice(0, -2),
    ]) expect(codexApprovalCommand(text)).toBeNull();
  });

  it('reviews the original prompt from the inbox, sends one key without Enter, then reflects completion', async () => {
    const { service, find, render, key } = await setup();
    const state = structuredClone(service.overview());
    const terminal = state.snapshots['node-local'].terminals[0];
    Object.assign(terminal, { status: 'WAITING_APPROVAL', agentType: 'codex' });
    state.attention = [{
      id: 'review', nodeId: 'node-local', nodeName: 'Local', workspaceId: terminal.workspaceId,
      terminalId: terminal.id, missionTaskId: null, title: 'Test', detail: '', kind: 'waiting_approval',
      detectedAtMs: Date.now(),
    }];
    service.overview.set(state);
    vi.spyOn(service, 'readTerminalTail').mockResolvedValue(approvalPrompt);
    const send = vi.spyOn(service, 'replyTerminal');
    key(window, '3', { altKey: true });
    await render();
    expect(find('.inbox-card .quick-chip')).toBeNull();
    expect(find('.inbox-reply-form')).toBeNull();
    find('.inbox-head button').click();
    await render();
    expect(send).not.toHaveBeenCalled();
    expect(find('.approval-review code').textContent).toBe('node verify.cjs');
    expect(find('.drawer-term-input')).toBeNull();
    find('.approval-actions button').click();
    await render();
    expect(send).toHaveBeenCalledWith('node-local', 'term-1', '\x1b', { expectedOutput: approvalPrompt, submit: false });
    expect(find('.approval-review')).toBeNull();
    expect(find('.drawer-reply-bar').textContent).toContain('等待终端更新');
    const done = structuredClone(state);
    done.snapshots['node-local'].terminals[0].status = 'COMPLETED';
    done.attention = [];
    service.overview.set(done);
    await render();
    expect(find('.approval-review')).toBeNull();
    expect(find('.drawer-meta-row').textContent).toContain('已完成');
    key(window, 'Escape');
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
    find('.notifications-tab').click();
    await render();
    find('[aria-label="启用 Webhook"]').click();
    enter('[aria-label="Webhook 地址"]', 'https://example.invalid/hook');
    await render();
    expect(find('.webhook-input').type).toBe('password');
    find('[aria-label="显示地址"]').click();
    await render();
    expect(find('.webhook-input').type).toBe('url');
    key(window, '2', { altKey: true });
    await render();
    key(window, '6', { altKey: true });
    await render();
    find('.notifications-tab').click();
    await render();
    expect(find('[aria-label="Webhook 地址"]').value).toBe('https://example.invalid/hook');
    expect(find('.webhook-input').type).toBe('password');
    find('.notify-test').click();
    await render();
    expect(send).not.toHaveBeenCalled();
    expect(find('.notify-feedback').textContent).toContain('save failed');
  });

  it('lets the first draft survive an empty node list and opens setup without dispatching', async () => {
    const { service, host, key, find, render, enter } = await setup();
    const create = vi.spyOn(service, 'createMission');
    const saved = structuredClone(service.overview());
    const empty = { ...saved, nodes: [], slots: [], snapshots: {}, missions: [], tasks: [] };
    service.overview.set(empty);
    await render();
    expect(find('.welcome')).toBeTruthy();
    find('.welcome-actions .btn-ghost').click();
    await render();
    enter('.prompt-goal-input', 'Keep my work while a node is offline');
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true });
    await render();
    expect(find('#node-address')).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    key(window, 'Escape');
    service.overview.set(saved);
    await render();
    expect(find('.prompt-goal-input').value).toContain('Keep my work');
    expect(host.querySelector('[role=dialog]')).toBeNull();
  });

  it('does not obscure an unfinished draft if the last connected node disappears', async () => {
    const { service, find, render, enter } = await setup();
    service.overview.update(o => ({ ...o, tasks: [], missions: [] }));
    await render();
    enter('.prompt-goal-input', 'Pending work');
    service.overview.update(o => ({ ...o, nodes: [], slots: [], snapshots: {} }));
    await render();
    expect(find('.prompt-goal-input')?.value).toBe('Pending work');
    expect(find('.launch-btn').disabled).toBe(true);
  });

  it('keeps workflow and execution controls usable via the keyboard and clears only the focused search', async () => {
    const { find, key, render, enter } = await setup();
    key(find('.wf-seg-btn'), 'ArrowRight');
    await render();
    expect(find('.wf-seg-btn:nth-child(2)').getAttribute('aria-selected')).toBe('true');
    key(find('.wf-seg-btn:nth-child(2)'), 'Home');
    await render();
    find('.adv-toggle-btn').click();
    await render();
    enter('[title="最大递归深度"]', '3');
    await render();
    expect(find('.settings-dot')).toBeTruthy();
    enter('fleet-search input', 'test');
    await render();
    key(find('fleet-search input'), 'Escape');
    await render();
    expect(find('fleet-search input').value).toBe('');
    expect(find('#run-options')).toBeTruthy();
    find('.options-heading .inline-action-link').click();
    await render();
    expect(find('[title="最大递归深度"]').value).toBe('2');
    expect(find('.settings-dot')).toBeNull();
  });

  it('shows why a pipeline is blocked and folds only visible missions', async () => {
    const { service, host, find, render, enter } = await setup();
    const mission = service.missions()[0];
    const task = service.tasks()[0];
    service.overview.update(o => ({ ...o, missions: [
      { ...mission, title: 'Build', workflowTemplate: 'implement_verify_review' },
      { ...mission, id: 'two', title: 'Build again' }, { ...mission, id: 'three', title: 'Excluded' },
    ], tasks: [
      { ...task, id: 'build', title: '[1/3 实现] Build', status: 'failed', dependsOn: [] },
      { ...task, id: 'verify', title: '[2/3 测试验证] Build', status: 'pending', dependsOn: ['build'] },
    ] }));
    await render();
    expect(find('.node-card-title').textContent).toBe('实现');
    expect(find('.waiting-reason').textContent).toContain('「实现」执行失败');
    enter('fleet-search input', 'again');
    await render();
    expect(host.querySelectorAll('.mission-card')).toHaveLength(1);
    enter('fleet-search input', 'Build');
    await render();
    find('.list-fold').click();
    await render();
    expect(host.querySelectorAll('.mission-card.is-folded')).toHaveLength(2);
    enter('fleet-search input', '');
    await render();
    expect(host.querySelectorAll('.mission-card:not(.is-folded)')).toHaveLength(1);
  });

  it('opens a hidden matching subtask during search and restores folded branches after clearing', async () => {
    const { host, key, render, find, enter } = await setup();
    key(window, '2', { altKey: true });
    await render();
    const count = host.querySelectorAll('.swarm-branch').length;
    find('.branch-toggle').click();
    await render();
    expect(host.querySelectorAll('.swarm-branch')).toHaveLength(count - 1);
    enter('fleet-search input', 'fleet/t-sub');
    await render();
    expect(host.querySelectorAll('.swarm-branch')).toHaveLength(count);
    enter('fleet-search input', '');
    await render();
    expect(host.querySelectorAll('.swarm-branch')).toHaveLength(count - 1);
    find('.swarm-header .fold-btn').click();
    await render();
    expect(find('.swarm-tree')).toBeNull();
    expect(find('.swarm-header .mission-sub').textContent).toContain(count.toString());
  });

  it('lets users search by workspace path, choose the intended machine, then undo the target change', async () => {
    const { key, find, enter, render, host } = await setup();
    enter('.prompt-goal-input', 'Draft goal');
    key(window, '5', { altKey: true });
    await render();
    enter('fleet-search input', '/Users/dev/Termexo');
    await render();
    expect(host.querySelectorAll('.node-tile')).toHaveLength(1);
    find('.ws-chip').click();
    await render();
    expect(find('[aria-label="默认 Termexo 节点"]').value).toBe('node-mac');
    expect(find('.prompt-goal-input').value).toBe('Draft goal');
    find('.prompt-clear-btn').click();
    await render();
    expect(find('[aria-label="默认 Termexo 节点"]').value).toBe('node-local');
    expect(find('.prompt-goal-input').value).toBe('Draft goal');
  });

  it('filters offline nodes and opens their model list without stale filters', async () => {
    const { service, host, key, find, render } = await setup();
    service.overview.update(o => ({ ...o, nodes: o.nodes.map(n => n.id === 'node-mac' ? { ...n, status: 'offline' } : n) }));
    key(window, '5', { altKey: true });
    await render();
    find('[aria-label="筛选节点"] button:last-child').click();
    await render();
    expect(host.querySelectorAll('.node-tile')).toHaveLength(1);
    expect(find('.ws-chip').disabled).toBe(true);
    find('.node-slots-link').click();
    await render();
    expect(find('[aria-label="按节点筛选账号"]').value).toBe('node-mac');
    expect(find('.slot-card').textContent).toContain('节点离线');
  });

  it('does not discard pasted credentials when choosing the same connection method or reuse them for another preset', async () => {
    const { find, enter, render, service } = await setup();
    const probe = vi.spyOn(service, 'probeNode');
    find('.header-connect').click();
    await render();
    find('.node-preset-card:nth-child(2)').click();
    await render();
    enter('#node-name', 'My build machine');
    enter('#node-address', 'https://example.invalid/mcp');
    enter('#node-token', 'fake-token');
    find('.node-options-trigger').click();
    await render();
    find('.node-options input[type=checkbox]').click();
    await render();
    expect(find('.node-options input[type=checkbox]').checked).toBe(true);
    find('.node-preset-card:nth-child(2)').click();
    await render();
    expect(find('#node-token').value).toBe('fake-token');
    expect(find('#node-address').value).toBe('https://example.invalid/mcp');
    enter('#node-address', 'https://another.invalid/mcp');
    await render();
    expect(find('.node-options input[type=checkbox]').checked).toBe(false);
    find('.node-preset-card:last-child').click();
    await render();
    expect(find('#node-name').value).toBe('My build machine');
    expect(find('#node-token').value).toBe('');
    expect(probe).not.toHaveBeenCalled();
  });

  it('keeps edits to the next workflow while dispatch is still in flight', async () => {
    const { service, find, enter, render, key } = await setup();
    let complete!: () => void;
    const wait = new Promise<void>(resolve => complete = resolve);
    const create = vi.spyOn(service, 'createMission').mockImplementation(async () => {
      await wait;
      return [service.missions()[0], service.tasks()[0]];
    });
    enter('.prompt-goal-input', '保留未提交的下一份修改');
    await render();
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true, isComposing: true });
    expect(create).not.toHaveBeenCalled();
    find('.launch-btn').click();
    await render();
    key(find('.prompt-goal-input'), 'Enter', { ctrlKey: true });
    find('.wf-seg-btn:last-child').click();
    await render();
    complete();
    await render();
    expect(create).toHaveBeenCalledTimes(1);
    expect(find('.prompt-goal-input').value).toBe('保留未提交的下一份修改');
    expect(find('.wf-seg-btn:last-child').getAttribute('aria-selected')).toBe('true');
  });

  it('lets a route simulation replace a draft without dispatch, then restores the title, preference and goal', async () => {
    const { key, find, service, enter, render } = await setup();
    const create = vi.spyOn(service, 'createMission');
    enter('.prompt-title-input', '原始标题');
    enter('.prompt-goal-input', '原始描述');
    key(window, '4', { altKey: true });
    await render();
    find('.simulator-box .filter-pill').click();
    enter('.sim-input', '  重构并验收  ');
    await render();
    expect(find('.sim-match').textContent).toContain('L4');
    find('.use-simulation').click();
    await render();
    expect(find('.prompt-title-input').value).toBe('');
    expect(find('.prompt-goal-input').value).toBe('重构并验收');
    expect(find('[aria-label="路由偏好"]').value).toBe('cost');
    find('.prompt-clear-btn').click();
    await render();
    expect(find('.prompt-title-input').value).toBe('原始标题');
    expect(find('.prompt-goal-input').value).toBe('原始描述');
    expect(find('[aria-label="路由偏好"]').value).toBe('balanced');
    expect(create).not.toHaveBeenCalled();
  });

  it('distinguishes a missing model configuration from a busy machine and retries only that node', async () => {
    const { key, service, host, find, render } = await setup();
    const data = service.overview();
    const sync = vi.spyOn(service, 'syncNode').mockImplementation(async () => service.overview.set(data));
    const busy = { ...data, nodes: data.nodes.map(node => node.id === 'node-local'
      ? { ...node, maxConcurrency: 1 } : node) };
    service.overview.set({ ...busy, slots: busy.slots.filter(s => s.nodeId !== 'node-mac')
      .map((slot, index) => ({ ...slot, activeCount: index === 0 ? 1 : 0 })) });
    key(window, '5', { altKey: true });
    await render();
    expect(find('[data-id="node-local"] .node-advice').textContent).toContain('并发已满');
    find('[aria-label="筛选节点"] button:last-child').click();
    await render();
    expect(host.querySelectorAll('.node-tile')).toHaveLength(1);
    expect(find('.node-advice').textContent).toContain('未同步到账号');
    find('.node-slots-link').click();
    await render();
    expect(find('.panel-empty').textContent).toContain('配置模型');
    find('.panel-empty .inline-action-link').click();
    await render();
    expect(sync).toHaveBeenCalledExactlyOnceWith('node-mac');
    expect(host.querySelectorAll('.slot-card')).toHaveLength(1);
    expect(find('.health-pill').textContent).toContain('可用');
  });

  it('scopes the error count to a machine and clears stale cooldowns without marking busy accounts as errors', async () => {
    const { key, service, host, find, render } = await setup();
    const data = service.overview();
    const slots = data.slots.map((s, i) =>
      i === 0 ? { ...s, health: 'auth_expired' as const }
      : i === 1 ? { ...s, health: 'rate_limited' as const, activeCount: s.maxConcurrency, cooldownUntilMs: Date.now() - 20 }
      : { ...s, health: 'disabled' as const });
    service.overview.set({ ...data, slots });
    key(window, '5', { altKey: true });
    await render();
    find('[data-id="node-local"] .node-advice button').click();
    await render();
    expect(find('.issue-toggle .pill-cnt').textContent?.trim()).toBe('1');
    expect(find('.issue-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('.slot-card')).toHaveLength(1);
    expect(find('.health-pill').textContent).toContain('需重登');
    service.overview.set({ ...data, slots: [data.slots[0], ...slots.slice(1)] });
    await render();
    expect(find('.panel-empty').textContent).toContain('当前没有异常账号');
    find('.issue-toggle').click();
    await render();
    expect(host.querySelectorAll('.slot-card')).toHaveLength(2);
    expect(find('.slot-grid').textContent).toContain('账号已满');
    expect(find('.slot-grid').textContent).not.toContain('限流冷却');
  });

  it('brings up the right account list when a task cannot start and keeps the text after the detour', async () => {
    const { key, service, find, enter, render } = await setup();
    enter('.prompt-goal-input', '只查当前项目');
    service.overview.update(o => ({ ...o, slots: [] }));
    await render();
    expect(find('.launch-btn').disabled).toBe(true);
    expect(find('.forecast-empty').textContent).toContain('未同步到账号');
    find('.route-forecast-ribbon .inline-action-link').click();
    await render();
    expect(find('[aria-label="按节点筛选账号"]').value).toBe('node-local');
    key(window, '1', { altKey: true });
    await render();
    expect(find('.prompt-goal-input').value).toBe('只查当前项目');
  });

  it('navigates the keyboard help and palette without activating an IME candidate or a missing search result', async () => {
    const { key, service, find, enter, render } = await setup();
    const create = vi.spyOn(service, 'createMission');
    key(window, '?');
    await render();
    expect(find('.shortcut-list').textContent).toContain('Alt 6');
    find('.shortcut-back').click();
    await render();
    const field = find('.cmd-search-input');
    key(field, 'PageDown');
    await render();
    expect(field.getAttribute('aria-activedescendant')).toBe('cmd-5');
    enter('.cmd-search-input', 'ZZZ-nothing-matches-this');
    await render();
    expect(field.hasAttribute('aria-activedescendant')).toBe(false);
    key(field, 'Enter');
    enter('.cmd-search-input', '/Users/dev/Termexo');
    await render();
    expect(find('.cmd-item-title').textContent).toContain('编写任务');
    key(field, 'Enter', { isComposing: true });
    await render();
    expect(find('.cmd-search-input')).toBe(field);
    key(field, 'Enter');
    await render();
    expect(find('.cmd-palette')).toBeNull();
    expect(find('[aria-label="默认 Termexo 节点"]').value).toBe('node-mac');
    expect(create).not.toHaveBeenCalled();
  });

  it('finds literal text in terminal output, wraps in both directions and closes only the search on Escape', async () => {
    const { key, service, find, enter, render } = await setup();
    const output = 'İ 🇨🇳 [A.b] aXb\n<script>hello</script> [a.B]';
    vi.spyOn(service, 'readTerminalTail').mockResolvedValue(output);
    const send = vi.spyOn(service, 'replyTerminal');
    find('.terminal-action-btn').click();
    await render();
    enter('.drawer-term-input', '未发送');
    key(window, 'f', { ctrlKey: true });
    await render();
    const field = find('.terminal-find-input');
    enter('.terminal-find-input', '[a.b]');
    await render();
    expect(find('.terminal-output').textContent).toBe(output);
    expect(find('.terminal-output script')).toBeNull();
    expect(find('.terminal-output mark').textContent).toBe('[A.b]');
    key(field, 'Enter', { shiftKey: true });
    await render();
    expect(find('.terminal-output mark').textContent).toBe('[a.B]');
    expect(find('.terminal-find-count').textContent).toContain('2 / 2');
    key(field, 'Enter');
    await render();
    expect(find('.terminal-find-count').textContent).toContain('1 / 2');
    enter('.terminal-find-input', '[]');
    await render();
    expect(find('.terminal-find-count').textContent).toContain('无匹配');
    key(field, 'Escape');
    await render();
    expect(find('.terminal-find')).toBeNull();
    expect(find('.drawer-term-input').value).toBe('未发送');
    expect(send).not.toHaveBeenCalled();
    key(window, 'Escape');
    await render();
    expect(find('.terminal-drawer')).toBeNull();
  });

  it('clears a combined run search and status filter, then locates a task from the ledger', async () => {
    const { key, service, host, find, enter, render } = await setup();
    const first = service.executionRecords()[0];
    service.overview.update(o => ({ ...o, executionRecords: [
      { ...first, id: 'one', taskTitle: 'alpha', missionId: 'm-demo', status: 'completed', escalated: false },
      { ...first, id: 'two', taskTitle: 'beta', missionId: 'm-demo', status: 'failed', escalated: true },
    ] }));
    key(window, '6', { altKey: true });
    await render();
    find('.ledger-filters .filter-pill:nth-child(2)').click();
    await render();
    expect(host.querySelectorAll('.ledger-table tbody tr')).toHaveLength(1);
    expect(find('.ledger-task-title').textContent).toContain('beta');
    enter('fleet-search input', 'alpha');
    await render();
    expect(find('.panel-empty').textContent).toContain('没有匹配的执行记录');
    find('.panel-empty button').click();
    await render();
    expect(host.querySelectorAll('.ledger-table tbody tr')).toHaveLength(2);
    find('button.ledger-task-title').click();
    await render();
    expect(find('#mission-m-demo')).toBeTruthy();
  });

  it('opens the exact set behind each header counter even with previous searches and a disconnected worker', async () => {
    const { service, host, find, enter, key, render } = await setup();
    service.overview.update(s => ({
      ...s, nodes: s.nodes.map(n => n.id === 'node-mac' ? { ...n, status: 'offline' } : n),
      slots: s.slots.map((slot, index) => index === 0 ? { ...slot, health: 'auth_expired' } : slot),
      attention: [{
        id: 'a', nodeId: 'node-local', nodeName: 'Local', workspaceId: 'ws-termexo',
        terminalId: 'term-1', missionTaskId: null, title: 'Review', detail: '', kind: 'waiting_input',
        detectedAtMs: Date.now(),
      }],
    }));
    await render();
    expect(find('.dock-metric:nth-child(2) strong').textContent).toBe('0/4');
    key(window, '5', { altKey: true });
    await render();
    enter('fleet-search input', 'unmatched');
    await render();
    find('.dock-metric').click();
    await render();
    expect(host.querySelectorAll('.node-tile')).toHaveLength(2);
    find('[data-id="node-local"] .node-advice button').click();
    await render();
    enter('fleet-search input', 'unmatched');
    await render();
    find('.dock-metric.account-count').click();
    await render();
    expect(find('[aria-label="按节点筛选账号"]').value).toBe('all');
    expect(find('.available-toggle').getAttribute('aria-pressed')).toBe('true');
    expect(find('.issue-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(host.querySelectorAll('.slot-card')).toHaveLength(1);
    expect(find('.health-pill').textContent?.trim()).toBe('可用');
    find('.issue-toggle').click();
    await render();
    expect(find('.available-toggle').getAttribute('aria-pressed')).toBe('false');
    expect(find('.health-pill').textContent?.trim()).toBe('需重登');
    key(window, '3', { altKey: true });
    await render();
    enter('fleet-search input', 'unmatched');
    await render();
    expect(find('.inbox-card')).toBeNull();
    find('.attention-chip').click();
    await render();
    expect(find('.inbox-card').textContent).toContain('Review');
  });

  it('pins the first connection for an existing draft even when a new node appears first on refresh', async () => {
    const { service, find, enter, render } = await setup();
    const demo = service.overview();
    service.overview.set({ ...demo, nodes: [], tasks: [], missions: [], snapshots: {}, slots: [] });
    await render();
    find('.welcome-actions .btn-ghost').click();
    await render();
    enter('.prompt-goal-input', '连接前写好的任务');
    find('.header-connect').click();
    await render();
    enter('#node-address', 'http://127.0.0.1:8761/mcp');
    enter('#node-name', 'First');
    find('.modal-footer .btn-primary').click();
    await render();
    const first = service.nodes()[0];
    expect(first?.name).toBe('First');
    service.overview.update(s => ({
      ...s, nodes: [...demo.nodes, first], snapshots: { ...demo.snapshots, ...s.snapshots }, slots: demo.slots,
    }));
    await render();
    expect(find('[aria-label="默认 Termexo 节点"]').value).toBe(first.id);
    expect(find('.prompt-goal-input').value).toBe('连接前写好的任务');
  });

  it('releases only the cancelled worker’s capacity in the multi-node preview', async () => {
    const { service, find, enter, render } = await setup();
    service.overview.update(s => {
      const state = structuredClone(s);
      state.snapshots['node-mac'].workspaces[0].name = 'Termexo';
      return state;
    });
    find('.wf-seg-btn:nth-child(2)').click();
    enter('.prompt-goal-input', '核对并发状态');
    await render();
    find('.add-participant').click();
    await render();
    find('.launch-btn').click();
    await render();
    expect(find('.dock-metric:nth-child(2) strong').textContent).toBe('3/7');
    const group = service.missions().find(m => m.workflowTemplate === 'multi_node')!;
    const local = service.tasks().find(t => t.missionId === group.id && t.assignedNodeId === 'node-local')!;
    await service.cancelTask(local.id);
    await render();
    expect(find('.dock-metric:nth-child(2) strong').textContent).toBe('2/7');
    expect(service.slots().find(s => s.id === local.assignedSlotId)?.activeCount).toBe(0);
    expect(service.slots().find(s => s.nodeId === 'node-mac')?.activeCount).toBe(2);
  });
});
