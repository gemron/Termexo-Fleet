import { Injectable, computed, signal } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

import { estimateTier, rankSlots } from './route-preview';
import type {
  AccountModelSlot,
  CreateMissionInput,
  DifficultyTier,
  FleetNode,
  FleetStateOverview,
  Mission,
  MissionTask,
  NodeProbeResult,
  NotificationSettings,
  UpsertNodeInput,
} from '../models/fleet.models';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export interface DagStageColumn {
  stage: number;
  tasks: MissionTask[];
}

/** Groups a mission's tasks into topological DAG stage columns (Stage 0, Stage 1, ...). */
export function computeDagStages(tasks: readonly MissionTask[]): DagStageColumn[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, number>();

  const depthOf = (id: string, visiting: Set<string>): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const task = byId.get(id);
    let stage = 0;
    if (task && task.dependsOn.length > 0) {
      stage = Math.max(...task.dependsOn.map((dep) => depthOf(dep, visiting) + 1));
    } else if (task && task.depth > 0) {
      stage = task.depth;
    }
    visiting.delete(id);
    memo.set(id, stage);
    return stage;
  };

  const buckets = new Map<number, MissionTask[]>();
  for (const task of tasks) {
    const stage = depthOf(task.id, new Set());
    const list = buckets.get(stage) ?? [];
    list.push(task);
    buckets.set(stage, list);
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stage, stageTasks]) => ({ stage, tasks: stageTasks }));
}

