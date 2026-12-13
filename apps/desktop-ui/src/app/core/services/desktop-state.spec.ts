import { invoke } from '@tauri-apps/api/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetBackendService } from './fleet-backend.service';
import { estimateTier, rankSlots } from './route-preview';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Desktop state', () => {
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
});
