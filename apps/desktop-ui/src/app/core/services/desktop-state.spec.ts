import { invoke } from '@tauri-apps/api/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetBackendService } from './fleet-backend.service';
import { accountIssue, estimateTier, rankSlots, summarizeSlots } from './route-preview';
import { visibleTaskTree } from './task-tree';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Desktop state', () => {
  it('starts a persisted multi-node mission once, using its group ID and no single-task fallback', async () => {
    const data = new FleetBackendService().overview();
    const mission = { ...data.missions[0], workflowTemplate: 'multi_node' as const };
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const service = new FleetBackendService();
    const bridge = vi.mocked(invoke);
    const onSaved = vi.fn(() => service.missions()[0]?.id);
    bridge.mockResolvedValueOnce([mission, data.tasks[0]])
      .mockResolvedValueOnce({ ...data, missions: [mission] })
      .mockResolvedValueOnce(['a', 'b'])
      .mockResolvedValueOnce({ ...data, missions: [mission] });
    await service.createMission({
      ...mission, autoDispatch: true, preferredTerminalId: null, preferredAgent: null,
      executionMode: 'task', difficulty: null,
    }, onSaved);
    expect(onSaved).toHaveBeenCalledWith(mission.id);
    expect(onSaved).toHaveReturnedWith(mission.id);
    expect(onSaved.mock.invocationCallOrder[0]).toBeLessThan(bridge.mock.invocationCallOrder[2]);
    expect(bridge.mock.calls.map(([cmd]) => cmd)).toEqual([
      'create_mission', 'get_fleet_overview', 'advance_mission_dag', 'get_fleet_overview',
    ]);
    expect(bridge.mock.calls[2][1]).toEqual({ missionId: mission.id });
    expect(service.busy()).toBe(false);
  });
  it('starts empty, retries without demo data and actually syncs nodes before reading the overview', async () => {
    const data = new FleetBackendService().overview();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const service = new FleetBackendService();
    expect(service.ready()).toBe(false);
    expect(service.nodes()).toHaveLength(0);
    expect(service.overview().mcpServerToken).toBe('');
    const bridge = vi.mocked(invoke);
    bridge.mockRejectedValueOnce('cannot read').mockResolvedValueOnce(undefined).mockResolvedValueOnce(data);
    await service.refresh();
    expect(service.ready()).toBe(false);
    expect(service.syncError()).toBe('cannot read');
    await service.syncAll();
    expect(service.ready()).toBe(true);
    expect(service.syncError()).toBeNull();
    expect(bridge.mock.calls.map(([cmd]) => cmd)).toEqual([
      'get_fleet_overview', 'sync_all_fleet_nodes', 'get_fleet_overview',
    ]);
  });

  it('keeps the persisted ID on dispatch failure and refreshes the UI', async () => {
    const data = new FleetBackendService().overview();
    const mission = data.missions[0];
    const first = data.tasks[0];
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const service = new FleetBackendService();
    const bridge = vi.mocked(invoke);
    bridge.mockResolvedValueOnce([mission, first]).mockRejectedValueOnce('no worker').mockResolvedValueOnce(data);
    const [, task] = await service.createMission({
      ...mission, autoDispatch: true, preferredTerminalId: null, preferredAgent: null,
      executionMode: 'task', difficulty: null,
    });
    expect(task.id).toBe(first.id);
    expect(task.lastError).toBe('no worker');
    expect(bridge.mock.calls[0][1]).toMatchObject({ input: { autoDispatch: false } });
    expect(bridge.mock.calls[1]).toEqual(['dispatch_mission_task', { taskId: first.id }]);
    expect(service.missions()).toHaveLength(1);
    expect(service.busy()).toBe(false);
  });

  it('ignores a late overview and retains the last good data when refresh fails', async () => {
    const data = new FleetBackendService().overview();
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const service = new FleetBackendService();
    const bridge = vi.mocked(invoke);
    let resolve!: (value: unknown) => void;
    bridge.mockImplementationOnce(() => new Promise(done => resolve = done))
      .mockResolvedValueOnce(data).mockRejectedValueOnce('unavailable');
    const stale = service.refresh();
    await service.refresh();
    resolve({ ...data, nodes: [] });
    await stale;
    await service.refresh();
    expect(service.nodes().length).toBe(data.nodes.length);
    expect(service.syncError()).toBe('unavailable');
  });
});