const PREVIEW_OVERVIEW: FleetStateOverview = {
  nodes: [
    {
      id: 'node-local',
      name: 'Windows 主力机 (Local)',
      transportType: 'local',
      endpoint: 'http://127.0.0.1:7421/mcp',
      status: 'online',
      tags: ['windows', 'local', 'gpu'],
      maxConcurrency: 4,
      lastHeartbeatMs: Date.now(),
      lastError: null,
    },
    {
      id: 'node-mac',
      name: 'Mac Studio 构建机 (LAN)',
      transportType: 'lan',
      endpoint: 'https://192.168.1.50:7421/mcp',
      status: 'online',
      tags: ['macos', 'ios', 'arm64'],
      maxConcurrency: 3,
      lastHeartbeatMs: Date.now(),
      lastError: null,
    },
  ],
  snapshots: {
    'node-local': {
      nodeId: 'node-local',
      workspaces: [
        {
          id: 'ws-termexo',
          name: 'Termexo',
          projectPath: 'D:/devlop/Termexo',
          terminalIds: ['term-1'],
        },
      ],
      terminals: [
        {
          id: 'term-1',
          workspaceId: 'ws-termexo',
          name: 'Claude · Planner',
          agentType: 'claude',
          model: 'claude-opus-4-6',
          status: 'COMPLETED',
          live: true,
          accountProfileId: 'acc-claude-pro',
        },
      ],
      settings: {
        modelProfiles: [
          {
            id: 'prof-anthropic',
            name: 'Anthropic Official',
            provider: 'Anthropic',
            isDefault: true,
            hasCredential: true,
            claudeEnabled: true,
            claudeModel: 'claude-opus-4-6',
            codexEnabled: false,
            codexModel: '',
          },
          {
            id: 'prof-openai',
            name: 'OpenAI Codex',
            provider: 'OpenAI',
            isDefault: true,
            hasCredential: true,
            claudeEnabled: false,
            claudeModel: '',
            codexEnabled: true,
            codexModel: 'gpt-5.4',
          },
        ],
        accountProfiles: [
          {
            id: 'acc-claude-pro',
            name: 'Claude Max #1',
            agentType: 'claude',
            authenticated: true,
            isDefault: true,
            isSystem: false,
          },
          {
            id: 'acc-codex-1',
            name: 'Codex Team #1',
            agentType: 'codex',
            authenticated: true,
            isDefault: true,
            isSystem: false,
          },
        ],
        mcpProfiles: [{ id: 'mcp-fleet', name: 'Termexo Fleet' }],
      },
      syncedAtMs: Date.now(),
    },
    'node-mac': {
      nodeId: 'node-mac',
      workspaces: [
        {
          id: 'ws-termexo-mac',
          name: 'Termexo (macOS)',
          projectPath: '/Users/dev/Termexo',
          terminalIds: ['term-2'],
        },
      ],
      terminals: [{
        id: 'term-2',
        workspaceId: 'ws-termexo-mac',
        name: 'Codex · macOS 回归验证',
        agentType: 'codex',
        model: 'gpt-5.4',
        status: 'RUNNING',
        live: true,
        accountProfileId: 'acc-codex-1',
      }],
      settings: { modelProfiles: [], accountProfiles: [], mcpProfiles: [] },
      syncedAtMs: Date.now(),
    },
  },
  slots: [
    {
      id: 'node-local:opencode:fast',
      nodeId: 'node-local',
      label: 'DeepSeek Flash · L1 快速档',
      agentType: 'opencode',
      accountProfileId: 'acc-oc-1',
      modelProfileId: null,
      modelName: 'deepseek-v4-flash',
      modelFamily: 'deepseek',
      supportedTiers: ['L1', 'L2'],
      costTier: 1,
      qualityTier: 2,
      maxConcurrency: 4,
      activeCount: 0,
      priority: 15,
      health: 'healthy',
      cooldownUntilMs: null,
    },
    {
      id: 'node-local:claude:prof-anthropic:acc-claude-pro',
      nodeId: 'node-local',
      label: 'Anthropic Official · Claude Max #1',
      agentType: 'claude',
      accountProfileId: 'acc-claude-pro',
      modelProfileId: 'prof-anthropic',
      modelName: 'claude-opus-4-6',
      modelFamily: 'anthropic',
      supportedTiers: ['L3', 'L4'],
      costTier: 5,
      qualityTier: 5,
      maxConcurrency: 2,
      activeCount: 0,
      priority: 20,
      health: 'healthy',
      cooldownUntilMs: null,
    },
    {
      id: 'node-mac:codex:prof-openai:acc-codex-1',
      nodeId: 'node-mac',
      label: 'Mac Studio · Codex Team #1',
      agentType: 'codex',
      accountProfileId: 'acc-codex-1',
      modelProfileId: 'prof-openai',
      modelName: 'gpt-5.4',
      modelFamily: 'openai',
      supportedTiers: ['L2', 'L3', 'L4'],
      costTier: 4,
      qualityTier: 5,
      maxConcurrency: 2,
      activeCount: 0,
      priority: 18,
      health: 'healthy',
      cooldownUntilMs: null,
    },
  ],
  missions: [
    {
      id: 'm-demo',
      title: '重构支付调度并做跨机测试与异构审查',
      goalPrompt: '实现并发安全调度、在 macOS 节点验证构建，最后由异构模型进行 L4 安全审查。',
      nodeId: 'node-local',
      workspaceId: 'ws-termexo',
      projectId: 'proj-default',
      routingMode: 'balanced',
      workflowTemplate: 'implement_verify_review',
      requiredNodeTags: [],
      guardrails: {
        maxDepth: 2,
        maxConcurrency: 4,
        maxSubagents: 12,
        isolateWorktreeByDefault: true,
      },
      fleetMcpProfileId: 'mcp-fleet',
      status: 'running',
      createdAtMs: Date.now() - 60000,
      updatedAtMs: Date.now(),
    },
  ],
  tasks: [
    {
      id: 't-impl',
      missionId: 'm-demo',
      parentTaskId: null,
      depth: 0,
      dependsOn: [],
      requiredNodeTags: ['windows'],
      role: 'worker',
      executionMode: 'task',
      preferredTerminalId: null,
      title: '[1/3 实现] 重构并发调度核心',
      description: '完成并发调度与锁顺序优化',
      acceptanceCriteria: 'Rust 单测通过',
      difficulty: 'L3',
      autoDifficulty: false,
      preferredAgent: 'claude',
      excludeModelFamily: null,
      assignedNodeId: 'node-local',
      assignedSlotId: 'node-local:claude:prof-anthropic:acc-claude-pro',
      assignedAgentType: 'claude',
      assignedModelName: 'claude-opus-4-6',
      assignedAccountProfileId: 'acc-claude-pro',
      routingReason: 'tier=L3 · mode=balanced · node=node-local · tags=[windows]',
      termexoTaskId: 'tx-1',
      termexoTerminalId: 'term-1',
      worktreePath: null,
      worktreeBranch: null,
      status: 'completed',
      retryCount: 0,
      maxRetries: 2,
      resultSummary: '已完成调度器重构并通过 24 项并发单测。',
      diffStat: '4 files changed, 182 insertions(+), 29 deletions(-)',
      lastError: null,
      parentToken: 'pt_demo_impl',
      createdAtMs: Date.now() - 60000,
      updatedAtMs: Date.now() - 30000,
    },
    {
      id: 't-sub-audit',
      missionId: 'm-demo',
      parentTaskId: 't-impl',
      depth: 1,
      dependsOn: [],
      requiredNodeTags: ['windows'],
      role: 'worker',
      executionMode: 'task',
      preferredTerminalId: null,
      title: '子 Agent · 扫描历史锁竞争热点与边界单测',
      description: '由主 Agent 通过 fleet_spawn_subagent 自动派生，在独立 Worktree 中扫描锁路径',
      acceptanceCriteria: '输出锁竞争报告与测试补丁',
      difficulty: 'L1',
      autoDifficulty: false,
      preferredAgent: 'opencode',
      excludeModelFamily: null,
      assignedNodeId: 'node-local',
      assignedSlotId: 'node-local:opencode:fast',
      assignedAgentType: 'opencode',
      assignedModelName: 'deepseek-v4-flash',
      assignedAccountProfileId: 'acc-oc-1',
      routingReason: 'tier=L1 · mode=balanced · subagent depth=1 · isolated worktree',
      termexoTaskId: 'tx-sub-1',
      termexoTerminalId: 'term-sub-1',
      worktreePath: 'D:/devlop/.termexo-fleet-worktrees/Termexo-t-sub-audit',
      worktreeBranch: 'fleet/t-sub-audit',
      status: 'completed',
      retryCount: 0,
      maxRetries: 2,
      resultSummary: '已定位 2 处嵌套读写锁热点并补齐 6 条并发边界用例。',
      diffStat: '2 files changed, 64 insertions(+)',
      lastError: null,
      parentToken: 'pt_demo_sub1',
      createdAtMs: Date.now() - 52000,
      updatedAtMs: Date.now() - 36000,
    },
    {
      id: 't-verify',
      missionId: 'm-demo',
      parentTaskId: null,
      depth: 0,
      dependsOn: ['t-impl'],
      requiredNodeTags: ['macos'],
      role: 'worker',
      executionMode: 'task',
      preferredTerminalId: null,
      title: '[2/3 测试验证] macOS 节点回归验证',
      description: '在 Mac Studio 节点验证编译与集成测试',
      acceptanceCriteria: 'cargo test 全绿',
      difficulty: 'L2',
      autoDifficulty: false,
      preferredAgent: null,
      excludeModelFamily: null,
      assignedNodeId: 'node-mac',
      assignedSlotId: 'node-mac:codex:prof-openai:acc-codex-1',
      assignedAgentType: 'codex',
      assignedModelName: 'gpt-5.4',
      assignedAccountProfileId: 'acc-codex-1',
      routingReason: 'tier=L2 · mode=balanced · node=node-mac · tags=[macos]',
      termexoTaskId: 'tx-2',
      termexoTerminalId: 'term-2',
      worktreePath: '/Users/dev/.termexo-fleet-worktrees/Termexo-t-verify',
      worktreeBranch: 'fleet/t-verify',
      status: 'running',
      retryCount: 0,
      maxRetries: 2,
      resultSummary: null,
      diffStat: null,
      lastError: null,
      parentToken: 'pt_demo_verify',
      createdAtMs: Date.now() - 25000,
      updatedAtMs: Date.now(),
    },
    {
      id: 't-review',
      missionId: 'm-demo',
      parentTaskId: null,
      depth: 0,
      dependsOn: ['t-impl', 't-verify'],
      requiredNodeTags: [],
      role: 'reviewer',
      executionMode: 'task',
      preferredTerminalId: null,
      title: '[3/3 L4 异构审查] 安全与死锁交叉审计',
      description: '自动排除上游 Anthropic 家族，由 Codex 独立复核',
      acceptanceCriteria: '无竞态或权限漏洞',
      difficulty: 'L4',
      autoDifficulty: false,
      preferredAgent: null,
      excludeModelFamily: 'anthropic',
      assignedNodeId: null,
      assignedSlotId: null,
      assignedAgentType: null,
      assignedModelName: null,
      assignedAccountProfileId: null,
      routingReason: null,
      termexoTaskId: null,
      termexoTerminalId: null,
      worktreePath: null,
      worktreeBranch: null,
      status: 'pending',
      retryCount: 0,
      maxRetries: 2,
      resultSummary: null,
      diffStat: null,
      lastError: null,
      parentToken: 'pt_demo_review',
      createdAtMs: Date.now() - 20000,
      updatedAtMs: Date.now(),
    },
  ],
  attention: [],
  executionRecords: [
    {
      id: 'rec-preview-1',
      missionId: 'm-demo',
      taskId: 't-l1-demo',
      taskTitle: '整理 README 与路由配置注释',
      nodeId: 'node-local',
      slotId: 'node-local:opencode:fast',
      agentType: 'opencode',
      modelName: 'deepseek-v4-flash',
      difficulty: 'L1',
      status: 'completed',
      startedAtMs: Date.now() - 480000,
      finishedAtMs: Date.now() - 472000,
      durationMs: 8000,
      retryCount: 0,
      escalated: false,
      estimatedCostUnits: 1,
    },
    {
      id: 'rec-preview-2',
      missionId: 'm-demo',
      taskId: 't-l2-demo',
      taskTitle: '补齐支付模块单元测试用例',
      nodeId: 'node-mac',
      slotId: 'node-mac:codex:prof-openai:acc-codex-1',
      agentType: 'codex',
      modelName: 'gpt-5.4',
      difficulty: 'L2',
      status: 'completed',
      startedAtMs: Date.now() - 320000,
      finishedAtMs: Date.now() - 294000,
      durationMs: 26000,
      retryCount: 1,
      escalated: true,
      estimatedCostUnits: 3,
    },
    {
      id: 'rec-preview-3',
      missionId: 'm-demo',
      taskId: 't-impl',
      taskTitle: '[1/3 实现] 重构并发调度核心',
      nodeId: 'node-local',
      slotId: 'node-local:claude:prof-anthropic:acc-claude-pro',
      agentType: 'claude',
      modelName: 'claude-opus-4-6',
      difficulty: 'L3',
      status: 'completed',
      startedAtMs: Date.now() - 95000,
      finishedAtMs: Date.now() - 55000,
      durationMs: 40000,
      retryCount: 0,
      escalated: false,
      estimatedCostUnits: 8,
    },
  ],
  analytics: {
    totalRuns: 3,
    completedRuns: 3,
    failedRuns: 0,
    successRatePercent: 100,
    avgDurationMs: 24666,
    escalatedRuns: 1,
    totalCostUnits: 12,
    baselineL3CostUnits: 24,
    estimatedSavingsPercent: 50,
    byTier: [
      { key: 'L1', total: 1, completed: 1, failed: 0, avgDurationMs: 8000, costUnits: 1 },
      { key: 'L2', total: 1, completed: 1, failed: 0, avgDurationMs: 26000, costUnits: 3 },
      { key: 'L3', total: 1, completed: 1, failed: 0, avgDurationMs: 40000, costUnits: 8 },
    ],
    byModel: [
      { key: 'deepseek-v4-flash', total: 1, completed: 1, failed: 0, avgDurationMs: 8000, costUnits: 1 },
      { key: 'gpt-5.4', total: 1, completed: 1, failed: 0, avgDurationMs: 26000, costUnits: 3 },
      { key: 'claude-opus-4-6', total: 1, completed: 1, failed: 0, avgDurationMs: 40000, costUnits: 8 },
    ],
    byNode: [
      { key: 'node-local', total: 2, completed: 2, failed: 0, avgDurationMs: 24000, costUnits: 9 },
      { key: 'node-mac', total: 1, completed: 1, failed: 0, avgDurationMs: 26000, costUnits: 3 },
    ],
  },
  notificationSettings: {
    webhookEnabled: false,
    webhookUrl: '',
    wechatViaTermexo: false,
    notifyOnCompleted: true,
    notifyOnFailed: true,
    notifyOnApproval: true,
    notifyOnSlotUnhealthy: true,
  },
  mcpServerRunning: true,
  mcpServerUrl: 'http://127.0.0.1:7425/mcp',
  mcpRemoteUrl: null,
  mcpServerToken: 'tf_preview_token',
};

