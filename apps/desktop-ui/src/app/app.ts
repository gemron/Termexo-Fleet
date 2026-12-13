import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { UnlistenFn } from '@tauri-apps/api/event';

import type {
  AccountModelSlot,
  AgentType,
  AnalyticsBucket,
  AttentionItem,
  AttentionKind,
  DifficultyTier,
  ExecutionMode,
  FleetNode,
  Mission,
  MissionTask,
  NodeProbeResult,
  NotificationSettings,
  RoutingMode,
  TransportType,
  WorkflowTemplate,
} from './core/models/fleet.models';
import { FleetSearchComponent } from './shared/fleet-search.component';
import { estimateTier, rankSlots } from './core/services/route-preview';
import { computeDagStages, errorText, FleetBackendService } from './core/services/fleet-backend.service';
import { FleetIconComponent } from './shared/fleet-icon.component';

type FleetTab = 'missions' | 'tree' | 'routing' | 'inbox' | 'nodes' | 'analytics';

interface WorkflowOption {
  id: WorkflowTemplate;
  title: string;
  shortTitle: string;
  badge: string;
  flow: string[];
  desc: string;
  icon: string;
}

interface DifficultyOption {
  id: 'auto' | DifficultyTier;
  label: string;
  shortLabel: string;
  hint: string;
  tone: string;
  costHint: string;
}

interface MissionPreset {
  label: string;
  title: string;
  goal: string;
  workflow: WorkflowTemplate;
  difficulty: 'auto' | DifficultyTier;
  tierTag: string;
}

interface SimulatorPreset {
  label: string;
  tier: DifficultyTier;
  prompt: string;
}

interface TerminalDrawerState {
  nodeId: string;
  terminalId: string;
  title: string;
  model: string;
  status: string;
  branch: string | null;
  text: string;
  loading: boolean;
  updatedAtMs: number;
  error: string;
}

interface CommandAction {
  id: string;
  title: string;
  hint: string;
  group: string;
  icon: string;
  shortcut?: string;
  run: () => void;
}

function matches(query: string, ...fields: (string | null | undefined)[]): boolean {
  if (!query.trim()) return true;
  const text = fields.join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word));
}

function parseTags(raw: string): string[] {
  return [...new Set(raw.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))];
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const MISSION_PRESETS: MissionPreset[] = [
  {
    label: '修 Bug + 回归测试',
    title: '定位并修复线上报错，补齐单测',
    goal: '定位问题根因并最小化修改，补齐对应单元测试并运行全部相关测试确认通过。',
    workflow: 'implement_verify_review',
    difficulty: 'L2',
    tierTag: 'L2',
  },
  {
    label: '架构重构 + L4 审查',
    title: '重构核心并发调度并做安全交叉审查',
    goal: '重构核心模块并消除潜在死锁/竞态，随后由不同模型家族进行 L4 安全与边界审计。',
    workflow: 'implement_verify_review',
    difficulty: 'L3',
    tierTag: 'L3',
  },
  {
    label: '多机分治并行构建',
    title: 'Planner 拆解多机并行开发与验证',
    goal: '先分析代码库输出并行 DAG 计划，按标签分派到不同机器并行实现并汇总验证结果。',
    workflow: 'planner_dag',
    difficulty: 'auto',
    tierTag: 'DAG',
  },
  {
    label: '轻量文档与巡检',
    title: '快速整理 README 与代码注释',
    goal: '检查近期改动，补齐清晰的使用文档与关键接口注释，保持原有逻辑不变。',
    workflow: 'direct',
    difficulty: 'L1',
    tierTag: 'L1',
  },
];

const SIMULATOR_PRESETS: SimulatorPreset[] = [
  { label: '修文档错别字', tier: 'L1', prompt: '整理 README 文档和代码注释，顺手检查 lint 格式' },
  { label: '补齐单元测试', tier: 'L2', prompt: '给用户登录与会话续期接口补齐单元测试和边界用例' },
  { label: '重构并发调度', tier: 'L3', prompt: '重构任务队列的异步并发调度与锁顺序，优化吞吐性能' },
  { label: '安全交叉审查', tier: 'L4', prompt: '对支付核心模块进行安全审查与权限越界交叉验证' },
];

const WORKFLOW_OPTIONS: WorkflowOption[] = [
  {
    id: 'implement_verify_review',
    title: '三段式质量流水线',
    shortTitle: '三段式流水线',
    badge: '推荐',
    flow: ['实现', '测试验证', 'L4 异构审'],
    desc: '写完自动测试，最后强制用不同模型家族独立复核',
    icon: 'workflow',
  },
  {
    id: 'planner_dag',
    title: '智能规划官 DAG',
    shortTitle: '规划官 DAG',
    badge: '分治',
    flow: ['Planner 拆解', '多机并行', '汇总'],
    desc: '先在 Termexo 读代码出 DAG 计划，再自动跨机并行执行',
    icon: 'sparkles',
  },
  {
    id: 'direct',
    title: '单核蜂群自主派生',
    shortTitle: '自主蜂群',
    badge: '灵活',
    flow: ['父 Agent', '自主开子 Agent'],
    desc: '单主任务启动，由模型按需自主雇佣子 Agent 并行探索',
    icon: 'tree',
  },
];

const DIFFICULTY_OPTIONS: DifficultyOption[] = [
  { id: 'auto', label: 'Auto 智能', shortLabel: 'Auto', hint: '按语义自动评估最优档位', tone: 'auto', costHint: '自适应' },
  { id: 'L1', label: 'L1 闪电', shortLabel: 'L1', hint: '轻量快速 · 低成本槽位', tone: 'l1', costHint: '1 u' },
  { id: 'L2', label: 'L2 标准', shortLabel: 'L2', hint: '常规功能开发与单测', tone: 'l2', costHint: '3 u' },
  { id: 'L3', label: 'L3 攻坚', shortLabel: 'L3', hint: '架构重构 · 顶级推理', tone: 'l3', costHint: '8 u' },
  { id: 'L4', label: 'L4 异构审', shortLabel: 'L4', hint: '跨模型家族交叉审查', tone: 'l4', costHint: '8 u' },
];