describe('Routing preview', () => {
  it('uses the same length thresholds and priority as the first routing attempt', () => {
    expect(estimateTier('README', '注释')).toBe('L1');
    expect(estimateTier('README', '字'.repeat(200))).toBe('L2');
    expect(estimateTier('', '字'.repeat(601))).toBe('L3');
    expect(estimateTier('', '迁移 README')).toBe('L3');
    expect(estimateTier('', '重构后验收')).toBe('L4');
  });

  it('requires a unique cross-machine workspace, available capacity, matching agent and tags', () => {
    const data = new FleetBackendService().overview();
    const target = { ...data.missions[0], executionMode: 'task' as const, preferredAgent: 'codex' as const, requiredNodeTags: ['MACOS'] };
    expect(rankSlots(data, 'L3', 'quality', target)).toHaveLength(0);
    const remote = data.snapshots['node-mac'];
    remote.workspaces[0].name = 'termexo';
    expect(rankSlots(data, 'L3', 'quality', target)[0].nodeId).toBe('node-mac');
    expect(rankSlots(data, 'L3', 'quality', { ...target, pinNode: true })).toHaveLength(0);
    expect(rankSlots(data, 'L3', 'quality', { ...target, executionMode: 'terminal' })).toHaveLength(0);
    remote.workspaces.push({ ...remote.workspaces[0], id: 'second' });
    expect(rankSlots(data, 'L3', 'quality', target)).toHaveLength(0);
    remote.workspaces.pop();
    data.nodes[1].status = 'offline';
    expect(rankSlots(data, 'L3', 'quality', target)).toHaveLength(0);
    data.nodes[1].status = 'online';
    data.nodes[1].maxConcurrency = 1;
    data.slots[2].activeCount = 1;
    expect(rankSlots(data, 'L3', 'quality', target)).toHaveLength(0);
  });

  it('uses the same exact cooldown boundary for eligibility, preview and account diagnostics', () => {
    const data = new FleetBackendService().overview();
    const slot = { ...data.slots[0], health: 'rate_limited' as const, cooldownUntilMs: 20_000 };
    data.slots = [slot];
    expect(summarizeSlots(data, 19_999).unhealthyIds.has(slot.id)).toBe(true);
    expect(accountIssue(data.slots, null, 19_999)).toContain('限流');
    expect(rankSlots(data, 'L1', 'cost', undefined, 19_999)).toHaveLength(0);
    expect(summarizeSlots(data, 20_000).availableIds.has(slot.id)).toBe(true);
    expect(accountIssue(data.slots, null, 20_000)).toBe('');
    expect(rankSlots(data, 'L1', 'cost', undefined, 20_000)[0].id).toBe(slot.id);
    slot.activeCount = slot.maxConcurrency;
    expect(summarizeSlots(data, 20_000).unhealthyIds.size).toBe(0);
    expect(accountIssue(data.slots, null, 20_000)).toContain('并发已满');
  });
});

describe('Task tree', () => {
  it('visits folded descendants only once, retains orphans and safely breaks cycles', () => {
    const base = new FleetBackendService().overview().tasks[0];
    const task = (id: string, parentTaskId: string | null) => ({ ...base, id, parentTaskId });
    const tasks = [
      task('grandchild', 'child'), task('child', 'parent'), task('parent', null), task('orphan', 'missing'),
      task('a', 'b'), task('b', 'a'),
    ];
    const folded = visibleTaskTree(tasks, new Set(['parent']));
    expect(folded.map(row => row.task.id)).toEqual(['parent', 'orphan', 'a', 'b']);
    expect(folded[0]).toMatchObject({ collapsed: true, childCount: 1, indent: 0 });
    const rows = visibleTaskTree(tasks, new Set());
    expect(rows.map(row => row.task.id)).toEqual(['parent', 'child', 'grandchild', 'orphan', 'a', 'b']);
    expect(rows[2].indent).toBe(2);
  });
});