// Mirror the runtime's per-slot load when working with in-memory preview data.
function withPreviewLoad(state: FleetStateOverview): FleetStateOverview {
  const active = new Map<string, number>();
  for (const task of state.tasks) {
    const slot = task.assignedSlotId;
    if (slot && ['running', 'queued', 'waiting_input', 'waiting_approval'].includes(task.status)) {
      active.set(slot, (active.get(slot) ?? 0) + 1);
    }
  }
  return { ...state, slots: state.slots.map(slot => ({ ...slot, activeCount: active.get(slot.id) ?? 0 })) };
}

function initialOverview(desktop: boolean): FleetStateOverview {
  if (!desktop) return withPreviewLoad(structuredClone(PREVIEW_OVERVIEW));
  return {
    nodes: [], snapshots: {}, slots: [], missions: [], tasks: [], attention: [], executionRecords: [],
    notificationSettings: { ...PREVIEW_OVERVIEW.notificationSettings },
    analytics: {
      totalRuns: 0, completedRuns: 0, failedRuns: 0, successRatePercent: 0, avgDurationMs: 0,
      escalatedRuns: 0, totalCostUnits: 0, baselineL3CostUnits: 0, estimatedSavingsPercent: 0,
      byTier: [], byModel: [], byNode: [],
    },
    mcpServerRunning: false, mcpServerUrl: '', mcpRemoteUrl: null, mcpServerToken: '',
  };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

@Injectable({ providedIn: 'root' })
export class FleetBackendService {
  readonly desktop = isTauriRuntime();
  readonly overview = signal(initialOverview(this.desktop));
  readonly ready = signal(!this.desktop);
  readonly syncError = signal<string | null>(null);
  private refreshSequence = 0;
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  readonly nodes = computed(() => this.overview().nodes);
  readonly snapshots = computed(() => this.overview().snapshots);
  readonly slots = computed(() => this.overview().slots);
  readonly missions = computed(() => this.overview().missions);
  readonly tasks = computed(() => this.overview().tasks);
  readonly attention = computed(() => this.overview().attention);
  readonly executionRecords = computed(() => this.overview().executionRecords);
  readonly analytics = computed(() => this.overview().analytics);
  readonly notificationSettings = computed(() => this.overview().notificationSettings);

  private unlisten?: UnlistenFn;
  private disposed = false;

  async initialize(): Promise<void> {
    if (!this.desktop) return;
    this.disposed = false;
    await this.refresh();
    if (!this.disposed && !this.unlisten) {
      try {
        const unlisten = await listen('fleet-state-changed', () => void this.refresh());
        if (this.disposed) unlisten();
        else this.unlisten = unlisten;
      } catch (err) {
        this.error.set('无法监听舰队变化，请手动同步。' + errorText(err));
      }
    }
  }

  destroy(): void {
    this.disposed = true;
    this.refreshSequence++;
    this.unlisten?.();
    this.unlisten = undefined;
  }

  async refresh(): Promise<void> {
    if (!this.desktop) return;
    const sequence = ++this.refreshSequence;
    try {
      const state = await invoke<FleetStateOverview>('get_fleet_overview');
      if (sequence !== this.refreshSequence) return;
      this.overview.set(state);
      this.syncError.set(null);
      this.ready.set(true);
    } catch (err) {
      if (sequence === this.refreshSequence) this.syncError.set(errorText(err));
    }
  }

  async syncAll(): Promise<void> {
    this.busy.set(true);
    try {
      if (this.desktop) {
        await invoke('sync_all_fleet_nodes');
        await this.refresh();
        if (this.syncError()) throw new Error(this.syncError()!);
      } else {
        this.overview.update(state => ({
          ...state, nodes: state.nodes.map(node => ({ ...node, lastHeartbeatMs: Date.now() })),
        }));
      }
    } finally {
      this.busy.set(false);
    }
  }

  async upsertNode(input: UpsertNodeInput): Promise<FleetNode> {
    this.busy.set(true);
    try {
      if (!this.desktop) {
        const node: FleetNode = {
          id: input.id ?? `node-${Date.now().toString(36)}`,
          name: input.name,
          transportType: input.transportType,
          endpoint: input.endpoint,
          allowInsecureTls: Boolean(input.allowInsecureTls),
          status: 'online',
          tags: input.tags,
          maxConcurrency: input.maxConcurrency,
          lastHeartbeatMs: Date.now(),
          lastError: null,
        };
        this.overview.update((state) => ({
          ...state,
          nodes: state.nodes.some(n => n.id === node.id)
            ? state.nodes.map(n => n.id === node.id ? node : n) : [...state.nodes, node],
          snapshots: {
            ...state.snapshots,
            [node.id]: state.snapshots[node.id] ?? {
              nodeId: node.id, syncedAtMs: Date.now(), terminals: [],
              workspaces: [{ id: 'preview-' + node.id, name: 'Termexo', projectPath: '', terminalIds: [] }],
              settings: { modelProfiles: [], accountProfiles: [], mcpProfiles: [] },
            },
          },
        }));
        return node;
      }
      const saved = await invoke<FleetNode>('upsert_fleet_node', { input });
      await this.refresh();
      return saved;
    } finally {
      this.busy.set(false);
    }
  }

  async removeNode(nodeId: string): Promise<void> {
    if (!this.desktop) {
      this.overview.update((state) => ({
        ...state,
        nodes: state.nodes.filter((n) => n.id !== nodeId),
        snapshots: Object.fromEntries(Object.entries(state.snapshots).filter(([id]) => id !== nodeId)),
        attention: state.attention.filter(item => item.nodeId !== nodeId),
        slots: state.slots.filter((s) => s.nodeId !== nodeId),
      }));
      return;
    }
    this.busy.set(true);
    try {
      await invoke('remove_fleet_node', { nodeId });
      await this.refresh();
    } finally {
      this.busy.set(false);
    }
  }

  async syncNode(nodeId: string): Promise<void> {
    this.busy.set(true);
    try {
      if (this.desktop) {
        try {
          await invoke('sync_fleet_node', { nodeId });
        } finally {
          await this.refresh();
        }
      } else {
        this.overview.update(state => ({
          ...state, nodes: state.nodes.map(n => n.id === nodeId ? { ...n, lastHeartbeatMs: Date.now() } : n),
        }));
      }
    } finally {
      this.busy.set(false);
    }
  }

  async saveSlot(slot: AccountModelSlot): Promise<void> {
    if (!this.desktop) {
      this.overview.update((state) => ({
        ...state,
        slots: state.slots.map((s) => (s.id === slot.id ? slot : s)),
      }));
      return;
    }
    await invoke('save_account_slot', { slot });
    await this.refresh();
  }

  async toggleSlotTier(slot: AccountModelSlot, tier: DifficultyTier): Promise<void> {
    const exists = slot.supportedTiers.includes(tier);
    const nextTiers = exists
      ? slot.supportedTiers.filter((item) => item !== tier)
      : ([...slot.supportedTiers, tier] as DifficultyTier[]);
    await this.saveSlot({ ...slot, supportedTiers: nextTiers });
  }

  async resetSlotHealth(slotId: string): Promise<void> {
    if (!this.desktop) {
      this.overview.update((state) => ({
        ...state,
        slots: state.slots.map((s) =>
          s.id === slotId ? { ...s, health: 'healthy', cooldownUntilMs: null } : s,
        ),
      }));
      return;
    }
    await invoke('reset_account_slot_health', { slotId });
    await this.refresh();
  }

  async createMission(
    input: CreateMissionInput, onGroupSaved?: (missionId: string) => void,
  ): Promise<[Mission, MissionTask]> {
    this.busy.set(true);
    try {
      if (!this.desktop) {
        const now = Date.now();
        const missionId = `m-${now.toString(36)}`;
        const mission: Mission = {
          id: missionId,
          title: input.title,
          goalPrompt: input.goalPrompt,
          nodeId: input.nodeId,
          workspaceId: input.workspaceId,
          workspaceName: this.snapshots()[input.nodeId]?.workspaces.find(w => w.id === input.workspaceId)?.name,
          projectId: input.projectId,
          routingMode: input.routingMode,
          workflowTemplate: input.workflowTemplate,
          collaborationTargets: input.collaborationTargets,
          requiredNodeTags: input.requiredNodeTags,
          guardrails: input.guardrails,
          fleetMcpProfileId: input.fleetMcpProfileId,
          status: input.autoDispatch ? 'running' : 'draft',
          createdAtMs: now,
          updatedAtMs: now,
        };
        const firstTier = input.workflowTemplate === 'planner_dag' ? 'L3'
          : input.difficulty ?? estimateTier(input.title, input.goalPrompt);
        const slot = rankSlots(this.overview(), firstTier, input.routingMode, input)[0];
        if (input.autoDispatch && !slot) {
          throw new Error('没有匹配的模拟槽位，请检查执行轨道、账号和节点标签');
        }
        const mkTask = (
          suffix: string,
          title: string,
          role: MissionTask['role'],
          difficulty: DifficultyTier,
          dependsOn: string[],
          running: boolean,
        ): MissionTask => ({
          id: `t-${now.toString(36)}-${suffix}`,
          missionId,
          parentTaskId: null,
          depth: 0,
          dependsOn,
          requiredNodeTags: input.requiredNodeTags,
          role,
          executionMode: input.executionMode,
          preferredTerminalId: input.preferredTerminalId,
          title,
          description: input.goalPrompt,
          acceptanceCriteria: '',
          difficulty,
          autoDifficulty: input.difficulty === null,
          preferredAgent: input.preferredAgent,
          excludeModelFamily: role === 'reviewer' ? 'anthropic' : null,
          assignedNodeId: running ? slot?.nodeId ?? input.nodeId : null,
          assignedSlotId: running ? (slot?.id ?? null) : null,
          assignedAgentType: running ? slot.agentType : null,
          assignedModelName: running ? slot.modelName : null,
          assignedAccountProfileId: running ? (slot?.accountProfileId ?? null) : null,
          routingReason: running ? `tier=${difficulty} · mode=${input.routingMode}` : null,
          termexoTaskId: null,
          termexoTerminalId: null,
          worktreePath: null,
          worktreeBranch: null,
          status: running ? 'running' : 'pending',
          retryCount: 0,
          maxRetries: 2,
          resultSummary: null,
          diffStat: null,
          lastError: null,
          parentToken: `pt_${now.toString(36)}_${suffix}`,
          createdAtMs: now,
          updatedAtMs: now,
        });

        let createdTasks: MissionTask[];
        if (input.workflowTemplate === 'multi_node') {
          const targets = input.collaborationTargets ?? [];
          if (new Set(targets.map(t => t.nodeId)).size !== targets.length || targets.length < 2) {
            throw new Error('请选择至少两台不同的机器');
          }
          createdTasks = targets.map((target, i) => {
            const node = this.nodes().find(node => node.id === target.nodeId);
            const ws = this.snapshots()[target.nodeId]?.workspaces.find(w => w.id === target.workspaceId);
            const chosen = rankSlots(this.overview(), firstTier, input.routingMode, {
              ...input, nodeId: target.nodeId, workspaceId: target.workspaceId, pinNode: true,
            })[0];
            if (!node || !ws || ws.projectPath !== target.projectPath || ws.name !== target.workspaceName || !chosen) {
              throw new Error('目标机器或工作区已变化，请核对分工');
            }
            return {
              ...mkTask(String(i), '[' + node.name + '] ' + input.title, 'worker', firstTier, [], input.autoDispatch),
              description: [input.goalPrompt, target.instruction].filter(Boolean).join('\n\n'),
              assignedNodeId: node.id, assignedWorkspaceId: ws.id,
              assignedSlotId: chosen.id, assignedAgentType: chosen.agentType,
              assignedModelName: chosen.modelName, assignedAccountProfileId: chosen.accountProfileId,
              maxRetries: 0,
            };
          });
        } else if (input.workflowTemplate === 'implement_verify_review') {
          const t1 = mkTask(
            '1',
            `[1/3 实现] ${input.title}`,
            'worker',
            firstTier,
            [],
            input.autoDispatch,
          );
          const t2 = mkTask('2', `[2/3 测试验证] ${input.title}`, 'worker', 'L2', [t1.id], false);
          const t3 = mkTask(
            '3',
            `[3/3 L4 异构审查] ${input.title}`,
            'reviewer',
            'L4',
            [t1.id, t2.id],
            false,
          );
          createdTasks = [t1, t2, t3];
        } else if (input.workflowTemplate === 'planner_dag') {
          createdTasks = [
            mkTask('plan', `[Planner] ${input.title}`, 'planner', 'L3', [], input.autoDispatch),
          ];
        } else {
          createdTasks = [
            mkTask('root', input.title, 'worker', firstTier, [], input.autoDispatch),
          ];
        }

        this.overview.update((state) => withPreviewLoad({
          ...state,
          missions: [mission, ...state.missions],
          tasks: [...state.tasks, ...createdTasks],
        }));
        return [mission, createdTasks[0]];
      }
      // Keep the persisted ID even if starting the remote worker fails. A retry must
      // operate on this task, never create a second mission for the same submission.
      const [mission, first] = await invoke<[Mission, MissionTask]>('create_mission', {
        input: { ...input, autoDispatch: false },
      });
      let task = first;
      if (input.autoDispatch) {
        try {
          if (input.workflowTemplate === 'multi_node') {
            // Show the saved assignments before a slower worker acknowledges
            // startup. Reading local state here does not start another node sync.
            await this.refresh();
            onGroupSaved?.(mission.id);
            const progress = setInterval(() => void this.refresh(), 1200);
            try {
              await invoke<string[]>('advance_mission_dag', { missionId: mission.id });
            } finally {
              clearInterval(progress);
            }
          } else {
            task = await invoke<MissionTask>('dispatch_mission_task', { taskId: first.id });
          }
        } catch (err) {
          task = { ...first, lastError: errorText(err) };
        }
      }
      await this.refresh();
      if (input.workflowTemplate === 'multi_node' && !task.lastError) {
        task = this.tasks().find(item => item.id === first.id) ?? first;
      }
      return [this.missions().find(m => m.id === mission.id) ?? mission, task];
    } finally {
      this.busy.set(false);
    }
  }

  private async taskAction(
    command: string, taskId: string, preview: (task: MissionTask) => MissionTask,
  ): Promise<void> {
    this.busy.set(true);
    try {
      if (this.desktop) {
        await invoke(command, { taskId });
      } else {
        const target = this.tasks().find(t => t.id === taskId);
        if (!target) throw new Error('任务已不存在');
        const updated = preview(target);
        this.overview.update(state => withPreviewLoad({
          ...state,
          missions: state.missions.map(m => m.id === target.missionId ? {
            ...m, status: updated.status === 'cancelled' && !state.tasks.some(t => t.id !== taskId
              && t.missionId === m.id && ['running', 'queued', 'waiting_input', 'waiting_approval'].includes(t.status))
              ? 'cancelled' : 'running',
          } : m),
          tasks: state.tasks.map(t => t.id === taskId ? updated : t),
        }));
      }
    } finally {
      await this.refresh();
      this.busy.set(false);
    }
  }

  dispatchTask(taskId: string): Promise<void> {
    return this.taskAction('dispatch_mission_task', taskId, t => ({ ...t, status: 'running', lastError: null }));
  }

  retryTaskWithEscalation(taskId: string): Promise<void> {
    return this.taskAction('retry_task_with_escalation', taskId, t => ({
      ...t, difficulty: t.difficulty === 'L1' ? 'L2' : t.difficulty === 'L2' ? 'L3' : t.difficulty,
      retryCount: t.retryCount + 1, status: 'running', lastError: null,
    }));
  }

  cancelTask(taskId: string): Promise<void> {
    return this.taskAction('cancel_mission_task', taskId, t => ({ ...t, status: 'cancelled' }));
  }

  async advanceMissionDag(missionId: string): Promise<string[]> {
    if (!this.desktop) {
      const tasks = this.tasks().filter(t => t.missionId === missionId);
      const ready = tasks.filter(t => t.status === 'pending'
        && t.dependsOn.every(id => tasks.some(d => d.id === id && d.status === 'completed')));
      for (const task of ready) await this.dispatchTask(task.id);
      return ready.map(task => task.id);
    }
    this.busy.set(true);
    try {
      return await invoke<string[]>('advance_mission_dag', { missionId });
    } finally {
      await this.refresh();
      this.busy.set(false);
    }
  }

  async replyTerminal(
    nodeId: string, terminalId: string, message: string,
    approval?: { expectedOutput: string; submit: boolean },
  ): Promise<void> {
    if (!this.desktop) return;
    await invoke('reply_node_terminal', {
      nodeId, terminalId, message,
      submit: approval?.submit ?? true, expectedApproval: approval?.expectedOutput,
    });
    await this.refresh();
  }

  async readTerminalTail(nodeId: string, terminalId: string): Promise<string> {
    if (!this.desktop) {
      return `[Preview terminal ${terminalId}]\nTermexo Fleet connected and monitoring agent progress...`;
    }
    return invoke<string>('read_node_terminal_tail', { nodeId, terminalId });
  }

  async probeNode(
    endpoint: string,
    token: string,
    allowInsecureTls: boolean,
    nodeId?: string,
  ): Promise<NodeProbeResult> {
    if (!this.desktop) {
      return {
        reachable: endpoint.trim().length > 0,
        latencyMs: 14,
        workspaceCount: 2,
        terminalCount: 3,
        supportsAccountRouting: true,
        supportsMcpProfiles: true,
        error: endpoint.trim().length > 0 ? null : 'Node MCP endpoint is required',
      };
    }
    return invoke<NodeProbeResult>('probe_fleet_node', {
      endpoint,
      token,
      allowInsecureTls,
      nodeId,
    });
  }

  async saveNotificationSettings(settings: NotificationSettings): Promise<NotificationSettings> {
    this.busy.set(true);
    try {
      if (!this.desktop) {
        this.overview.update((state) => ({
          ...state,
          notificationSettings: { ...settings },
        }));
        return settings;
      }
      const saved = await invoke<NotificationSettings>('save_notification_settings', { settings });
      await this.refresh();
      return saved;
    } finally {
      this.busy.set(false);
    }
  }

  async sendTestNotification(): Promise<string> {
    this.busy.set(true);
    try {
      if (!this.desktop) {
        const cfg = this.notificationSettings();
        if (!cfg.webhookEnabled && !cfg.wechatViaTermexo) {
          throw new Error('请先启用 Webhook 或 Termexo 微信联动中的至少一项通知通道');
        }
        return '预览模式：已模拟发送测试通知';
      }
      return await invoke<string>('send_test_notification');
    } finally {
      this.busy.set(false);
    }
  }

  async saveMcpRemoteUrl(url: string): Promise<string | null> {
    const endpoint = url.trim();
    let saved: string | null = endpoint || null;
    if (this.desktop) {
      saved = await invoke<string | null>('save_fleet_mcp_remote_url', { url: endpoint });
    } else if (endpoint) {
      const parsed = new URL(endpoint);
      const host = parsed.hostname.replace(/\.$/, '');
      const local = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host)
        || ['0.0.0.0', '[::]', '[::1]'].includes(host);
      if (
        parsed.protocol !== 'https:' || local || parsed.username || parsed.password
        || parsed.search || parsed.hash
      ) {
        throw new Error('请输入有效的 HTTPS MCP 地址');
      }
      saved = parsed.href;
    }
    this.overview.update((state) => ({ ...state, mcpRemoteUrl: saved }));
    return saved;
  }

  buildTermexoMcpProfileSnippet(remote = false, maskToken = false): string {
    const state = this.overview();
    return JSON.stringify(
      {
        mcpServers: {
          'termexo-fleet': {
            type: 'http',
            url: remote ? state.mcpRemoteUrl : state.mcpServerUrl,
            headers: {
              Authorization: `Bearer ${maskToken ? '••••••••' : state.mcpServerToken}`,
            },
          },
        },
      },
      null,
      2,
    );
  }
}