const VIEW_META: Record<FleetTab, { title: string; subtitle: string; icon: string }> = {
  missions: {
    title: '任务指挥甲板',
    subtitle: '一句话下发任务，自动按难度路由并在真实 Termexo 终端中编排执行',
    icon: 'workflow',
  },
  tree: {
    title: '子 Agent 蜂群树',
    subtitle: '实时洞察父子派生拓扑、嵌套深度、并发预算与 Git Worktree 隔离',
    icon: 'tree',
  },
  routing: {
    title: '难度天梯与账号池',
    subtitle: '可视化 L1–L4 实时命中策略，点击槽位档位即时调整多机模型分工',
    icon: 'route',
  },
  inbox: {
    title: '全局待办收件箱',
    subtitle: '集中处理所有 Termexo 节点上的审批阻塞、输入等待与限流异常',
    icon: 'inbox',
  },
  nodes: {
    title: '多机舰队拓扑',
    subtitle: '编织本机、局域网与 Relay Termexo 算力节点，按标签亲和与余量调度',
    icon: 'radar',
  },
  analytics: {
    title: '效能账本与告警通知',
    subtitle: '量化难度路由节省的算力成本，追踪模型成功率与多通道告警推送',
    icon: 'chart',
  },
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, FleetIconComponent, FleetSearchComponent],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements OnInit, OnDestroy {
  protected readonly backend = inject(FleetBackendService);

  protected readonly terminalOutputEl = viewChild<ElementRef<HTMLPreElement>>('terminalOutputEl');

  protected readonly activeTab = signal<FleetTab>('missions');
  protected readonly windowMaximized = signal(false);
  private readonly narrowWindow = signal(window.innerWidth < 1100);
  private readonly sidebarPreference = signal<boolean | null>(null);
  protected readonly sidebarCollapsed = computed(() => this.sidebarPreference() ?? this.narrowWindow());
  protected readonly expandedWorkspaces = signal<Record<string, boolean>>({});
  protected readonly dialogOpen = computed(() =>
    this.commandPaletteOpen() || this.nodeModalOpen() || this.mcpDrawerOpen() || !!this.terminalDrawer());
  protected readonly missionQuery = signal('');
  protected readonly treeQuery = signal('');
  protected readonly inboxQuery = signal('');
  protected readonly ledgerQuery = signal('');
  protected readonly slotQuery = signal('');
  protected readonly nodeQuery = signal('');
  protected readonly stopConfirmId = signal('');
  protected readonly syncing = signal(false);
  protected readonly launching = signal(false);
  protected readonly savingSlot = signal('');
  protected readonly previousPrompt = signal<{
    title: string; goal: string; workflow: WorkflowTemplate; difficulty: 'auto' | DifficultyTier; mode: ExecutionMode;
  } | null>(null);
  protected readonly composerCollapsed = signal(false);
  protected readonly collapsedMissions = signal<Record<string, boolean>>({});
  protected readonly slotNodeFilter = signal<string>('all');
  protected readonly confirmingRemoveNodeId = signal<string | null>(null);
  protected readonly nodeTokenVisible = signal(false);

  protected readonly toast = signal<{ text: string; tone: 'success' | 'error' | 'info' } | null>(null);
  protected readonly copiedKey = signal<string | null>(null);

  protected readonly terminalDrawer = signal<TerminalDrawerState | null>(null);
  protected readonly sending = signal<Record<string, boolean>>({});
  protected readonly sendErrors = signal<Record<string, string>>({});
  protected readonly scrolledBack = signal(false);
  private drawerSession = 0;
  private probeSequence = 0;
  private returnFocus: HTMLElement | null = null;
  protected readonly drawerAutoRefresh = signal(false);

  protected readonly advancedComposerOpen = signal(false);
  protected readonly nodeModalOpen = signal(false);
  protected readonly mcpDrawerOpen = signal(false);
  protected readonly mcpRemote = signal(false);
  protected readonly mcpRemoteUrl = signal('');
  protected readonly mcpRemoteSaving = signal(false);
  protected readonly mcpRemoteError = signal('');

  protected readonly commandPaletteOpen = signal(false);
  protected readonly commandQuery = signal('');
  protected readonly commandSelectedIndex = signal(0);
  protected readonly missionFilter = signal<'all' | 'active' | 'completed' | 'failed' | 'cancelled'>('all');

  protected readonly workflowOptions = WORKFLOW_OPTIONS;
  protected readonly difficultyOptions = DIFFICULTY_OPTIONS;
  protected readonly missionPresets = MISSION_PRESETS;
  protected readonly simulatorPresets = SIMULATOR_PRESETS;
  protected readonly allTiers: DifficultyTier[] = ['L1', 'L2', 'L3', 'L4'];
  protected readonly quickReplies = [
    { label: '同意 (y)', text: 'y' },
    { label: '拒绝 (n)', text: 'n' },
    { label: '继续执行', text: '继续执行，完成后汇报改动摘要。' },
    { label: '汇报进度', text: '请先简要汇报当前已完成改动与下一步计划。' },
  ];

  // Add / edit Termexo node form
  protected readonly editingNodeId = signal<string | undefined>(undefined);
  protected readonly nodeName = signal('Local Termexo');
  protected readonly nodeTransport = signal<TransportType>('local');
  protected readonly nodeEndpoint = signal('http://127.0.0.1:7421/mcp');
  protected readonly nodeToken = signal('');
  protected readonly nodeTags = signal('local, windows');
  protected readonly nodeMaxConcurrency = signal(4);
  protected readonly nodeAllowInsecureTls = signal(false);
  protected readonly nodeProbing = signal(false);
  protected readonly nodeProbeResult = signal<NodeProbeResult | null>(null);
  protected readonly nodeConnectError = signal('');

  // Notification settings form
  private notificationFormReady = false;
  protected readonly notifyWebhookEnabled = signal(false);
  protected readonly notifyWebhookUrl = signal('');
  protected readonly notifyWechatViaTermexo = signal(false);
  protected readonly notifyOnCompleted = signal(true);
  protected readonly notifyOnFailed = signal(true);
  protected readonly notifyOnApproval = signal(true);
  protected readonly notifyOnSlotUnhealthy = signal(true);
  protected readonly notifyTestFeedback = signal<string | null>(null);
  protected readonly notifyFailed = signal(false);
  protected readonly notificationDraft = computed<NotificationSettings>(() => ({
    webhookEnabled: this.notifyWebhookEnabled(),
    webhookUrl: this.notifyWebhookUrl().trim(),
    wechatViaTermexo: this.notifyWechatViaTermexo(),
    notifyOnCompleted: this.notifyOnCompleted(),
    notifyOnFailed: this.notifyOnFailed(),
    notifyOnApproval: this.notifyOnApproval(),
    notifyOnSlotUnhealthy: this.notifyOnSlotUnhealthy(),
  }));
  protected readonly notificationDirty = computed(() => {
    const saved = this.backend.notificationSettings();
    const draft = this.notificationDraft();
    return (Object.keys(saved) as (keyof NotificationSettings)[]).some(key => saved[key] !== draft[key]);
  });

  // Create Mission form
  protected readonly missionTitle = signal('');
  protected readonly missionGoal = signal('');
  protected readonly selectedNodeId = signal('');
  protected readonly selectedWorkspaceId = signal('');
  protected readonly selectedWorkflow = signal<WorkflowTemplate>('implement_verify_review');
  protected readonly selectedExecutionMode = signal<ExecutionMode>('task');
  protected readonly selectedRoutingMode = signal<RoutingMode>('balanced');
  protected readonly selectedDifficulty = signal<'auto' | DifficultyTier>('auto');
  protected readonly selectedAgent = signal<'' | AgentType>('');
  protected readonly requiredTagsInput = signal('');
  protected readonly selectedMcpProfileId = signal('');
  protected readonly maxDepth = signal(2);
  protected readonly maxConcurrency = signal(4);
  protected readonly maxSubagents = signal(12);
  protected readonly isolateWorktree = signal(true);

  // Interactive Routing Simulator
  protected readonly simulatorPrompt = signal('重构支付模块的并发锁机制并进行安全审查');
  protected readonly simulatorMode = signal<RoutingMode>('balanced');

  protected readonly replyDrafts = signal<Record<string, string>>({});

  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;
  private drawerPollTimer: ReturnType<typeof setInterval> | null = null;
  private unlistenWindowResize: UnlistenFn | null = null;

  protected readonly activeViewMeta = computed(() => VIEW_META[this.activeTab()]);

  protected readonly activeWorkflowOption = computed(
    () => this.workflowOptions.find((w) => w.id === this.selectedWorkflow()) ?? this.workflowOptions[0],
  );

  protected readonly resolvedNodeId = computed(() => {
    const nodes = this.backend.nodes();
    // Never silently retarget an explicit selection after it disappears.
    return this.selectedNodeId() || nodes.find(n => n.status === 'online')?.id || nodes[0]?.id || '';
  });

  protected readonly activeNodeSnapshot = computed(
    () => this.backend.snapshots()[this.resolvedNodeId()] ?? null,
  );

  protected readonly resolvedWorkspaceId = computed(() => {
    const workspaces = this.activeNodeSnapshot()?.workspaces ?? [];
    return this.selectedWorkspaceId() || workspaces[0]?.id || '';
  });

  protected readonly selectedWorkspaceMeta = computed(() => {
    const id = this.resolvedWorkspaceId();
    return this.activeNodeSnapshot()?.workspaces.find((w) => w.id === id) ?? null;
  });

  protected readonly availableMcpProfiles = computed(
    () => this.activeNodeSnapshot()?.settings.mcpProfiles ?? [],
  );

  protected readonly onlineNodeCount = computed(
    () => this.backend.nodes().filter((n) => n.status === 'online').length,
  );

  protected readonly totalNodeCapacity = computed(() =>
    this.backend
      .nodes()
      .filter((n) => n.status === 'online')
      .reduce((sum, n) => sum + n.maxConcurrency, 0),
  );

  protected readonly healthySlotRate = computed(() => {
    const slots = this.backend.slots();
    if (!slots.length) return 100;
    const healthy = slots.filter((s) => s.health === 'healthy').length;
    return Math.round((healthy / slots.length) * 100);
  });

  protected readonly unhealthySlotCount = computed(
    () => this.backend.slots().filter((s) => s.health !== 'healthy').length,
  );

  protected readonly runningTaskCount = computed(
    () =>
      this.backend
        .tasks()
        .filter(
          (t) =>
            t.status === 'queued' ||
            t.status === 'running' ||
            t.status === 'waiting_input' ||
            t.status === 'waiting_approval',
        ).length,
  );

  protected readonly needsOnboarding = computed(
    () => this.backend.ready() && !this.backend.nodes().length && this.activeTab() === 'missions',
  );

  protected readonly mcpVisible = signal(false);
  protected readonly nodeNames = computed(() => new Map(this.backend.nodes().map(n => [n.id, n.name])));
  protected readonly missionsById = computed(() => new Map(this.backend.missions().map(m => [m.id, m])));
  protected readonly tasksById = computed(() => new Map(this.backend.tasks().map(t => [t.id, t])));

  protected readonly missionGroups = computed(() => {
    const byMission = new Map<string, MissionTask[]>();
    for (const task of this.backend.tasks()) {
      const list = byMission.get(task.missionId) ?? [];
      list.push(task);
      byMission.set(task.missionId, list);
    }
    return this.backend.missions().map(mission => {
      const tasks = byMission.get(mission.id) ?? [];
      const search = [
        mission.title, mission.id, mission.goalPrompt, mission.nodeId, mission.workspaceName, this.nodeNames().get(mission.nodeId),
        ...tasks.flatMap(t => [t.title, t.id, t.worktreeBranch, t.assignedNodeId, this.nodeNames().get(t.assignedNodeId ?? ''),
          t.assignedAgentType, t.assignedModelName, this.statusLabel(t.status)]),
      ].join(' ').toLowerCase();
      return { mission, tasks, search };
    });
  });

  protected readonly missionsWithDag = computed(() => {
    return this.missionGroups().map(({ mission, tasks: missionTasks, search }) => {
      const completed = missionTasks.filter((t) => t.status === 'completed').length;
      const running = missionTasks.filter((t) => t.status === 'running').length;
      const waiting = missionTasks.filter(
        (t) => t.status === 'waiting_input' || t.status === 'waiting_approval',
      ).length;
      const progress = missionTasks.length
        ? Math.round((completed / missionTasks.length) * 100)
        : 0;
      return {
        mission,
        search,
        readyCount: missionTasks.filter(t => t.status === 'pending' && this.dependenciesCompleted(t, missionTasks)).length,
        stages: computeDagStages(missionTasks),
        tasks: missionTasks,
        completedCount: completed,
        runningCount: running,
        waitingCount: waiting,
        progress,
      };
    });
  });

  protected readonly matchedMissions = computed(() =>
    this.missionsWithDag().filter(g => matches(this.missionQuery(), g.search)));

  protected readonly missionStatusCounts = computed(() => {
    const list = this.matchedMissions();
    return {
      all: list.length,
      active: list.filter((g) => g.mission.status === 'running' || g.mission.status === 'draft').length,
      completed: list.filter((g) => g.mission.status === 'completed').length,
      failed: list.filter((g) => g.mission.status === 'failed').length,
      cancelled: list.filter((g) => g.mission.status === 'cancelled').length,
    };
  });

  protected readonly filteredMissionsWithDag = computed(() => {
    const filter = this.missionFilter();
    const list = this.matchedMissions();
    if (filter === 'all') return list;
    if (filter === 'active') {
      return list.filter((g) => g.mission.status === 'running' || g.mission.status === 'draft');
    }
    return list.filter((g) => g.mission.status === filter);
  });

  protected readonly filteredNodes = computed(() => this.backend.nodes().filter(n =>
    matches(this.nodeQuery(), n.name, n.endpoint, ...n.tags, n.id,
      ...(this.backend.snapshots()[n.id]?.workspaces.map(ws => ws.name) ?? []))));

  protected readonly filteredInbox = computed(() => this.backend.attention().filter(item =>
    matches(this.inboxQuery(), item.title, item.nodeName, item.detail, this.attentionKindLabel(item.kind))));

  protected readonly filteredRecords = computed(() => this.backend.executionRecords().filter(item =>
    matches(this.ledgerQuery(), item.taskTitle, item.modelName, item.difficulty, item.nodeId,
      this.nodeNames().get(item.nodeId), this.statusLabel(item.status), item.escalated ? '升档' : '')));

  protected readonly filteredSlots = computed(() => this.backend.slots().filter(slot =>
    (this.slotNodeFilter() === 'all' || slot.nodeId === this.slotNodeFilter()) &&
    matches(this.slotQuery(), slot.label, slot.modelName, slot.modelFamily, slot.agentType, this.nodeNames().get(slot.nodeId))));

  protected readonly composerRoutePreview = computed(() => {
    const chosen = this.selectedDifficulty();
    const planner = this.selectedWorkflow() === 'planner_dag';
    const tier = planner ? 'L3' : chosen === 'auto'
      ? estimateTier(this.missionTitle().trim(), this.missionGoal().trim()) : chosen;
    const winner = rankSlots(this.backend.overview(), tier, this.selectedRoutingMode(), {
      nodeId: this.resolvedNodeId(), workspaceId: this.resolvedWorkspaceId(),
      executionMode: this.selectedExecutionMode(), preferredAgent: this.selectedAgent() || null,
      requiredNodeTags: parseTags(this.requiredTagsInput()),
    })[0];
    const reason = planner ? '规划官固定使用 L3' : chosen !== 'auto' ? '手动指定' : '自动评估';
    return { tier, reason, winner, costUnits: this.tierCostUnits(tier) };
  });

  protected readonly plannerIssue = computed(() => {
    const winner = this.composerRoutePreview().winner;
    if (this.selectedWorkflow() !== 'planner_dag' || !winner) return '';
    if (!['claude', 'codex', 'opencode'].includes(winner.agentType)) return '规划官需要 Claude Code、Codex CLI 或 OpenCode';
    const profiles = this.backend.snapshots()[winner.nodeId]?.settings.mcpProfiles ?? [];
    const selected = this.availableMcpProfiles().find(p => p.id === this.selectedMcpProfileId());
    if (selected && (winner.nodeId === this.resolvedNodeId() ||
      profiles.filter(p => p.name === selected.name).length === 1)) return '';
    return profiles.filter(p => p.name.toLowerCase() === 'termexo fleet').length === 1
      ? '' : '请在候选节点配置 Termexo Fleet MCP Profile';
  });

  protected readonly launchIssue = computed(() => {
    if (!this.backend.nodes().length) return '连接 Termexo 后即可下发任务';
    if (!this.backend.nodes().some(node => node.id === this.resolvedNodeId())) return '原节点已移除，请重新选择节点';
    if (!this.selectedWorkspaceMeta()) return '没有可用的目标工作区，请重新选择或同步节点';
    const valid = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
    if (!valid(this.maxDepth(), 0, 4) || !valid(this.maxConcurrency(), 1, 16) || !valid(this.maxSubagents(), 1, 48)) {
      return '请检查护栏设置，深度 0–4、并发 1–16、总派生 1–48，均为整数';
    }
    if (this.selectedMcpProfileId() && !this.availableMcpProfiles().some(p => p.id === this.selectedMcpProfileId())) {
      return '原 MCP Profile 已失效，请在护栏中重新选择';
    }
    return '';
  });

  protected readonly filteredCommands = computed<CommandAction[]>(() => {
    const q = this.commandQuery().trim().toLowerCase();
    const base: CommandAction[] = [
      {
        id: 'go-missions',
        title: '任务指挥甲板',
        hint: '下发新任务与查看实时 DAG 流水线',
        group: '导航视图',
        icon: 'workflow',
        shortcut: 'Alt 1',
        run: () => this.navigate('missions'),
      },
      {
        id: 'go-tree',
        title: '子 Agent 蜂群树',
        hint: '查看父子派生树与护栏仪表盘',
        group: '导航视图',
        icon: 'tree',
        shortcut: 'Alt 2',
        run: () => this.navigate('tree'),
      },
      {
        id: 'go-inbox',
        title: '全局待办收件箱',
        hint: '集中处理等待审批与等待输入的终端',
        group: '导航视图',
        icon: 'inbox',
        shortcut: 'Alt 3',
        run: () => this.navigate('inbox'),
      },
      {
        id: 'go-routing',
        title: '难度天梯与账号池',
        hint: '测试 L1–L4 路由策略与调整槽位档位',
        group: '导航视图',
        icon: 'route',
        shortcut: 'Alt 4',
        run: () => this.navigate('routing'),
      },
      {
        id: 'go-nodes',
        title: '多机舰队拓扑',
        hint: '管理本机、局域网/VPN 与 Relay 节点',
        group: '导航视图',
        icon: 'radar',
        shortcut: 'Alt 5',
        run: () => this.navigate('nodes'),
      },
      {
        id: 'go-analytics',
        title: '效能账本与告警通知',
        hint: '查看节省比例、模型排行与 Webhook / 微信配置',
        group: '导航视图',
        icon: 'chart',
        shortcut: 'Alt 6',
        run: () => this.navigate('analytics'),
      },
      {
        id: 'act-connect',
        title: '连接新 Termexo 节点',
        hint: '打开节点连接与连通性探测弹窗',
        group: '快捷操作',
        icon: 'plus',
        run: () => this.openNewNodeModal(),
      },
      {
        id: 'act-sync',
        title: '立即同步全部舰队节点',
        hint: '刷新工作区、终端与账号状态',
        group: '快捷操作',
        icon: 'refresh',
        run: () => this.triggerRefresh(),
      },
      {
        id: 'act-mcp',
        title: '复制反向 MCP 接入 JSON',
        hint: '用于给 Termexo 配置自动子 Agent 能力',
        group: '快捷操作',
        icon: 'copy',
        run: () => void this.copyFleetMcpConfig(),
      },
      {
        id: 'act-sidebar',
        title: this.sidebarCollapsed() ? '展开左侧导航栏' : '收起左侧导航栏（宽屏模式）',
        hint: '释放更多水平空间给多阶段 DAG 流水线',
        group: '界面布局',
        icon: 'panel-left',
        shortcut: '[',
        run: () => this.toggleSidebar(),
      },
    ];

    const terminals = this.backend.tasks().filter(t => t.assignedNodeId && t.termexoTerminalId);
    const liveTerminalActions: CommandAction[] = (q ? terminals : terminals.slice(0, 6)).map(task => ({
      id: 'term-' + task.id,
      title: '查看终端 · ' + task.title,
      hint: [this.nodeNames().get(task.assignedNodeId!), task.assignedModelName || task.assignedAgentType, this.statusLabel(task.status)].join(' · '),
      group: '实时终端',
      icon: 'terminal',
      run: () => void this.inspectTerminal(task),
    }));
    const combined = [...base, ...liveTerminalActions];
    if (!q) return combined;
    const results = combined.filter(item => matches(q, item.title, item.hint, item.group));
    for (const { mission, search } of this.missionGroups()) {
      if (matches(q, search)) results.push({
        id: 'mission-' + mission.id, title: mission.title, icon: 'workflow', group: '任务流水线',
        hint: this.statusLabel(mission.status) + ' · ' + mission.id,
        run: () => this.locateMission(mission.id),
      });
    }
    return results;
  });

  protected readonly taskTreeByMission = computed(() => {
    return this.missionGroups().filter(g => matches(this.treeQuery(), g.search)).map(({ mission, tasks: missionTasks }) => {
      const ordered: MissionTask[] = [];
      const children = new Map<string | null, MissionTask[]>();
      for (const task of missionTasks) {
        const list = children.get(task.parentTaskId) ?? [];
        list.push(task);
        children.set(task.parentTaskId, list);
      }
      const seen = new Set<string>();
      const visit = (task: MissionTask) => {
        if (seen.has(task.id)) return;
        seen.add(task.id);
        ordered.push(task);
        children.get(task.id)?.forEach(visit);
      };
      children.get(null)?.forEach(visit);
      missionTasks.forEach(visit);
      const maxObservedDepth = missionTasks.reduce((max, t) => Math.max(max, t.depth), 0);
      const subagentTasks = missionTasks.filter((t) => t.parentTaskId !== null);
      const activeSubagents = subagentTasks.filter((t) =>
        ['pending', 'queued', 'running', 'waiting_input', 'waiting_approval'].includes(t.status),
      ).length;
      return {
        mission,
        tasks: ordered,
        maxObservedDepth,
        activeSubagents,
        totalSubagents: subagentTasks.length,
      };
    });
  });

  /** Live L1-L4 Tier Ladder showing which exact node/slot wins each difficulty right now. */
  protected readonly routingLadder = computed(() => {
    const mode = this.simulatorMode();
    return this.allTiers.map((tier) => {
      const ranked = rankSlots(this.backend.overview(), tier, mode);
      return {
        tier,
        meta: this.difficultyOptions.find((d) => d.id === tier)!,
        winner: ranked[0] ?? null,
        backupsCount: Math.max(0, ranked.length - 1),
        costUnits: this.tierCostUnits(tier),
      };
    });
  });

  /** Interactive simulation for any user-typed prompt in the Routing tab. */
  protected readonly simulatedRoute = computed(() => {
    const tier = estimateTier('', this.simulatorPrompt().trim());
    const reason = this.difficultyOptions.find(option => option.id === tier)?.hint;
    const winner = rankSlots(this.backend.overview(), tier, this.simulatorMode())[0];
    return { tier, reason, winner, costUnits: this.tierCostUnits(tier) };
  });

  ngOnInit(): void {
    void this.backend.initialize();
    if (this.backend.desktop) {
      void this.initDesktopWindowState();
    }
  }

  ngOnDestroy(): void {
    this.drawerSession++;
    this.probeSequence++;
    this.stopDrawerPolling();
    if (this.toastTimer) clearTimeout(this.toastTimer);
    if (this.copiedTimer) clearTimeout(this.copiedTimer);
    this.unlistenWindowResize?.();
    this.unlistenWindowResize = null;
    this.backend.destroy();
  }

  private async initDesktopWindowState(): Promise<void> {
    try {
      const win = getCurrentWindow();
      this.windowMaximized.set(await win.isMaximized());
      this.unlistenWindowResize = await win.onResized(() => {
        void win.isMaximized().then((max) => this.windowMaximized.set(max));
      });
    } catch {
      // Non-fatal fallback if window state query is unavailable
    }
  }

  protected async minimizeWindow(): Promise<void> {
    if (!this.backend.desktop) return;
    await getCurrentWindow().minimize();
  }

  protected async toggleMaximizeWindow(): Promise<void> {
    if (!this.backend.desktop) return;
    const win = getCurrentWindow();
    await win.toggleMaximize();
    this.windowMaximized.set(await win.isMaximized());
  }

  protected async closeWindow(): Promise<void> {
    if (!this.backend.desktop) return;
    await getCurrentWindow().close();
  }

  @HostListener('window:resize')
  protected updateViewport(): void {
    this.narrowWindow.set(window.innerWidth < 1100);
  }

  protected toggleSidebar(): void {
    this.sidebarPreference.set(!this.sidebarCollapsed());
  }

  protected toggleComposerCollapsed(): void {
    this.composerCollapsed.update((v) => !v);
  }

  protected toggleMissionCollapsed(missionId: string): void {
    this.collapsedMissions.update((map) => ({
      ...map,
      [missionId]: !map[missionId],
    }));
  }

  protected isMissionCollapsed(missionId: string): boolean {
    return Boolean(this.collapsedMissions()[missionId]);
  }

  protected async triggerRefresh(): Promise<void> {
    if (this.backend.busy() || this.syncing()) return;
    this.syncing.set(true);
    try {
      if (this.backend.ready()) await this.backend.syncAll();
      else await this.backend.refresh();
      if (!this.backend.ready()) return;
      if (!this.backend.desktop) return this.notify('已刷新预览数据', 'info');
      const offline = this.backend.nodes().length - this.onlineNodeCount();
      this.notify(offline ? '同步完成，' + offline + ' 台节点未在线，请检查节点连接' : '已同步舰队状态',
        offline ? 'info' : 'success');
    } catch (err) {
      this.notify('同步失败 · ' + errorText(err), 'error');
    } finally {
      this.syncing.set(false);
    }
  }

  private async perform(action: () => Promise<unknown>, message: string): Promise<void> {
    if (this.backend.busy()) return;
    try {
      await action();
      this.notify(this.backend.desktop ? message : '预览 · ' + message);
    } catch (err) {
      this.notify(errorText(err), 'error');
    }
  }

  protected async taskAction(task: MissionTask, action: 'dispatch' | 'stop' | 'retry'): Promise<void> {
    if (action === 'stop') {
      this.stopConfirmId.set('');
      await this.perform(() => this.backend.cancelTask(task.id), '已提交停止请求');
    } else if (action === 'retry') {
      await this.perform(() => this.backend.retryTaskWithEscalation(task.id), '已重新派发任务');
    } else {
      await this.perform(() => this.backend.dispatchTask(task.id), '已派发任务');
    }
  }

  protected async advance(id: string): Promise<void> {
    try {
      const started = await this.backend.advanceMissionDag(id);
      this.notify(started.length ? '已推进 ' + started.length + ' 个节点' : '没有节点启动，请检查依赖和路由错误',
        started.length ? 'success' : 'info');
    } catch (err) {
      this.notify(errorText(err), 'error');
    }
  }

  protected async changeSlot(slot: AccountModelSlot, tier?: DifficultyTier): Promise<void> {
    if (this.savingSlot()) return;
    this.savingSlot.set(slot.id);
    try {
      if (tier) await this.backend.toggleSlotTier(slot, tier);
      else await this.backend.resetSlotHealth(slot.id);
      this.notify(tier ? '已更新优先承接档位' : '已重置账号健康状态');
    } catch (err) {
      this.notify(errorText(err), 'error');
    } finally {
      this.savingSlot.set('');
    }
  }

  protected syncNode(node: FleetNode): void {
    void this.perform(() => this.backend.syncNode(node.id), node.name + ' 已同步');
  }

  protected navigate(tab: FleetTab): void {
    if (!this.backend.ready()) return;
    if (tab === 'analytics' && !this.notificationFormReady && this.backend.ready()) {
      this.syncNotificationFormFromState();
    }
    if (tab === this.activeTab()) return;
    this.confirmingRemoveNodeId.set(null);
    this.stopConfirmId.set('');
    this.activeTab.set(tab);
    const main = document.querySelector('.fleet-main');
    if (main) main.scrollTop = 0;
  }

  protected syncNotificationFormFromState(): void {
    this.notificationFormReady = true;
    this.notifyTestFeedback.set(null);
    const cfg = this.backend.notificationSettings();
    this.notifyWebhookEnabled.set(cfg.webhookEnabled);
    this.notifyWebhookUrl.set(cfg.webhookUrl);
    this.notifyWechatViaTermexo.set(cfg.wechatViaTermexo);
    this.notifyOnCompleted.set(cfg.notifyOnCompleted);
    this.notifyOnFailed.set(cfg.notifyOnFailed);
    this.notifyOnApproval.set(cfg.notifyOnApproval);
    this.notifyOnSlotUnhealthy.set(cfg.notifyOnSlotUnhealthy);
  }

  protected async saveNotificationConfig(test = false): Promise<void> {
    if (this.backend.busy()) return;
    const settings = this.notificationDraft();
    this.notifyTestFeedback.set(null);
    this.notifyFailed.set(false);
    let testing = false;
    try {
      if (settings.webhookEnabled && !isHttpUrl(settings.webhookUrl)) {
        throw new Error('请填写完整的 HTTP 或 HTTPS Webhook 地址');
      }
      if (test && !settings.webhookEnabled && !settings.wechatViaTermexo) {
        throw new Error('请先启用至少一个通知通道');
      }
      if (this.notificationDirty()) await this.backend.saveNotificationSettings(settings);
      testing = test;
      const message = test ? await this.backend.sendTestNotification() : '告警与通知配置已保存';
      this.notifyTestFeedback.set(message);
      this.notify(message);
    } catch (err) {
      const message = (testing ? '发送失败 · ' : '') + errorText(err);
      this.notifyFailed.set(true);
      this.notifyTestFeedback.set(message);
      this.notify(message, 'error');
    }
  }

  protected maxBucketTotal(buckets: readonly AnalyticsBucket[]): number {
    return buckets.reduce((max, b) => Math.max(max, b.total), 1);
  }

  protected formatDuration(ms: number): string {
    if (!ms || ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
    const secs = ms / 1000;
    if (secs < 60) return `${secs.toFixed(1)} s`;
    const mins = Math.floor(Math.round(secs) / 60);
    const rem = Math.round(secs) % 60;
    return `${mins}m ${rem}s`;
  }

  protected formatRelativeTime(ms: number | null | undefined): string {
    if (!ms) return '尚未同步';
    const diff = Math.max(0, Date.now() - ms);
    if (diff < 15000) return '刚刚';
    if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    return `${Math.floor(diff / 3600000)} 小时前`;
  }

  protected openNewNodeModal(): void {
    this.resetNodeForm();
    this.nodeModalOpen.set(true);
    this.focusDialog('.modal-panel input');
  }

  protected editNode(node: FleetNode): void {
    this.editingNodeId.set(node.id);
    this.nodeName.set(node.name);
    this.nodeTransport.set(node.transportType);
    this.nodeEndpoint.set(node.endpoint);
    this.nodeTags.set(node.tags.join(', '));
    this.nodeMaxConcurrency.set(node.maxConcurrency);
    this.nodeAllowInsecureTls.set(Boolean(node.allowInsecureTls));
    this.nodeToken.set('');
    this.nodeTokenVisible.set(false);
    this.nodeProbeResult.set(null);
    this.nodeConnectError.set('');
    this.nodeModalOpen.set(true);
    this.focusDialog('.modal-panel input');
  }

  protected resetNodeForm(): void {
    this.editingNodeId.set(undefined);
    this.nodeName.set('Local Termexo');
    this.nodeTransport.set('local');
    this.nodeEndpoint.set('http://127.0.0.1:7421/mcp');
    this.nodeTags.set('local, windows');
    this.nodeMaxConcurrency.set(4);
    this.nodeAllowInsecureTls.set(false);
    this.nodeToken.set('');
    this.nodeTokenVisible.set(false);
    this.nodeProbeResult.set(null);
    this.nodeConnectError.set('');
  }

  protected requestRemoveNode(nodeId: string): void {
    this.confirmingRemoveNodeId.set(nodeId);
  }

  protected cancelRemoveNode(): void {
    this.confirmingRemoveNodeId.set(null);
  }

  protected async confirmRemoveNode(nodeId: string): Promise<void> {
    this.confirmingRemoveNodeId.set(null);
    await this.perform(async () => {
      await this.backend.removeNode(nodeId);
      if (this.slotNodeFilter() === nodeId) this.slotNodeFilter.set('all');
    }, '已移除节点');
  }

  protected resetProbe(): void {
    this.probeSequence++;
    this.nodeProbing.set(false);
    this.nodeProbeResult.set(null);
    this.nodeConnectError.set('');
  }

  protected closeNodeModal(): void {
    this.resetProbe();
    this.nodeToken.set('');
    this.nodeModalOpen.set(false);
    this.restoreFocus();
  }

  protected readonly reuseNodeToken = computed(() =>
    this.backend.nodes().some(n => n.id === this.editingNodeId() && n.endpoint === this.nodeEndpoint().trim()));

  private validateNode(): boolean {
    this.resetProbe();
    if (!isHttpUrl(this.nodeEndpoint())) {
      this.nodeConnectError.set('请填写完整的 HTTP 或 HTTPS MCP 地址');
    } else if (!this.nodeToken().trim() && !this.reuseNodeToken() && this.backend.desktop) {
      this.nodeConnectError.set('请从 Termexo 设置中的 AI 操控（MCP）复制 Access Token');
    }
    return !this.nodeConnectError();
  }

  protected async testNodeConnection(): Promise<void> {
    if (this.nodeProbing() || !this.validateNode()) return;
    const sequence = this.probeSequence;
    this.nodeProbing.set(true);
    try {
      const result = await this.backend.probeNode(
        this.nodeEndpoint().trim(), this.nodeToken().trim(), this.nodeAllowInsecureTls(), this.editingNodeId(),
      );
      if (sequence === this.probeSequence) this.nodeProbeResult.set(result);
    } catch (err) {
      if (sequence === this.probeSequence) this.nodeConnectError.set(errorText(err));
    } finally {
      if (sequence === this.probeSequence) this.nodeProbing.set(false);
    }
  }

  protected async connectNode(): Promise<void> {
    if (this.backend.busy() || !this.validateNode()) return;
    const limit = this.nodeMaxConcurrency();
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) {
      this.nodeConnectError.set('最大并发任务数应为 1–16 的整数');
      return;
    }
    const sequence = this.probeSequence;
    try {
      const node = await this.backend.upsertNode({
        id: this.editingNodeId(),
        name: this.nodeName().trim() || 'Termexo',
        transportType: this.nodeTransport(),
        endpoint: this.nodeEndpoint().trim(),
        token: this.nodeToken().trim() || undefined,
        tags: parseTags(this.nodeTags()),
        maxConcurrency: limit,
        allowInsecureTls: this.nodeAllowInsecureTls(),
      });
      if (sequence === this.probeSequence) {
        if (!this.editingNodeId() && !this.missionGoal().trim() && this.activeTab() === 'missions') {
          this.selectMissionNode(node.id);
        }
        this.closeNodeModal();
        this.nodeQuery.set('');
      }
      this.notify(this.backend.desktop ? '已连接 ' + node.name : '预览 · 已添加模拟节点');
    } catch (error) {
      if (sequence === this.probeSequence) this.nodeConnectError.set(errorText(error));
    }
  }

  protected nodeActiveCount(nodeId: string): number {
    return this.backend
      .slots()
      .filter((s) => s.nodeId === nodeId)
      .reduce((sum, s) => sum + s.activeCount, 0);
  }

  protected nodeLoadPercent(node: FleetNode): number {
    const cap = Math.max(1, node.maxConcurrency);
    return Math.min(100, Math.round((this.nodeActiveCount(node.id) / cap) * 100));
  }

  protected nodeOsTag(node: FleetNode): { label: string; tone: string } {
    const joined = [...node.tags, node.name].join(' ').toLowerCase();
    if (joined.includes('mac') || joined.includes('ios')) {
      return { label: 'macOS', tone: 'mac' };
    }
    if (joined.includes('linux') || joined.includes('ubuntu') || joined.includes('ci')) {
      return { label: 'Linux', tone: 'linux' };
    }
    return { label: 'Windows', tone: 'win' };
  }

  protected transportLabel(t: TransportType): string {
    switch (t) {
      case 'local':
        return '本机直连';
      case 'lan':
        return '局域网 / VPN';
      case 'relay':
        return 'Relay 隧道';
      default:
        return t;
    }
  }

  protected routingModeLabel(mode: RoutingMode): string {
    switch (mode) {
      case 'cost':
        return '省钱优先';
      case 'quality':
        return '质量优先';
      default:
        return '均衡模式';
    }
  }

  protected tierCostUnits(tier: DifficultyTier): string {
    switch (tier) {
      case 'L1':
        return '1 u';
      case 'L2':
        return '3 u';
      case 'L3':
        return '8 u';
      case 'L4':
        return '8 u';
    }
  }

  protected agentBadge(agent: AgentType | string | null): { short: string; name: string; tone: string } {
    switch (agent) {
      case 'claude':
        return { short: 'CL', name: 'Claude Code', tone: 'claude' };
      case 'codex':
        return { short: 'CX', name: 'Codex CLI', tone: 'codex' };
      case 'opencode':
        return { short: 'OC', name: 'OpenCode', tone: 'opencode' };
      case 'pi':
        return { short: 'PI', name: 'Pi Agent', tone: 'pi' };
      case 'grok':
        return { short: 'GK', name: 'Grok Build', tone: 'grok' };
      case 'antigravity':
        return { short: 'AG', name: 'Antigravity', tone: 'antigravity' };
      default:
        return { short: 'AI', name: '待路由', tone: 'neutral' };
    }
  }

  protected statusLabel(status: string): string {
    const map: Record<string, string> = {
      pending: '等待依赖',
      queued: '排队中',
      running: '执行中',
      waiting_input: '等待输入',
      waiting_approval: '等待审批',
      completed: '已完成',
      failed: '执行失败',
      cancelled: '已取消',
      draft: '草稿',
      paused: '已暂停',
      auth_expired: '登录过期',
      rate_limited: '限流冷却',
      task_failed: '任务失败',
    };
    return map[status] ?? status;
  }

  protected attentionKindLabel(kind: AttentionKind): string {
    const map: Record<AttentionKind, string> = {
      waiting_approval: '等待人工审批',
      waiting_input: '等待终端输入',
      rate_limited: '触发限流冷却',
      auth_expired: '账号登录过期',
      task_failed: '任务执行失败',
    };
    return map[kind] ?? kind;
  }

  protected attentionKindTone(kind: AttentionKind): string {
    switch (kind) {
      case 'waiting_approval':
      case 'waiting_input':
        return 'warn';
      case 'rate_limited':
        return 'info';
      case 'auth_expired':
      case 'task_failed':
        return 'danger';
      default:
        return 'warn';
    }
  }

  protected slotsRange(count: number): number[] {
    return Array.from({ length: Math.max(0, count) }, (_, i) => i);
  }

  protected percent(used: number, max: number): number {
    return Math.min(100, Math.round((used / Math.max(1, max)) * 100));
  }

  protected isCopied(key: string): boolean {
    return this.copiedKey() === key;
  }

  protected async copyText(key: string, text: string, successMsg: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.copiedKey.set(key);
      if (this.copiedTimer) clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => {
        if (this.copiedKey() === key) this.copiedKey.set(null);
      }, 1700);
      this.notify(successMsg);
    } catch {
      this.notify('剪贴板不可用，请手动复制', 'error');
    }
  }

  private focusDialog(selector: string): void {
    if (!this.returnFocus) this.returnFocus = document.activeElement as HTMLElement;
    requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus());
  }

  private restoreFocus(): void {
    requestAnimationFrame(() => {
      if (this.dialogOpen()) return;
      this.returnFocus?.focus({ preventScroll: true });
      this.returnFocus = null;
    });
  }

  protected closeMcpDrawer(): void {
    this.mcpDrawerOpen.set(false);
    this.restoreFocus();
  }

  protected closePalette(): void {
    this.commandPaletteOpen.set(false);
    this.restoreFocus();
  }

  protected openCommandPalette(): void {
    if (this.dialogOpen()) return;
    this.commandQuery.set('');
    this.commandSelectedIndex.set(0);
    this.commandPaletteOpen.set(true);
    this.focusDialog('.cmd-search-input');
  }

  protected locateMission(id: string): void {
    this.returnFocus = null;
    this.navigate('missions');
    this.resetMissionFilter();
    this.collapsedMissions.update(map => ({ ...map, [id]: false }));
    requestAnimationFrame(() => {
      const card = document.getElementById('mission-' + id);
      card?.focus({ preventScroll: true });
      card?.scrollIntoView({ block: 'start' });
    });
  }

  protected resetMissionFilter(): void {
    this.missionQuery.set('');
    this.missionFilter.set('all');
  }

  protected startWriting(): void {
    this.navigate('missions');
    this.composerCollapsed.set(false);
    this.pinTarget();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.prompt-goal-input')?.focus());
  }

  protected reuseMission(mission: Mission): void {
    this.keepPrompt();
    this.missionTitle.set(mission.title);
    this.missionGoal.set(mission.goalPrompt);
    this.startWriting();
    this.notify('已填入标题和目标，请核对当前工作区和执行设置', 'info');
  }

  private keepPrompt(): void {
    if (this.missionTitle() || this.missionGoal()) this.previousPrompt.set({
      title: this.missionTitle(), goal: this.missionGoal(), workflow: this.selectedWorkflow(),
      difficulty: this.selectedDifficulty(), mode: this.selectedExecutionMode(),
    });
  }

  protected undoPrompt(): void {
    const previous = this.previousPrompt();
    if (!previous) return;
    this.missionTitle.set(previous.title);
    this.missionGoal.set(previous.goal);
    this.selectedDifficulty.set(previous.difficulty);
    this.selectWorkflow(previous.workflow);
    this.selectedExecutionMode.set(previous.mode);
    this.previousPrompt.set(null);
    this.startWriting();
  }

  protected updateCommandQuery(q: string): void {
    this.commandQuery.set(q);
    this.commandSelectedIndex.set(0);
  }

  protected handlePaletteKeydown(event: KeyboardEvent): void {
    const items = this.filteredCommands();
    if (event.isComposing || !items.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.commandSelectedIndex.update((i) => (i + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.commandSelectedIndex.update((i) => (i - 1 + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = items[this.commandSelectedIndex()] ?? items[0];
      if (target) this.runCommandAction(target);
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      requestAnimationFrame(() => document.querySelector('.cmd-item.selected')?.scrollIntoView({ block: 'nearest' }));
    }
  }

  @HostListener('window:keydown', ['$event'])
  protected handleGlobalKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Tab' && this.dialogOpen()) {
      const dialog = document.querySelector('[role=dialog]');
      const controls = dialog?.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]',
      );
      if (controls?.length) {
        const first = controls[0];
        const last = controls[controls.length - 1];
        if ((event.shiftKey && event.target === first) || (!event.shiftKey && event.target === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (this.commandPaletteOpen()) {
        this.closePalette();
      } else {
        this.openCommandPalette();
      }
      return;
    }

    if (event.key === 'Escape') {
      if (this.commandPaletteOpen()) this.closePalette();
      else if (this.terminalDrawer()) this.closeTerminalDrawer();
      else if (this.nodeModalOpen()) this.closeNodeModal();
      else if (this.mcpDrawerOpen()) this.closeMcpDrawer();
      else if (this.confirmingRemoveNodeId()) this.confirmingRemoveNodeId.set(null);
      else this.stopConfirmId.set('');
      return;
    }

    if (this.dialogOpen()) return;
    // Alt + 1..6 quick view switching
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const tabOrder: FleetTab[] = ['missions', 'tree', 'inbox', 'routing', 'nodes', 'analytics'];
      const idx = Number(event.key) - 1;
      if (idx >= 0 && idx < tabOrder.length) {
        event.preventDefault();
        const tab = tabOrder[idx];
        this.navigate(tab);
        return;
      }
    }

    // `[` toggles sidebar when not typing in a form field
    const tag = (event.target as HTMLElement | null)?.tagName?.toLowerCase();
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (isTyping || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === '/') {
      event.preventDefault();
      document.querySelector<HTMLInputElement>('fleet-search input')?.focus();
    }
    if (event.key === '[') {
      event.preventDefault();
      this.toggleSidebar();
    }
  }

  protected runCommandAction(action: CommandAction): void {
    this.commandPaletteOpen.set(false);
    this.commandQuery.set('');
    this.commandSelectedIndex.set(0);
    action.run();
    this.restoreFocus();
  }

  protected applyMissionPreset(preset: MissionPreset): void {
    this.keepPrompt();
    this.startWriting();
    this.missionTitle.set(preset.title);
    this.missionGoal.set(preset.goal);
    this.selectWorkflow(preset.workflow);
    this.selectedDifficulty.set(preset.difficulty);
  }

  protected clearComposer(): void {
    this.keepPrompt();
    this.startWriting();
    this.missionTitle.set('');
    this.missionGoal.set('');
  }

  protected selectWorkflow(workflow: WorkflowTemplate): void {
    this.selectedWorkflow.set(workflow);
    if (workflow === 'planner_dag') {
      this.selectedExecutionMode.set('task');
    }
  }

  protected toggleWorkspaces(nodeId: string): void {
    this.expandedWorkspaces.update(state => ({ ...state, [nodeId]: !state[nodeId] }));
  }

  protected writeInWorkspace(nodeId: string, workspaceId: string): void {
    this.selectMissionNode(nodeId);
    this.selectedWorkspaceId.set(workspaceId);
    this.startWriting();
  }

  protected pinTarget(): void {
    if (!this.selectedNodeId()) this.selectedNodeId.set(this.resolvedNodeId());
    if (!this.selectedWorkspaceId()) this.selectedWorkspaceId.set(this.resolvedWorkspaceId());
  }

  protected selectMissionNode(nodeId: string): void {
    this.selectedNodeId.set(nodeId);
    this.selectedWorkspaceId.set(this.activeNodeSnapshot()?.workspaces[0]?.id ?? '');
    this.selectedMcpProfileId.set('');
  }

  protected dependenciesCompleted(task: MissionTask, tasks: MissionTask[]): boolean {
    return task.dependsOn.every((id) => tasks.some((item) => item.id === id && item.status === 'completed'));
  }

  protected handleGoalKeydown(event: KeyboardEvent): void {
    if (!event.isComposing && !event.repeat && (event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void this.launchMission();
    }
  }

  protected applyNodePreset(kind: 'local' | 'lan' | 'tailscale'): void {
    this.resetProbe();
    this.nodeToken.set('');
    this.nodeAllowInsecureTls.set(false);
    if (kind === 'local') {
      this.nodeName.set('本机 Termexo');
      this.nodeTransport.set('local');
      this.nodeEndpoint.set('http://127.0.0.1:7421/mcp');
      this.nodeTags.set('local, windows');
    } else if (kind === 'lan') {
      this.nodeName.set('局域网构建机');
      this.nodeTransport.set('lan');
      this.nodeEndpoint.set('http://192.168.1.50:7421/mcp');
      this.nodeTags.set('lan, macos');
    } else {
      this.nodeName.set('Tailscale 远程节点');
      this.nodeTransport.set('lan');
      this.nodeEndpoint.set('http://100.64.0.10:7421/mcp');
      this.nodeTags.set('vpn, linux');
    }
  }

  protected async launchMission(): Promise<void> {
    if (this.backend.busy() || this.launching()) return;
    const goal = this.missionGoal().trim();
    const rawTitle = this.missionTitle().trim();
    const title = rawTitle || Array.from(goal.split(/\r?\n/)[0]).slice(0, 28).join('');
    if (!title || !goal) {
      this.startWriting();
      this.notify('请输入任务目标描述（按 Ctrl+Enter 可直接下发）', 'info');
      return;
    }
    const nodeId = this.resolvedNodeId();
    const workspaceId = this.resolvedWorkspaceId();
    const issue = this.launchIssue() || this.plannerIssue();
    if (issue) {
      if (!this.backend.nodes().length) this.openNewNodeModal();
      else this.advancedComposerOpen.set(true);
      this.notify(issue, 'error');
      return;
    }
    const mcpProfile =
      this.availableMcpProfiles().find((p) => p.id === this.selectedMcpProfileId())?.id ||
      this.availableMcpProfiles().find((p) => p.name.toLowerCase() === 'termexo fleet')?.id ||
      null;
    const requiredNodeTags = parseTags(this.requiredTagsInput());
    this.launching.set(true);
    const submittedTitle = this.missionTitle();
    const submittedGoal = this.missionGoal();
    try {
      const [mission, task] = await this.backend.createMission({
        title,
        goalPrompt: goal,
        nodeId,
        workspaceId,
        projectId: '',
        routingMode: this.selectedRoutingMode(),
        workflowTemplate: this.selectedWorkflow(),
        requiredNodeTags,
        executionMode: this.selectedExecutionMode(),
        preferredTerminalId: null,
        difficulty:
          this.selectedDifficulty() === 'auto'
            ? null
            : (this.selectedDifficulty() as DifficultyTier),
        preferredAgent: this.selectedAgent() ? (this.selectedAgent() as AgentType) : null,
        guardrails: {
          maxDepth: this.maxDepth() ?? 2,
          maxConcurrency: this.maxConcurrency() ?? 4,
          maxSubagents: this.maxSubagents() ?? 12,
          isolateWorktreeByDefault: this.isolateWorktree(),
        },
        fleetMcpProfileId: mcpProfile,
        autoDispatch: true,
      });
      if (this.missionTitle() === submittedTitle && this.missionGoal() === submittedGoal) {
        this.missionTitle.set('');
        this.missionGoal.set('');
        this.previousPrompt.set(null);
        if (this.activeTab() === 'missions' && !this.dialogOpen()) this.locateMission(mission.id);
      }
      if (task.lastError) {
        this.notify('任务已保存，启动未确认。请查看流水线并在原任务上重试，避免重复创建。', 'error');
      } else {
        this.notify(this.backend.desktop ? '任务已下发至 Termexo' : '已创建模拟任务，未向真实终端发送指令');
      }
    } catch (error) {
      this.notify(errorText(error), 'error');
    } finally {
      this.launching.set(false);
    }
  }

  protected openMcpDrawer(): void {
    this.mcpVisible.set(false);
    this.mcpRemote.set(false);
    this.mcpRemoteUrl.set(this.backend.overview().mcpRemoteUrl ?? '');
    this.mcpRemoteError.set('');
    this.mcpDrawerOpen.set(true);
    this.focusDialog('.modal-panel .mode-btn');
  }

  protected async saveMcpRemoteUrl(): Promise<void> {
    this.mcpRemoteSaving.set(true);
    this.mcpRemoteError.set('');
    try {
      const url = await this.backend.saveMcpRemoteUrl(this.mcpRemoteUrl());
      this.mcpRemoteUrl.set(url ?? '');
      this.notify('远程反向 MCP 地址已保存');
    } catch (error) {
      this.mcpRemoteError.set(error instanceof Error ? error.message : String(error));
    } finally {
      this.mcpRemoteSaving.set(false);
    }
  }

  protected async copyFleetMcpConfig(remote = false): Promise<void> {
    if (!this.backend.ready() || !this.backend.overview().mcpServerRunning) {
      return this.notify('反向 MCP 服务尚未就绪', 'error');
    }
    const snippet = this.backend.buildTermexoMcpProfileSnippet(remote);
    await this.copyText(
      remote ? 'mcp-remote' : 'mcp-local',
      snippet,
      '已复制反向 MCP JSON，粘贴到 Termexo「设置 → MCP Profile」即可',
    );
  }

  protected async inspectTerminal(task: MissionTask): Promise<void> {
    if (!task.assignedNodeId || !task.termexoTerminalId) return;
    await this.openTerminalStream({
      nodeId: task.assignedNodeId,
      terminalId: task.termexoTerminalId,
      title: task.title,
      model: task.assignedModelName || this.agentBadge(task.assignedAgentType).name,
      status: task.status,
      branch: task.worktreeBranch,
    });
  }

  protected async inspectAttentionTerminal(item: AttentionItem): Promise<void> {
    if (!item.terminalId) return;
    await this.openTerminalStream({
      nodeId: item.nodeId,
      terminalId: item.terminalId,
      title: item.title,
      model: item.nodeName,
      status: item.kind,
      branch: null,
    });
  }

  private async openTerminalStream(meta: {
    nodeId: string;
    terminalId: string;
    title: string;
    model: string;
    status: string;
    branch: string | null;
  }): Promise<void> {
    this.stopDrawerPolling();
    this.drawerSession++;
    this.drawerAutoRefresh.set(false);
    this.scrolledBack.set(false);
    this.terminalDrawer.set({ ...meta, text: '', loading: false, updatedAtMs: 0, error: '' });
    this.focusDialog('.drawer-term-input');
    await this.refreshTerminalDrawer();
  }

  protected closeTerminalDrawer(): void {
    this.drawerSession++;
    this.stopDrawerPolling();
    this.drawerAutoRefresh.set(false);
    this.terminalDrawer.set(null);
    this.restoreFocus();
  }

  protected toggleDrawerAutoRefresh(): void {
    const next = !this.drawerAutoRefresh();
    this.drawerAutoRefresh.set(next);
    if (next) {
      this.stopDrawerPolling();
      this.drawerPollTimer = setInterval(() => {
        if (this.terminalDrawer()) {
          void this.refreshTerminalDrawer();
        } else {
          this.stopDrawerPolling();
        }
      }, 3000);
      this.notify('已开启终端每 3 秒自动刷新', 'info');
    } else {
      this.stopDrawerPolling();
    }
  }

  private stopDrawerPolling(): void {
    if (this.drawerPollTimer) {
      clearInterval(this.drawerPollTimer);
      this.drawerPollTimer = null;
    }
  }

  protected onOutputScroll(): void {
    const el = this.terminalOutputEl()?.nativeElement;
    if (el) this.scrolledBack.set(el.scrollHeight - el.scrollTop - el.clientHeight > 24);
  }

  protected scrollTerminalToBottom(): void {
    const el = this.terminalOutputEl()?.nativeElement;
    if (el) el.scrollTop = el.scrollHeight;
    this.scrolledBack.set(false);
  }

  protected async refreshTerminalDrawer(): Promise<void> {
    const cur = this.terminalDrawer();
    if (!cur || cur.loading) return;
    const session = this.drawerSession;
    this.terminalDrawer.set({ ...cur, loading: true });
    try {
      const text = await this.backend.readTerminalTail(cur.nodeId, cur.terminalId);
      if (session !== this.drawerSession) return;
      this.terminalDrawer.set({ ...cur, text, error: '', loading: false, updatedAtMs: Date.now() });
      requestAnimationFrame(() => {
        if (session === this.drawerSession && !this.scrolledBack()) this.scrollTerminalToBottom();
      });
    } catch (err) {
      if (session === this.drawerSession) {
        this.terminalDrawer.set({ ...cur, error: errorText(err), loading: false });
      }
    }
  }

  protected async copyTerminalOutput(): Promise<void> {
    const cur = this.terminalDrawer();
    if (cur?.text) await this.copyText('terminal-out', cur.text, '已复制当前终端输出');
  }

  protected terminalKey(nodeId: string, terminalId: string | null): string {
    return JSON.stringify([nodeId, terminalId]);
  }

  protected updateReplyDraft(key: string, value: string): void {
    this.replyDrafts.update(drafts => ({ ...drafts, [key]: value }));
    this.sendErrors.update(errors => ({ ...errors, [key]: '' }));
  }

  protected replyKeydown(event: KeyboardEvent, nodeId: string, terminalId: string | null): void {
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
      event.preventDefault();
      void this.sendReply(nodeId, terminalId);
    }
  }

  protected async sendReply(nodeId: string, terminalId: string | null, quickText?: string): Promise<void> {
    if (!terminalId) return;
    const key = this.terminalKey(nodeId, terminalId);
    const draft = this.replyDrafts()[key] ?? '';
    const text = (quickText ?? draft).trim();
    if (!text || this.sending()[key]) return;
    this.sending.update(state => ({ ...state, [key]: true }));
    this.sendErrors.update(errors => ({ ...errors, [key]: '' }));
    try {
      await this.backend.replyTerminal(nodeId, terminalId, text);
      if (!quickText && this.replyDrafts()[key] === draft) this.updateReplyDraft(key, '');
      this.notify(this.backend.desktop ? '已发送到终端' : '预览 · 已模拟发送，未写入真实终端');
      const drawer = this.terminalDrawer();
      if (drawer?.nodeId === nodeId && drawer.terminalId === terminalId) {
        await this.refreshTerminalDrawer();
      }
    } catch (err) {
      const message = '发送失败 · ' + errorText(err);
      this.sendErrors.update(errors => ({ ...errors, [key]: message }));
      this.notify(message, 'error');
    } finally {
      this.sending.update(state => ({ ...state, [key]: false }));
    }
  }

  protected tierToneClass(tier: DifficultyTier): string {
    return `tier-${tier.toLowerCase()}`;
  }

  private notify(text: string, tone: 'success' | 'error' | 'info' = 'success'): void {
    this.toast.set({ text, tone });
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.toast()?.text === text) {
        this.toast.set(null);
      }
    }, 3600);
  }
}
