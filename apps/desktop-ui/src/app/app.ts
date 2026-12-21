import { CommonModule } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  OnDestroy,
  OnInit,
  computed,
  effect,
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
import { visibleTaskTree } from './core/services/task-tree';
import { FleetSearchComponent } from './shared/fleet-search.component';
import { accountIssue, estimateTier, rankSlots, summarizeSlots } from './core/services/route-preview';
import { endpointKey, loopbackAddress, readTermexoConfig } from './core/services/termexo-config';
import { codexApprovalCommand, terminalMatchOffsets } from './core/services/terminal-context';
import { assignment, matchingWorkspaces, participants, type AssignmentDrafts, type Participant } from './core/services/collaboration';
import { computeDagStages, errorText, FleetBackendService } from './core/services/fleet-backend.service';
import { FleetIconComponent } from './shared/fleet-icon.component';

type FleetTab = 'missions' | 'tree' | 'routing' | 'inbox' | 'nodes' | 'analytics';

interface WorkflowOption {
  id: WorkflowTemplate;
  shortTitle: string;
  placeholder: string;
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
  taskId?: string | null;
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
  aliases?: string;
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
    label: '多机并行验证',
    title: '跨环境验证当前版本',
    goal: '请在各自的工作区记录当前分支和提交号，运行项目已有的构建与测试，报告环境差异、通过情况和失败原因。不要修改源码。',
    workflow: 'multi_node',
    difficulty: 'auto',
    tierTag: '并行',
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
    shortTitle: '开发流水线',
    placeholder: '写下要实现的改动和验收标准，完成后将自动测试并交叉审查。',
    flow: ['实现', '测试', '跨模型审查'],
    desc: '写完自动测试，最后强制用不同模型家族独立复核',
    icon: 'workflow',
  },
  {
    id: 'multi_node',
    shortTitle: '多机协作',
    placeholder: '填写共同目标和验收标准，下方可为各机单独分工。',
    flow: ['选择机器', '指定分工', '并排查看结果'],
    desc: '在每台选定的机器上并行执行一项任务，可分别指定工作区和分工',
    icon: 'server',
  },
  {
    id: 'planner_dag',
    shortTitle: '自动规划',
    placeholder: '写下项目目标、限制与验收标准，规划官会拆分任务并协调执行。',
    flow: ['Planner 拆解', '多机并行', '汇总'],
    desc: '先在 Termexo 读代码出 DAG 计划，再自动跨机并行执行',
    icon: 'sparkles',
  },
  {
    id: 'direct',
    shortTitle: '自主执行',
    placeholder: '告诉主 Agent 要做什么、可以修改哪些内容，以及何时算完成。',
    flow: ['启动 Agent', '按需拆分任务'],
    desc: '启动一个主任务，由 Agent 按需创建子任务',
    icon: 'tree',
  },
];

const DIFFICULTY_OPTIONS: DifficultyOption[] = [
  { id: 'auto', label: '自动判断', shortLabel: 'Auto', hint: '按语义自动评估最优档位', tone: 'auto', costHint: '自适应' },
  { id: 'L1', label: 'L1 轻量', shortLabel: 'L1', hint: '文档、格式或小幅修改', tone: 'l1', costHint: '1 u' },
  { id: 'L2', label: 'L2 标准', shortLabel: 'L2', hint: '常规功能开发与单测', tone: 'l2', costHint: '3 u' },
  { id: 'L3', label: 'L3 复杂', shortLabel: 'L3', hint: '架构重构与性能优化', tone: 'l3', costHint: '8 u' },
  { id: 'L4', label: 'L4 交叉审查', shortLabel: 'L4', hint: '跨模型家族交叉审查', tone: 'l4', costHint: '8 u' },
];

const VIEW_META: Record<FleetTab, { title: string; subtitle: string; icon: string; aliases: string }> = {
  missions: { title: '任务工作台', subtitle: '下发任务、查看进度与结果', icon: 'workflow', aliases: '任务指挥甲板 流水线 DAG' },
  tree: { title: 'Agent 协作树', subtitle: '查看任务分工、子 Agent 和运行限制', icon: 'tree', aliases: '子 Agent 蜂群树 子任务' },
  inbox: { title: '待办收件箱', subtitle: '处理审批、终端输入和账号提醒', icon: 'inbox', aliases: '全局待办收件箱 限流' },
  routing: { title: '模型与路由', subtitle: '预览模型选择，调整账号负责的难度', icon: 'route', aliases: '难度天梯与账号池 槽位 L1 L2 L3 L4' },
  nodes: { title: '节点管理', subtitle: '管理本机与远程机器，选择工作区', icon: 'server', aliases: '多机舰队拓扑 主机 连接 VPN' },
  analytics: { title: '运行统计', subtitle: '查看执行记录、耗时与成本估算', icon: 'chart', aliases: '效能账本与告警通知' },
};

const TAB_ORDER: FleetTab[] = ['missions', 'tree', 'inbox', 'routing', 'nodes', 'analytics'];
const SIDEBAR_KEY = 'termexo-fleet.sidebar';

function sidebarSetting(): boolean | null {
  try {
    const value = localStorage.getItem(SIDEBAR_KEY);
    return value === 'collapsed' ? true : value === 'expanded' ? false : null;
  } catch { return null; }
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, FleetIconComponent, FleetSearchComponent],
  templateUrl: './app.html',
  styleUrls: ['./app.scss', './collaboration.scss', './shell.scss'],
})
export class App implements OnInit, OnDestroy {
  protected readonly backend = inject(FleetBackendService);

  protected readonly terminalOutputEl = viewChild<ElementRef<HTMLPreElement>>('terminalOutputEl');

  protected readonly activeTab = signal<FleetTab>('missions');
  protected readonly windowMaximized = signal(false);
  protected readonly navigation = TAB_ORDER.map((key, i) => ({ key, ...VIEW_META[key], number: i + 1 }));
  private readonly narrowWindow = signal(window.innerWidth < 1100);
  protected readonly compactNav = signal(window.innerWidth < 760);
  protected readonly mobileNavOpen = signal(false);
  private readonly sidebarPreference = signal(sidebarSetting());
  protected readonly sidebarCollapsed = computed(() =>
    !this.compactNav() && (this.sidebarPreference() ?? this.narrowWindow()));
  protected readonly statsView = signal<'overview' | 'notifications'>('overview');
  protected readonly expandedWorkspaces = signal<Record<string, boolean>>({});
  protected readonly dialogOpen = computed(() =>
    this.commandPaletteOpen() || this.nodeModalOpen() || this.mcpDrawerOpen() || !!this.terminalDrawer());
  protected readonly missionQuery = signal('');
  protected readonly treeQuery = signal('');
  protected readonly inboxQuery = signal('');
  protected readonly inboxFilter = signal<'all' | 'waiting_approval' | 'waiting_input' | 'other'>('all');
  protected readonly treeFilter = signal<'all' | 'active' | 'children'>('all');
  protected readonly treeFilters = [
    { key: 'all', name: '全部任务' }, { key: 'active', name: '进行中' }, { key: 'children', name: '有子任务' },
  ] as const;
  protected readonly foldedTrees = signal<ReadonlySet<string>>(new Set());
  protected readonly foldedBranches = signal<ReadonlySet<string>>(new Set());
  protected readonly ledgerQuery = signal('');
  protected readonly ledgerFilter = signal<'all' | 'failed' | 'escalated'>('all');
  protected readonly viewingNotifications = computed(() => this.activeTab() === 'analytics' && this.statsView() === 'notifications');
  protected readonly webhookVisible = signal(false);
  protected readonly recordFilters = [
    { key: 'all', name: '全部' }, { key: 'failed', name: '失败' }, { key: 'escalated', name: '已升档' },
  ] as const;
  protected readonly slotQuery = signal('');
  protected readonly nodeQuery = signal('');
  protected readonly nodeFilter = signal<'all' | 'online' | 'issues'>('all');
  protected readonly syncingNodeId = signal('');
  protected readonly stopConfirmId = signal('');
  protected readonly syncing = signal(false);
  protected readonly launching = signal(false);
  protected readonly startingGroupId = signal<string | null>(null);
  protected readonly savingSlot = signal('');
  protected readonly previousPrompt = signal<{
    title: string; goal: string; workflow: WorkflowTemplate; difficulty: 'auto' | DifficultyTier; mode: ExecutionMode;
    nodeId: string; workspaceId: string | null; drafts: AssignmentDrafts; routing: RoutingMode; mcpProfileId: string;
  } | null>(null);
  protected readonly composerCollapsed = signal(false);
  protected readonly forecastExpanded = signal(false);
  protected readonly showFirstDraft = signal(false);
  protected readonly templatesOpen = signal(false);
  protected readonly collapsedMissions = signal<Record<string, boolean>>({});
  protected readonly slotNodeFilter = signal<string>('all');
  protected readonly confirmingRemoveNodeId = signal<string | null>(null);
  protected readonly nodeTokenVisible = signal(false);

  protected readonly toast = signal<{ text: string; tone: 'success' | 'error' | 'info' } | null>(null);
  protected readonly copiedKey = signal<string | null>(null);

  protected readonly terminalDrawer = signal<TerminalDrawerState | null>(null);
  private readonly approvalSent = signal(false);
  protected readonly drawerContext = computed(() => {
    const drawer = this.terminalDrawer();
    if (!drawer) return null;
    const node = this.nodesById().get(drawer.nodeId);
    const snapshot = this.backend.snapshots()[drawer.nodeId];
    const terminal = snapshot?.terminals.find(t => t.id === drawer.terminalId);
    const workspace = snapshot?.workspaces.find(w => w.id === terminal?.workspaceId);
    const task = this.tasksById().get(drawer.taskId ?? '');
    const current = terminal?.status.toLowerCase();
    const status = current && ['waiting_approval', 'waiting_input', 'running', 'completed', 'failed'].includes(current)
      ? current : task?.status ?? drawer.status;
    const approval = status === 'waiting_approval';
    const command = approval && terminal?.agentType.toLowerCase() === 'codex'
      ? codexApprovalCommand(drawer.text) : null;
    return {
      ...drawer, status, approval, command,
      reviewPending: approval && this.approvalSent(),
      reviewLocked: approval && !!drawer.text && !this.approvalSent() && !drawer.error,
      displayText: drawer.text.split('\n').map(row => row.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trimEnd(),
      nodeName: node?.name || drawer.nodeId, workspace: workspace?.name,
      model: terminal?.model || drawer.model,
      offline: node?.status === 'offline' || terminal?.live === false,
    };
  });
  protected readonly sending = signal<Record<string, boolean>>({});
  protected readonly sendErrors = signal<Record<string, string>>({});
  protected readonly scrolledBack = signal(false);
  protected readonly findInTerminal = signal(false);
  protected readonly terminalQuery = signal('');
  private readonly terminalMatchIndex = signal(0);
  private readonly terminalText = computed(() => this.drawerContext()?.displayText ?? '');
  private readonly terminalMatches = computed(() => this.findInTerminal()
    ? terminalMatchOffsets(this.terminalText(), this.terminalQuery()) : []);
  protected readonly terminalMatch = computed(() => {
    const offsets = this.terminalMatches();
    if (!offsets.length) return null;
    const index = Math.min(this.terminalMatchIndex(), offsets.length - 1);
    const start = offsets[index];
    const end = start + this.terminalQuery().length;
    const output = this.terminalText();
    return { index: index + 1, count: offsets.length, before: output.slice(0, start),
      match: output.slice(start, end), after: output.slice(end) };
  });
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
  protected readonly shortcutsOpen = signal(false);
  protected readonly shortcutHints = [
    { keys: 'Ctrl K', action: '搜索页面、任务、机器或终端' },
    { keys: 'N', action: '编写任务或继续当前草稿' },
    { keys: '/', action: '搜索当前页面' },
    { keys: 'Ctrl F', action: '在终端输出中查找' },
    { keys: 'Ctrl Enter', action: '在标题、目标或分工中下发任务' },
    { keys: '[', action: '切换导航栏' },
    { keys: 'Esc', action: '清除当前搜索或关闭浮层' },
    { keys: '?', action: '查看键盘快捷键' },
  ];
  protected readonly missionFilter = signal<'all' | 'active' | 'completed' | 'failed' | 'cancelled'>('all');

  protected readonly workflowOptions = WORKFLOW_OPTIONS;
  protected readonly difficultyOptions = DIFFICULTY_OPTIONS;
  protected readonly missionPresets = computed(() => this.collaborating()
    ? MISSION_PRESETS.filter(p => p.workflow === 'multi_node') : MISSION_PRESETS);
  protected readonly simulatorPresets = SIMULATOR_PRESETS;
  protected readonly allTiers: DifficultyTier[] = ['L1', 'L2', 'L3', 'L4'];
  protected readonly quickReplies = [
    { label: '继续执行', text: '继续执行，完成后汇报改动摘要。' },
    { label: '汇报进度', text: '请先简要汇报当前已完成改动与下一步计划。' },
  ];

  // Add / edit Termexo node form
  protected readonly editingNodeId = signal<string | undefined>(undefined);
  protected readonly nodeName = signal('本机 Termexo');
  protected readonly nodeTransport = signal<TransportType>('local');
  protected readonly nodeEndpoint = signal('http://127.0.0.1:7421/mcp');
  protected readonly vpnPreset = signal(false);
  protected readonly configHint = signal('');
  protected readonly isForwarded = computed(() => this.nodeTransport() === 'lan' && loopbackAddress(this.nodeEndpoint()));
  protected readonly nodeToken = signal('');
  protected readonly nodeTags = signal('local');
  protected readonly nodeMaxConcurrency = signal(4);
  protected readonly nodeAllowInsecureTls = signal(false);
  protected readonly nodeProbing = signal(false);
  protected readonly nodeSaving = signal(false);
  protected readonly nodeAdvancedOpen = signal(false);
  protected readonly nodeInvalidField = signal<'address' | 'token' | 'limit' | ''>('');
  protected readonly duplicateNode = computed(() => {
    if (!isHttpUrl(this.nodeEndpoint())) return undefined;
    const key = endpointKey(this.nodeEndpoint());
    return this.backend.nodes().find(node => node.id !== this.editingNodeId() && endpointKey(node.endpoint) === key);
  });
  protected readonly nodeProbeResult = signal<NodeProbeResult | null>(null);
  protected readonly nodeConnectError = signal('');

  // Notification settings form
  private readonly notificationFormReady = signal(false);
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
    if (!this.notificationFormReady()) return false;
    const saved = this.backend.notificationSettings();
    const draft = this.notificationDraft();
    return (Object.keys(saved) as (keyof NotificationSettings)[]).some(key => saved[key] !== draft[key]);
  });

  // Create Mission form
  protected readonly missionTitle = signal('');
  protected readonly missionGoal = signal('');
  protected readonly selectedNodeId = signal('');
  // null permits initial selection. An explicit empty value requires the user to choose.
  protected readonly selectedWorkspaceId = signal<string | null>(null);
  protected readonly assignmentDrafts = signal<AssignmentDrafts>({});
  protected readonly selectedWorkflow = signal<WorkflowTemplate>('implement_verify_review');
  protected readonly collaborating = computed(() => this.selectedWorkflow() === 'multi_node');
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
  protected readonly simulatorPrompt = signal('');
  protected readonly simulatorModes: RoutingMode[] = ['cost', 'balanced', 'quality'];
  protected readonly accountFilter = signal<'all' | 'available' | 'issues'>('all');
  protected readonly simulatorMode = signal<RoutingMode>('balanced');

  protected readonly replyDrafts = signal<Record<string, string>>({});

  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private copiedTimer: ReturnType<typeof setTimeout> | null = null;
  private drawerPollTimer: ReturnType<typeof setInterval> | null = null;
  private unlistenWindowResize: UnlistenFn | null = null;

  protected readonly activeViewMeta = computed(() => this.viewingNotifications()
    ? { ...VIEW_META.analytics, title: '通知设置' }
    : VIEW_META[this.activeTab()]);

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
  protected readonly duplicateWorkspaceNames = computed(() => {
    const names = this.activeNodeSnapshot()?.workspaces.map(ws => ws.name.trim().toLowerCase()) ?? [];
    return new Set(names.filter((name, index) => names.indexOf(name) !== index));
  });

  protected readonly resolvedWorkspaceId = computed(() => {
    const workspaces = this.activeNodeSnapshot()?.workspaces ?? [];
    return this.selectedWorkspaceId() ?? workspaces[0]?.id ?? '';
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

  // A cooldown can expire between two backend events. Wake once at the next
  // expiry so cards, filters and routing decisions update together.
  private readonly cooldownTick = signal(0);
  private readonly routingTime = computed(() => {
    this.cooldownTick();
    this.backend.slots();
    return Date.now();
  });

  constructor() {
    effect((cleanup) => {
      const now = this.routingTime();
      let next = Infinity;
      for (const slot of this.backend.slots()) {
        if (slot.health === 'rate_limited' && slot.cooldownUntilMs && slot.cooldownUntilMs > now) {
          next = Math.min(next, slot.cooldownUntilMs);
        }
      }
      if (!Number.isFinite(next)) return;
      const timer = setTimeout(() => this.cooldownTick.update(value => value + 1),
        Math.min(2_147_483_647, Math.max(1, next - Date.now())));
      cleanup(() => clearTimeout(timer));
    });
  }

  protected readonly slotSummary = computed(() => summarizeSlots(this.backend.overview(), this.routingTime()));
  protected readonly availableSlotCount = computed(() => this.slotSummary().availableIds.size);
  protected readonly slotNode = computed(() => this.nodesById().get(this.slotNodeFilter()));
  protected readonly scopedSlotCounts = computed(() => {
    const summary = this.slotSummary();
    if (this.slotNodeFilter() === 'all') return { available: summary.availableIds.size, unhealthy: summary.unhealthyIds.size };
    return summary.nodes.get(this.slotNodeFilter()) ?? { available: 0, unhealthy: 0 };
  });
  protected readonly onlineLoad = computed(() => this.backend.nodes().reduce((count, node) =>
    count + (node.status === 'online' ? this.nodeActiveCount(node.id) : 0), 0));

  protected slotStatus(slot: AccountModelSlot): string {
    if (slot.health === 'disabled') return '已禁用';
    if (slot.health === 'auth_expired') return '需重登';
    if (this.slotSummary().unhealthyIds.has(slot.id)) return '限流冷却';
    const node = this.nodesById().get(slot.nodeId);
    if (node?.status === 'degraded') return '权限受限';
    if (node?.status !== 'online') return '节点离线';
    if (this.slotSummary().availableIds.has(slot.id)) return '可用';
    return this.nodeActiveCount(node.id) >= node.maxConcurrency ? '节点已满' : '账号已满';
  }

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
    () => this.backend.ready() && !this.backend.nodes().length && this.activeTab() === 'missions'
      && !this.missionGoal() && !this.missionTitle() && !Object.keys(this.assignmentDrafts()).length,
  );

  protected readonly mcpVisible = signal(false);
  protected readonly nodeNames = computed(() => new Map(this.backend.nodes().map(n => [n.id, n.name])));
  protected readonly nodesById = computed(() => new Map(this.backend.nodes().map(n => [n.id, n])));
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
        ...(mission.collaborationTargets ?? []).flatMap(t => [t.instruction, t.workspaceName, t.projectPath]),
        ...tasks.flatMap(t => [t.title, t.id, t.worktreeBranch, t.assignedNodeId, this.nodeNames().get(t.assignedNodeId ?? ''),
          t.assignedAgentType, t.assignedModelName, this.statusLabel(t.status), t.resultSummary, t.lastError,
          mission.workflowTemplate === 'multi_node' ? this.assignmentStatus(t) : '']),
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
      const unstarted = missionTasks.filter(t => t.status === 'pending' && t.lastError).length;
      const awaitingRetry = mission.workflowTemplate === 'multi_node' && unstarted > 0
        && !running && !waiting && !missionTasks.some(t => t.status === 'queued');
      const progress = missionTasks.length
        ? Math.round((completed / missionTasks.length) * 100)
        : 0;
      return {
        mission,
        search,
        assignments: new Map(mission.collaborationTargets?.map(t => [t.nodeId, t])),
        unstarted, awaitingRetry,
        readyCount: missionTasks.filter(t => t.status === 'pending' && this.dependenciesCompleted(t, missionTasks)).length,
        stages: computeDagStages(missionTasks),
        tasks: missionTasks,
        completedCount: completed,
        replyCount: missionTasks.filter(t => t.status === 'completed' && t.resultSummary?.trim()).length,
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

  protected readonly allVisibleFolded = computed(() =>
    this.filteredMissionsWithDag().every(group => this.isMissionCollapsed(group.mission.id)));

  protected foldVisibleMissions(): void {
    const fold = !this.allVisibleFolded();
    const next = { ...this.collapsedMissions() };
    for (const group of this.filteredMissionsWithDag()) next[group.mission.id] = fold;
    this.collapsedMissions.set(next);
  }

  protected readonly nodeIssues = computed(() => new Set(this.backend.nodes()
    .filter(node => {
      const slots = this.slotSummary().nodes.get(node.id);
      return node.status !== 'online' || node.lastError || !this.backend.snapshots()[node.id]?.workspaces.length
        || !slots?.total || slots.unhealthy > 0;
    })
    .map(node => node.id)));
  protected readonly nodeFilters = computed(() => [
    { key: 'all', name: '全部', count: this.backend.nodes().length },
    { key: 'online', name: '在线', count: this.onlineNodeCount() },
    { key: 'issues', name: '需处理', count: this.nodeIssues().size },
  ] as const);
  protected readonly filteredNodes = computed(() => this.backend.nodes().filter(n =>
    (this.nodeFilter() === 'all' || (this.nodeFilter() === 'online' ? n.status === 'online' : this.nodeIssues().has(n.id))) &&
    matches(this.nodeQuery(), n.name, n.endpoint, ...n.tags, n.id, this.transportLabel(n.transportType), n.lastError,
      ...(this.backend.snapshots()[n.id]?.workspaces.flatMap(ws => [ws.name, ws.projectPath]) ?? []))));

  protected resetNodeFilters(): void {
    this.nodeQuery.set('');
    this.nodeFilter.set('all');
  }

  protected showNodeSlots(nodeId: string, issuesOnly = false): void {
    this.slotQuery.set('');
    this.slotNodeFilter.set(nodeId);
    this.accountFilter.set(issuesOnly ? 'issues' : 'all');
    this.navigate('routing');
    this.focusSection('#slot-list-title');
  }

  protected openAvailableAccounts(): void {
    this.resetSlotFilters();
    if (this.availableSlotCount()) this.accountFilter.set('available');
    this.navigate('routing');
    this.focusSection('#slot-list-title');
  }

  protected openNodeOverview(): void {
    this.resetNodeFilters();
    this.navigate('nodes');
    this.focusSection('#nodes-title');
  }

  protected openInbox(): void {
    this.resetInbox();
    this.navigate('inbox');
    this.focusSection('.inbox-controls .filter-pill.active');
  }

  protected writeCollaboration(): void {
    if (!this.collaborating()) {
      this.keepPrompt();
      this.selectWorkflow('multi_node');
    }
    this.startWriting();
  }

  protected readonly inboxFilters = computed(() => {
    const items = this.backend.attention();
    const approvals = items.filter(item => item.kind === 'waiting_approval').length;
    const inputs = items.filter(item => item.kind === 'waiting_input').length;
    return [
      { key: 'all', name: '全部', count: items.length },
      { key: 'waiting_approval', name: '审批', count: approvals },
      { key: 'waiting_input', name: '输入', count: inputs },
      { key: 'other', name: '异常', count: items.length - approvals - inputs },
    ] as const;
  });

  protected readonly filteredInbox = computed(() => this.backend.attention().filter(item => {
    const filter = this.inboxFilter();
    if (filter === 'other' && ['waiting_input', 'waiting_approval'].includes(item.kind)) return false;
    if (filter !== 'all' && filter !== 'other' && item.kind !== filter) return false;
    return matches(this.inboxQuery(), item.title, item.nodeName, item.nodeId, item.detail,
      this.attentionKindLabel(item.kind), this.tasksById().get(item.missionTaskId ?? '')?.title);
  }));

  protected resetInbox(): void {
    this.inboxFilter.set('all');
    this.inboxQuery.set('');
  }

  protected readonly filteredRecords = computed(() => this.backend.executionRecords().filter(item =>
    (this.ledgerFilter() === 'all' || (this.ledgerFilter() === 'failed' ? item.status === 'failed' : item.escalated)) &&
    matches(this.ledgerQuery(), item.taskTitle, item.modelName, item.difficulty, item.nodeId,
      this.nodeNames().get(item.nodeId), this.statusLabel(item.status), item.escalated ? '升档' : '')));

  protected resetRecordFilter(): void {
    this.ledgerQuery.set('');
    this.ledgerFilter.set('all');
  }

  protected readonly filteredSlots = computed(() => this.backend.slots().filter(slot =>
    (this.slotNodeFilter() === 'all' || slot.nodeId === this.slotNodeFilter()) &&
    (this.accountFilter() !== 'issues' || this.slotSummary().unhealthyIds.has(slot.id)) &&
    (this.accountFilter() !== 'available' || this.slotSummary().availableIds.has(slot.id)) &&
    matches(this.slotQuery(), slot.label, slot.nodeId, slot.modelName, slot.modelFamily, slot.agentType,
      this.nodeNames().get(slot.nodeId), ...slot.supportedTiers)));

  protected toggleAccountFilter(filter: 'available' | 'issues'): void {
    this.accountFilter.update(current => current === filter ? 'all' : filter);
  }

  protected resetSlotFilters(): void {
    this.slotNodeFilter.set('all');
    this.slotQuery.set('');
    this.accountFilter.set('all');
  }

  protected showSlot(id: string): void {
    this.resetSlotFilters();
    requestAnimationFrame(() => {
      const card = document.getElementById('slot-' + id);
      card?.focus({ preventScroll: true });
      card?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  protected focusSimulator(): void {
    document.querySelector<HTMLTextAreaElement>('.sim-input')?.focus();
  }

  protected useSimulation(): void {
    if (!this.simulatorPrompt().trim()) return;
    this.keepPrompt();
    if (this.missionGoal().trim() !== this.simulatorPrompt().trim()) this.missionTitle.set('');
    this.missionGoal.set(this.simulatorPrompt().trim());
    this.selectedRoutingMode.set(this.simulatorMode());
    this.selectedDifficulty.set('auto');
    this.startWriting();
    this.notify('已带入目标和路由偏好，请核对工作区和预计使用的模型', 'info');
  }

  protected readonly composerRoutePreview = computed(() => {
    const chosen = this.selectedDifficulty();
    const planner = this.selectedWorkflow() === 'planner_dag';
    const tier = planner ? 'L3' : chosen === 'auto'
      ? estimateTier(this.missionTitle().trim(), this.missionGoal().trim()) : chosen;
    const winner = rankSlots(this.backend.overview(), tier, this.selectedRoutingMode(), {
      nodeId: this.resolvedNodeId(), workspaceId: this.resolvedWorkspaceId(),
      executionMode: this.selectedExecutionMode(), preferredAgent: this.selectedAgent() || null,
      requiredNodeTags: parseTags(this.requiredTagsInput()),
    }, this.routingTime())[0];
    const reason = planner ? '规划官固定使用 L3' : chosen !== 'auto' ? '手动指定' : '自动评估';
    const actualWorkspace = winner && winner.nodeId !== this.resolvedNodeId()
      ? matchingWorkspaces(this.backend.snapshots()[winner.nodeId]?.workspaces ?? [], this.selectedWorkspaceMeta()?.name)[0]
      : this.selectedWorkspaceMeta();
    return { tier, reason, winner, actualWorkspace, costUnits: this.tierCostUnits(tier) };
  });

  protected readonly participants = computed(() => this.collaborating() ? participants(
    this.backend.overview(), this.resolvedNodeId(), this.selectedWorkspaceMeta(), this.assignmentDrafts(),
    this.composerRoutePreview().tier, this.selectedRoutingMode(), this.selectedAgent() || null, parseTags(this.requiredTagsInput()), this.routingTime(),
  ) : []);
  protected readonly selectedParticipants = computed(() => this.participants().filter(row => row.selected));
  protected readonly nextPrimary = computed(() => this.selectedParticipants().find(row => !row.primary && !row.issue));
  protected readonly availablePeers = computed(() => this.participants().filter(row => !row.primary && !row.issue));
  protected readonly allPeersSelected = computed(() => this.availablePeers().every(row => row.selected));
  protected readonly removedPeers = computed(() => Object.values(this.assignmentDrafts())
    .filter(draft => draft.selected && !this.nodeNames().has(draft.target.nodeId)));
  private readonly concurrencyIssue = computed(() => {
    if (!Number.isInteger(this.maxConcurrency()) || this.maxConcurrency() < 1 || this.maxConcurrency() > 16) {
      return '请将并发上限设为 1–16 的整数';
    }
    if (this.collaborating() && this.selectedParticipants().length > this.maxConcurrency()) {
      return '已超过并发上限，请减少节点或调整上限';
    }
    return '';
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

  protected readonly launchBlocker = computed(() => {
    const blocked = (message: string, action: 'connect' | 'nodes' | 'capacity' | 'settings' | 'slots' | 'review') =>
      ({ message, action });
    const node = this.nodesById().get(this.resolvedNodeId());
    if (!this.backend.nodes().length) return blocked('连接 Termexo 后即可下发任务', 'connect');
    if (!node) return blocked('原节点已移除，请重新选择节点', 'review');
    if (!this.selectedWorkspaceMeta()) return this.activeNodeSnapshot()?.workspaces.length
      ? blocked('请明确选择目标工作区，避免下发到其他项目', 'review')
      : blocked('没有可用的目标工作区，请重新选择或同步节点', 'nodes');
    if (this.collaborating()) {
      if (this.removedPeers().length) return blocked('已选节点已被移除，请核对分工', 'review');
      const selected = this.selectedParticipants();
      const invalid = selected.find(row => row.issue);
      if (invalid) return blocked(invalid.node.name + ' · ' +
        (invalid.issue.length > 38 ? '暂不可用，请查看上方原因' : invalid.issue), 'review');
      if (selected.length < 2) return this.backend.nodes().length < 2
        ? blocked('多机协作至少需要两台机器', 'connect') : blocked('请再选择一台机器参与协作', 'review');
      return this.concurrencyIssue() ? blocked(this.concurrencyIssue(), 'capacity') : null;
    }
    const valid = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;
    if (this.concurrencyIssue()) return blocked(this.concurrencyIssue(), 'settings');
    if (!valid(this.maxDepth(), 0, 4) || !valid(this.maxSubagents(), 1, 48)) {
      return blocked('请将派生深度设为 0–4，派生总数设为 1–48，均为整数', 'settings');
    }
    if (this.selectedMcpProfileId() && !this.availableMcpProfiles().some(p => p.id === this.selectedMcpProfileId())) {
      return blocked('原 MCP 配置已失效，请在执行设置中重新选择', 'settings');
    }
    if (this.composerRoutePreview().winner) return null;
    if (node.status === 'degraded') return blocked(node.lastError || '节点权限受限，请检查 MCP 设置', 'nodes');
    if (node.status === 'offline') return blocked('节点已离线，请检查连接或选择其他节点', 'nodes');
    const missing = parseTags(this.requiredTagsInput()).filter(tag => !node.tags.some(t => t.toLowerCase() === tag.toLowerCase()));
    if (missing.length) return blocked('当前节点缺少标签 ' + missing.join('、'), 'settings');
    if (this.nodeActiveCount(node.id) >= node.maxConcurrency) return blocked('节点并发已满，请等待任务结束或选择其他节点', 'nodes');
    const slots = this.backend.slots().filter(s => s.nodeId === node.id);
    const agent = this.selectedAgent();
    if (slots.length && agent && !slots.some(s => s.agentType === agent)) {
      return blocked('当前节点未配置所选 Agent，请切换 Agent 或节点', 'settings');
    }
    const issue = accountIssue(slots, agent || null, this.routingTime());
    if (issue) return blocked(issue, 'slots');
    return this.selectedExecutionMode() === 'terminal'
      ? blocked('没有匹配的空闲终端，请切换到任务看板或等待终端空闲', 'settings')
      : blocked('没有匹配的空闲账号，请检查节点和账号状态', 'slots');
  });
  protected readonly launchIssue = computed(() => this.launchBlocker()?.message ?? '');

  protected readonly filteredCommands = computed<CommandAction[]>(() => {
    const q = this.commandQuery().trim().toLowerCase();
    const base: CommandAction[] = [
      {
        id: 'act-compose', title: '编写任务', hint: '回到当前草稿，保留已填写的内容',
        group: '快捷操作', icon: 'edit', shortcut: 'N', run: () => this.startWriting(),
      },
      {
        id: 'act-collaborate', title: '编写多机协作任务', hint: '选择机器、工作区与分工，保留当前草稿',
        aliases: '并行 协同', group: '快捷操作', icon: 'server', run: () => this.writeCollaboration(),
      },
      {
        id: 'act-connect',
        title: '连接新 Termexo 节点',
        hint: '粘贴连接配置，测试本机或远程连接',
        group: '快捷操作',
        icon: 'plus',
        run: () => this.openNewNodeModal(),
      },
      {
        id: 'act-sync',
        title: '同步全部节点',
        hint: '刷新工作区、终端与账号状态',
        group: '快捷操作',
        icon: 'refresh',
        run: () => this.triggerRefresh(),
      },
      ...TAB_ORDER.map((key, index) => ({
        id: 'go-' + key, title: VIEW_META[key].title, hint: VIEW_META[key].subtitle,
        aliases: VIEW_META[key].aliases, icon: VIEW_META[key].icon, group: '导航',
        shortcut: 'Alt ' + (index + 1), run: () => this.navigate(key),
      })),
      {
        id: 'act-notifications', title: '通知设置', hint: '设置 Webhook、微信和触发事件',
        group: '设置', icon: 'bell', run: () => this.openNotifications(),
      },
      {
        id: 'act-mcp-settings', title: 'MCP 接入设置', hint: '查看本机地址和远程接入配置',
        group: '设置', icon: 'sliders', run: () => this.openMcpDrawer(),
      },
      {
        id: 'act-mcp',
        title: '复制反向 MCP 接入 JSON',
        hint: '包含完整凭据，仅粘贴到受信任的 Termexo',
        group: '设置',
        icon: 'copy',
        run: () => void this.copyFleetMcpConfig(),
      },
      {
        id: 'act-sidebar',
        title: this.compactNav() ? '打开导航' : this.sidebarCollapsed() ? '展开侧边栏' : '收起侧边栏',
        hint: this.compactNav() ? '切换页面或查看设置' : '调整工作区的可用宽度',
        group: '设置',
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
    const results = combined.filter(item => matches(q, item.title, item.hint, item.group, item.aliases));
    for (const { mission, search } of this.missionGroups()) {
      if (matches(q, search)) results.push({
        id: 'mission-' + mission.id, title: mission.title, icon: 'workflow', group: '任务流水线',
        hint: [this.statusLabel(mission.status), this.nodeNames().get(mission.nodeId), mission.workspaceName].filter(Boolean).join(' · '),
        run: () => this.locateMission(mission.id),
      });
    }
    for (const node of this.backend.nodes()) {
      if (matches(q, '节点 机器 编辑', node.name, node.id, node.endpoint, ...node.tags)) results.push({
        id: 'node-' + node.id, title: '编辑节点 · ' + node.name, hint: node.endpoint,
        group: '节点', icon: 'server', run: () => this.editNode(node),
      });
    }
    for (const node of this.backend.nodes()) {
      if (node.status !== 'online') continue;
      for (const workspace of this.backend.snapshots()[node.id]?.workspaces ?? []) {
        if (matches(q, '工作区 编写任务', node.name, workspace.name, workspace.projectPath)) results.push({
          id: 'ws-' + node.id + '-' + workspace.id, title: '编写任务 · ' + workspace.name,
          hint: node.name + ' · ' + workspace.projectPath, group: '工作区', icon: 'folder',
          run: () => this.writeInWorkspace(node.id, workspace.id),
        });
      }
    }
    return results;
  });

  protected readonly commandIndex = computed(() => Math.min(this.commandSelectedIndex(), this.filteredCommands().length - 1));

  protected toggleTree(id: string, branch = false): void {
    const target = branch ? this.foldedBranches : this.foldedTrees;
    target.update(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  protected readonly taskTreeByMission = computed(() => {
    const filter = this.treeFilter();
    const searching = !!this.treeQuery().trim();
    const collapsed = searching ? new Set<string>() : this.foldedBranches();
    return this.missionGroups().filter(g =>
      matches(this.treeQuery(), g.search)
      && (filter !== 'active' || ['running', 'draft'].includes(g.mission.status))
      && (filter !== 'children' || g.tasks.some(t => t.parentTaskId !== null))
    ).map(({ mission, tasks: missionTasks }) => {
      const folded = !searching && this.foldedTrees().has(mission.id);
      const maxObservedDepth = missionTasks.reduce((max, t) => Math.max(max, t.depth), 0);
      const subagentTasks = missionTasks.filter((t) => t.parentTaskId !== null);
      const activeSubagents = subagentTasks.filter((t) =>
        ['pending', 'queued', 'running', 'waiting_input', 'waiting_approval'].includes(t.status),
      ).length;
      return {
        mission,
        tasks: missionTasks,
        folded,
        rows: folded ? [] : visibleTaskTree(missionTasks, collapsed),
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
      const ranked = rankSlots(this.backend.overview(), tier, mode, undefined, this.routingTime());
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
    if (!this.simulatorPrompt().trim()) return null;
    const tier = estimateTier('', this.simulatorPrompt().trim());
    const winner = this.routingLadder().find(item => item.tier === tier)?.winner;
    return { tier, winner, costUnits: this.tierCostUnits(tier) };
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
    this.compactNav.set(window.innerWidth < 760);
    if (!this.compactNav()) this.closeNavigation();
    if (this.terminalDrawer() && !this.scrolledBack() && !this.findInTerminal()) {
      requestAnimationFrame(() => this.scrollTerminalToBottom());
    }
  }

  protected toggleSidebar(): void {
    if (this.compactNav()) {
      if (this.mobileNavOpen()) return this.closeNavigation();
      if (!this.backend.ready() || this.dialogOpen()) return;
      this.mobileNavOpen.set(true);
      this.focusDialog('.fleet-sidebar [aria-current="page"]');
      return;
    }
    const collapsed = !this.sidebarCollapsed();
    this.sidebarPreference.set(collapsed);
    try { localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'expanded'); }
    catch { /* The current window can still use its in-memory choice. */ }
  }

  protected closeNavigation(): void {
    if (!this.mobileNavOpen()) return;
    this.mobileNavOpen.set(false);
    this.restoreFocus();
  }

  protected openNotifications(): void {
    if (!this.backend.ready()) return;
    this.navigate('analytics', 'notifications');
  }

  protected openFailedMissions(): void {
    this.navigate('missions');
    this.missionQuery.set('');
    this.missionFilter.set('failed');
    this.focusSection('#mission-list-title');
  }

  protected openRunningTasks(): void {
    this.navigate('missions');
    this.missionQuery.set('');
    this.missionFilter.set('active');
    this.focusSection('#mission-list-title');
  }

  private focusSection(selector: string): void {
    this.returnFocus = null;
    requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(selector);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'start' });
    });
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
      const offline = this.backend.nodes().filter(node => node.status === 'offline').length;
      const limited = this.backend.nodes().filter(node => node.status === 'degraded').length;
      const issues = [offline && offline + ' 台离线', limited && limited + ' 台受限'].filter(Boolean).join('，');
      this.notify(issues ? '同步完成，' + issues + '，请在节点管理查看原因' : '已同步节点状态',
        issues ? 'info' : 'success');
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
      this.notify(started.length ? '已启动 ' + started.length + ' 项任务' : '没有任务启动，请检查依赖和路由错误',
        started.length ? 'success' : 'info');
    } catch (err) {
      this.notify(errorText(err), 'error');
    }
  }

  protected async changeSlot(slot: AccountModelSlot, tier?: DifficultyTier): Promise<void> {
    if (this.savingSlot() || this.backend.busy()) return;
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

  private showNodeFeedback(node: FleetNode, action: string): void {
    const prefix = (this.backend.desktop ? '' : '预览 · ') + node.name + ' ';
    if (this.backend.syncError()) return this.notify('状态更新失败，请重新同步节点', 'error');
    if (node.status === 'offline') return this.notify(prefix + '离线，' + (node.lastError || '请检查连接'), 'error');
    if (node.status === 'degraded' || node.lastError) {
      return this.notify(prefix + (node.lastError || '权限受限，请检查 MCP 设置'), 'info');
    }
    if (!this.backend.snapshots()[node.id]?.workspaces.length) {
      return this.notify(prefix + action + '，请在 Termexo 打开工作区后同步', 'info');
    }
    if (!this.slotSummary().nodes.get(node.id)?.total) {
      return this.notify(prefix + action + '，尚未同步到账号', 'info');
    }
    this.notify(prefix + action);
  }

  protected async syncNode(node: FleetNode): Promise<void> {
    if (this.backend.busy() || this.syncingNodeId()) return;
    this.syncingNodeId.set(node.id);
    try {
      await this.backend.syncNode(node.id);
      const current = this.nodesById().get(node.id);
      this.showNodeFeedback(current ?? node, '已同步');
    } catch (error) {
      this.notify(errorText(error), 'error');
    } finally {
      this.syncingNodeId.set('');
    }
  }

  protected navigate(tab: FleetTab, view: 'overview' | 'notifications' = 'overview'): void {
    if (!this.backend.ready()) return;
    this.closeNavigation();
    this.webhookVisible.set(false);
    const changingView = tab === 'analytics' && this.statsView() !== view;
    if (tab === 'analytics') {
      this.statsView.set(view);
      if (!this.notificationFormReady()) this.syncNotificationFormFromState();
    }
    if (tab === this.activeTab() && !changingView) return;
    this.confirmingRemoveNodeId.set(null);
    this.stopConfirmId.set('');
    this.activeTab.set(tab);
    const main = document.querySelector('.fleet-main');
    if (main) main.scrollTop = 0;
    if (changingView || (tab === 'analytics' && view === 'notifications')) {
      this.returnFocus = null;
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.stats-tools button.active')?.focus({ preventScroll: true }));
    }
  }

  protected syncNotificationFormFromState(): void {
    this.notificationFormReady.set(true);
    this.webhookVisible.set(false);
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
        document.querySelector<HTMLInputElement>('.webhook-input')?.focus();
        throw new Error('请填写完整的 HTTP 或 HTTPS Webhook 地址');
      }
      if (test && !settings.webhookEnabled && !settings.wechatViaTermexo) {
        throw new Error('请先启用至少一个通知通道');
      }
      if (this.notificationDirty()) await this.backend.saveNotificationSettings(settings);
      this.webhookVisible.set(false);
      testing = test;
      const message = test ? await this.backend.sendTestNotification() : '通知设置已保存';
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
    if (diff >= 86400000) return Math.floor(diff / 86400000) + ' 天前';
    if (diff < 15000) return '刚刚';
    if (diff < 60000) return `${Math.floor(diff / 1000)} 秒前`;
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    return `${Math.floor(diff / 3600000)} 小时前`;
  }

  protected openNewNodeModal(): void {
    this.resetNodeForm();
    this.nodeModalOpen.set(true);
    this.focusDialog('#node-address');
  }

  protected editNode(node: FleetNode): void {
    this.resetProbe();
    this.nodeAdvancedOpen.set(Boolean(node.allowInsecureTls));
    this.vpnPreset.set(false);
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
    this.focusDialog(this.needsNewToken(node) ? '#node-token' : '#node-name');
  }

  protected resetNodeForm(): void {
    this.editingNodeId.set(undefined);
    this.resetProbe();
    this.nodeAdvancedOpen.set(false);
    this.vpnPreset.set(false);
    this.nodeName.set('本机 Termexo');
    this.nodeTransport.set('local');
    this.nodeEndpoint.set('http://127.0.0.1:7421/mcp');
    this.nodeTags.set('local');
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
    this.nodeInvalidField.set('');
    this.nodeProbing.set(false);
    this.nodeProbeResult.set(null);
    this.nodeConnectError.set('');
    this.configHint.set('');
  }

  protected clearLimitError(): void {
    if (this.nodeInvalidField() !== 'limit') return;
    this.nodeInvalidField.set('');
    this.nodeConnectError.set('');
  }

  protected toggleNodeAdvanced(): void {
    this.nodeAdvancedOpen.update(open => !open);
    if (this.nodeAdvancedOpen()) {
      requestAnimationFrame(() => document.querySelector('.node-options')?.scrollIntoView?.({ block: 'nearest' }));
    }
  }

  protected editNodeAddress(value: string): void {
    // The TLS exception belongs to the endpoint the user reviewed.
    if (value.trim() !== this.nodeEndpoint().trim()) this.nodeAllowInsecureTls.set(false);
    this.nodeEndpoint.set(value);
    this.resetProbe();
  }

  protected pasteNodeConfig(event: ClipboardEvent): void {
    const raw = event.clipboardData?.getData('text/plain').trim();
    if (!raw || !/^[{\[]/.test(raw)) return;
    // Even malformed JSON may contain a token. Keep it out of the address and error text.
    event.preventDefault();
    this.resetProbe();
    try {
      const config = readTermexoConfig(raw);
      if (!config || !isHttpUrl(config.url)) throw new Error('配置中的 MCP 地址无效，请检查协议与地址');
      const local = loopbackAddress(config.url);
      this.nodeTokenVisible.set(false);
      this.nodeToken.set(config.token);
      if (local && this.nodeTransport() !== 'local') {
        const current = this.nodeEndpoint().trim();
        const saved = this.nodesById().get(this.editingNodeId() ?? '');
        if (isHttpUrl(current) && (!loopbackAddress(current) || saved?.endpoint === current)) {
          this.configHint.set('已填入 Token，保留原对端地址。请确认令牌属于这台机器。');
        } else {
          this.nodeEndpoint.set('');
          this.nodeAllowInsecureTls.set(false);
          this.configHint.set('已填入 Token。复制的地址仅指向本机，请填写对端 LAN / VPN 地址或已转发的本机端口。');
        }
        return;
      }
      if (this.nodeEndpoint() !== config.url) this.nodeAllowInsecureTls.set(false);
      this.nodeEndpoint.set(config.url);
      if (!local && this.nodeTransport() === 'local') {
        this.nodeTransport.set('lan');
        if (!this.editingNodeId()) {
          if (this.nodeTags() === 'local') this.nodeTags.set('lan');
          if (this.nodeName() === '本机 Termexo') this.nodeName.set(new URL(config.url).host);
        }
      }
      this.configHint.set('已填入地址和 Token，请核对目标机器后连接。');
    } catch (error) {
      this.nodeToken.set('');
      this.nodeConnectError.set(errorText(error));
    }
  }

  protected closeNodeModal(): void {
    this.resetProbe();
    this.nodeToken.set('');
    this.nodeTokenVisible.set(false);
    this.nodeModalOpen.set(false);
    this.restoreFocus();
  }

  protected needsNewToken(node: FleetNode): boolean {
    return node.status === 'offline' && /access token/i.test(node.lastError ?? '');
  }

  protected readonly reuseNodeToken = computed(() =>
    this.backend.nodes().some(n => n.id === this.editingNodeId() && n.endpoint === this.nodeEndpoint().trim()
      && !this.needsNewToken(n)));

  private nodeFieldError(field: 'address' | 'token' | 'limit', message: string): false {
    this.nodeInvalidField.set(field);
    this.nodeConnectError.set(message);
    if (field === 'limit') this.nodeAdvancedOpen.set(true);
    requestAnimationFrame(() => document.getElementById('node-' + field)?.focus());
    return false;
  }

  private validateNode(): boolean {
    this.resetProbe();
    if (!isHttpUrl(this.nodeEndpoint())) {
      return this.nodeFieldError('address', '请填写完整的 HTTP 或 HTTPS MCP 地址');
    }
    if (this.duplicateNode()) {
      return this.nodeFieldError('address', '此地址已接入。可以编辑已有节点，或填写另一台机器的地址。');
    }
    if (!this.nodeToken().trim() && !this.reuseNodeToken() && this.backend.desktop) {
      return this.nodeFieldError('token', '请从 Termexo 设置中的 AI 操控（MCP）复制 Access Token');
    }
    return true;
  }

  protected async testNodeConnection(): Promise<void> {
    if (this.nodeProbing() || this.nodeSaving() || this.backend.busy() || !this.validateNode()) return;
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
    if (this.nodeProbing() || this.nodeSaving() || this.backend.busy() || !this.validateNode()) return;
    const limit = this.nodeMaxConcurrency();
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) {
      this.nodeFieldError('limit', '最大并发任务数应为 1–16 的整数');
      return;
    }
    const sequence = this.probeSequence;
    const action = this.editingNodeId() ? '已更新' : '已连接';
    const firstConnection = !this.backend.nodes().length;
    this.nodeSaving.set(true);
    try {
      const node = await this.backend.upsertNode({
        id: this.editingNodeId(),
        name: this.nodeName().trim() || new URL(this.nodeEndpoint().trim()).host,
        transportType: this.nodeTransport(),
        endpoint: this.nodeEndpoint().trim(),
        token: this.nodeToken().trim() || undefined,
        tags: parseTags(this.nodeTags()),
        maxConcurrency: limit,
        allowInsecureTls: this.nodeAllowInsecureTls(),
      });
      if (sequence === this.probeSequence) {
        const emptyDraft = !this.missionGoal().trim() && !this.missionTitle().trim() && !this.collaborating();
        if (!this.editingNodeId() && !this.selectedNodeId() && (firstConnection || (emptyDraft && this.activeTab() === 'missions'))) {
          this.selectMissionNode(node.id);
        }
        this.closeNodeModal();
        this.resetNodeFilters();
      }
      this.showNodeFeedback(this.nodesById().get(node.id) ?? node, action);
    } catch (error) {
      if (sequence === this.probeSequence) this.nodeConnectError.set(errorText(error));
      else this.notify('连接失败 · ' + errorText(error), 'error');
    } finally {
      this.nodeSaving.set(false);
    }
  }

  protected nodeActiveCount(nodeId: string): number {
    return this.slotSummary().nodes.get(nodeId)?.active ?? 0;
  }

  protected nodeLoadPercent(node: FleetNode): number {
    const cap = Math.max(1, node.maxConcurrency);
    return Math.min(100, Math.round((this.nodeActiveCount(node.id) / cap) * 100));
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
        return '成本优先';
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
      if (this.dialogOpen() || this.mobileNavOpen()) return;
      this.returnFocus?.focus({ preventScroll: true });
      this.returnFocus = null;
    });
  }

  protected closeMcpDrawer(): void {
    this.mcpVisible.set(false);
    this.mcpDrawerOpen.set(false);
    this.restoreFocus();
  }

  protected closePalette(): void {
    this.commandPaletteOpen.set(false);
    this.restoreFocus();
  }

  protected openCommandPalette(shortcuts = false): void {
    if (this.dialogOpen() || !this.backend.ready()) return;
    this.closeNavigation();
    this.commandQuery.set('');
    this.commandSelectedIndex.set(0);
    this.commandPaletteOpen.set(true);
    this.shortcutsOpen.set(shortcuts);
    this.focusDialog(shortcuts ? '.shortcut-back' : '.cmd-search-input');
  }

  protected locateMission(id: string): void {
    this.returnFocus = null;
    this.navigate('missions');
    this.resetMissionFilter();
    this.collapsedMissions.update(map => ({ ...map, [id]: false }));
    requestAnimationFrame(() => {
      const card = document.getElementById('mission-' + id);
      card?.focus({ preventScroll: true });
      card?.scrollIntoView?.({ block: 'start' });
    });
  }

  protected resetMissionFilter(): void {
    this.missionQuery.set('');
    this.missionFilter.set('all');
  }

  protected startWriting(): void {
    this.returnFocus = null;
    this.navigate('missions');
    this.showFirstDraft.set(true);
    this.composerCollapsed.set(false);
    this.pinTarget();
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.prompt-goal-input')?.focus());
  }

  protected reuseMission(mission: Mission): void {
    this.keepPrompt();
    this.missionTitle.set(mission.title);
    this.missionGoal.set(mission.goalPrompt);
    if (mission.workflowTemplate === 'multi_node' && mission.collaborationTargets?.length) {
      this.selectedNodeId.set(mission.nodeId);
      this.selectedWorkspaceId.set(mission.workspaceId);
      this.selectWorkflow('multi_node');
      this.assignmentDrafts.set(Object.fromEntries(mission.collaborationTargets.map(target =>
        [target.nodeId, { selected: true, target: { ...target } }])));
      this.startWriting();
      this.notify('已恢复分工，请核对各机路径和执行设置后下发', 'info');
      return;
    }
    this.startWriting();
    this.notify('已填入标题和目标，请核对当前工作区和执行设置', 'info');
  }

  private keepPrompt(): void {
    if (this.missionTitle() || this.missionGoal() || Object.values(this.assignmentDrafts()).some(d => d.target.instruction)) this.previousPrompt.set({
      title: this.missionTitle(), goal: this.missionGoal(), workflow: this.selectedWorkflow(),
      difficulty: this.selectedDifficulty(), mode: this.selectedExecutionMode(),
      nodeId: this.resolvedNodeId(), workspaceId: this.selectedWorkspaceId(), drafts: this.assignmentDrafts(),
      routing: this.selectedRoutingMode(), mcpProfileId: this.selectedMcpProfileId(),
    });
  }

  protected undoPrompt(): void {
    const previous = this.previousPrompt();
    if (!previous) return;
    this.missionTitle.set(previous.title);
    this.missionGoal.set(previous.goal);
    this.selectedDifficulty.set(previous.difficulty);
    this.selectedRoutingMode.set(previous.routing);
    this.selectedMcpProfileId.set(previous.mcpProfileId);
    this.selectedNodeId.set(previous.nodeId);
    this.selectedWorkspaceId.set(previous.workspaceId);
    this.selectWorkflow(previous.workflow);
    this.assignmentDrafts.set(previous.drafts);
    this.selectedExecutionMode.set(previous.mode);
    this.previousPrompt.set(null);
    this.startWriting();
  }

  protected clearCommandQuery(): void {
    this.updateCommandQuery('');
    this.focusDialog('.cmd-search-input');
  }

  protected toggleShortcuts(): void {
    this.shortcutsOpen.update(open => !open);
    this.focusDialog(this.shortcutsOpen() ? '.shortcut-back' : '.cmd-search-input');
    if (!this.shortcutsOpen()) this.revealCommand();
  }

  protected updateCommandQuery(q: string): void {
    this.commandQuery.set(q);
    this.commandSelectedIndex.set(0);
    const list = document.querySelector<HTMLElement>('.cmd-list');
    if (list) list.scrollTop = 0;
  }

  protected pointAtCommand(event: PointerEvent, index: number): void {
    if (event.pointerType === 'mouse' && (event.movementX || event.movementY)) this.commandSelectedIndex.set(index);
  }

  private revealCommand(): void {
    requestAnimationFrame(() => document.querySelector('.cmd-item.selected')?.scrollIntoView?.({ block: 'nearest' }));
  }

  protected handlePaletteKeydown(event: KeyboardEvent): void {
    const items = this.filteredCommands();
    if (event.isComposing || !items.length) return;
    const index = this.commandIndex();
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat && items[index]) this.runCommandAction(items[index]);
      return;
    }
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length
      : event.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
      : event.key === 'PageDown' ? Math.min(items.length - 1, index + 5)
      : event.key === 'PageUp' ? Math.max(0, index - 5) : null;
    if (next !== null) {
      event.preventDefault();
      this.commandSelectedIndex.set(next);
      this.revealCommand();
    }
  }

  @HostListener('window:keydown', ['$event'])
  protected handleGlobalKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.defaultPrevented) return;
    if (event.key === 'Tab' && (this.dialogOpen() || this.mobileNavOpen())) {
      const dialog = document.querySelector('[role=dialog]');
      const controls = dialog?.querySelectorAll<HTMLElement>(
        'button:not(:disabled):not([tabindex="-1"]),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),[tabindex="0"]',
      );
      const visible = Array.from(controls ?? []).filter(el => !el.closest('[inert]') && el.getClientRects().length);
      if (visible.length) {
        const first = visible[0];
        const last = visible[visible.length - 1];
        if (!visible.includes(event.target as HTMLElement) || (event.shiftKey && event.target === first) || (!event.shiftKey && event.target === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    }
    if (this.terminalDrawer() && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      this.openTerminalFind();
      return;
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
      if (this.mobileNavOpen()) this.closeNavigation();
      else if (this.commandPaletteOpen()) this.closePalette();
      else if (this.findInTerminal()) this.closeTerminalFind();
      else if (this.terminalDrawer()) this.closeTerminalDrawer();
      else if (this.nodeModalOpen()) this.closeNodeModal();
      else if (this.mcpDrawerOpen()) this.closeMcpDrawer();
      else if (this.confirmingRemoveNodeId()) this.confirmingRemoveNodeId.set(null);
      else if (this.stopConfirmId()) this.stopConfirmId.set('');
      else if (this.activeTab() === 'missions' && this.templatesOpen()) this.templatesOpen.set(false);
      else if (this.activeTab() === 'missions' && this.advancedComposerOpen()) this.closeExecution();
      return;
    }

    if (this.dialogOpen()) return;
    // Alt + 1..6 quick view switching
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const idx = Number(event.key) - 1;
      if (idx >= 0 && idx < TAB_ORDER.length) {
        event.preventDefault();
        const tab = TAB_ORDER[idx];
        this.navigate(tab);
        return;
      }
    }

    // `[` toggles sidebar when not typing in a form field
    const tag = (event.target as HTMLElement | null)?.tagName?.toLowerCase();
    const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (isTyping || event.ctrlKey || event.metaKey || event.altKey) return;
    if (this.mobileNavOpen() || !this.backend.ready()) return;
    if ((event.key === '?' || (event.shiftKey && event.code === 'Slash')) && !event.repeat) {
      event.preventDefault();
      this.openCommandPalette(true);
      return;
    }
    if (event.key.toLowerCase() === 'n' && !event.repeat) {
      event.preventDefault();
      this.startWriting();
    }
    if (event.key === '/') {
      const search = document.querySelector<HTMLInputElement>('fleet-search input');
      if (search) {
        event.preventDefault();
        search.focus();
        search.select();
      }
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

  protected workflowKeydown(event: KeyboardEvent): void {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const tabs = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role=tab]'));
    const index = tabs.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  }

  protected readonly customExecution = computed(() => !!this.selectedAgent() || !!this.requiredTagsInput().trim()
    || this.maxConcurrency() !== 4 || (!this.collaborating() && (this.selectedExecutionMode() !== 'task'
      || !!this.selectedMcpProfileId() || this.maxDepth() !== 2 || this.maxSubagents() !== 12 || !this.isolateWorktree())));

  protected revealExecution(): void {
    this.advancedComposerOpen.set(true);
    this.focusSection('#run-options');
  }

  protected closeExecution(): void {
    this.advancedComposerOpen.set(false);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.adv-toggle-btn')?.focus());
  }

  protected resetExecution(): void {
    this.selectedAgent.set('');
    this.requiredTagsInput.set('');
    this.maxConcurrency.set(4);
    if (!this.collaborating()) {
      this.selectedExecutionMode.set('task');
      this.selectedMcpProfileId.set('');
      this.maxDepth.set(2);
      this.maxSubagents.set(12);
      this.isolateWorktree.set(true);
    }
    this.notify('已恢复默认执行设置', 'info');
  }

  protected applyMissionPreset(preset: MissionPreset): void {
    this.templatesOpen.set(false);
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
    this.assignmentDrafts.set({});
  }

  protected selectWorkflow(workflow: WorkflowTemplate): void {
    this.templatesOpen.set(false);
    this.forecastExpanded.set(false);
    this.selectedWorkflow.set(workflow);
    if (workflow === 'planner_dag' || workflow === 'multi_node') {
      this.selectedExecutionMode.set('task');
    }
    if (workflow === 'multi_node') {
      this.pinTarget();
      this.pinPrimary();
    }
  }

  protected toggleWorkspaces(nodeId: string): void {
    this.expandedWorkspaces.update(state => ({ ...state, [nodeId]: !state[nodeId] }));
  }

  protected writeInWorkspace(nodeId: string, workspaceId: string): void {
    const node = this.nodesById().get(nodeId);
    if (node?.status !== 'online' || !this.backend.snapshots()[nodeId]?.workspaces.some(ws => ws.id === workspaceId)) {
      this.notify('工作区暂不可用，请同步节点后再试', 'info');
      return;
    }
    if (nodeId !== this.resolvedNodeId() || workspaceId !== this.resolvedWorkspaceId()) this.keepPrompt();
    this.selectMissionNode(nodeId);
    this.selectMissionWorkspace(workspaceId);
    this.startWriting();
  }

  protected pinTarget(): void {
    if (!this.selectedNodeId()) this.selectedNodeId.set(this.resolvedNodeId());
    if (this.selectedWorkspaceId() === null && this.resolvedWorkspaceId()) this.selectedWorkspaceId.set(this.resolvedWorkspaceId());
  }

  protected selectMissionNode(nodeId: string): void {
    const previous = this.selectedWorkspaceMeta();
    const wasChosen = this.selectedWorkspaceId() !== null;
    if (this.resolvedNodeId() === nodeId && previous) {
      this.pinTarget();
      this.pinPrimary();
      return;
    }
    const workspaces = this.backend.snapshots()[nodeId]?.workspaces ?? [];
    const matches = matchingWorkspaces(workspaces, previous?.name);
    const existing = this.collaborating() ? this.assignmentDrafts()[nodeId]?.target : null;
    this.selectedNodeId.set(nodeId);
    this.selectedWorkspaceId.set(existing?.workspaceId ?? (matches.length === 1 ? matches[0].id : previous || wasChosen ? '' : null));
    this.selectedMcpProfileId.set('');
    if (existing) {
      this.assignmentDrafts.update(drafts => ({ ...drafts, [nodeId]: { selected: true, target: existing } }));
    } else if (!this.collaborating()) {
      this.assignmentDrafts.set({});
    }
    this.pinPrimary();
  }

  protected selectMissionWorkspace(workspaceId: string): void {
    const changed = workspaceId !== this.resolvedWorkspaceId();
    this.selectedWorkspaceId.set(workspaceId);
    this.pinTarget();
    if (changed && !this.collaborating()) this.assignmentDrafts.set({});
    if (changed && this.collaborating()) {
      const nodeId = this.resolvedNodeId();
      const workspace = this.selectedWorkspaceMeta();
      if (workspace) this.assignmentDrafts.update(drafts => ({
        ...drafts, [nodeId]: { selected: true, target: assignment(nodeId, workspace, drafts[nodeId]?.target.instruction) },
      }));
    }
    this.pinPrimary();
  }

  private pinPrimary(): void {
    const nodeId = this.resolvedNodeId();
    const workspace = this.selectedWorkspaceMeta();
    if (!this.collaborating() || !workspace || this.assignmentDrafts()[nodeId]) return;
    this.assignmentDrafts.update(drafts => ({
      ...drafts, [nodeId]: { selected: true, target: assignment(nodeId, workspace) },
    }));
  }

  protected setParticipant(row: Participant, selected: boolean, target = row.target): void {
    if (!selected && row.primary) {
      const next = this.nextPrimary();
      if (!next) return;
      this.selectMissionNode(next.node.id);
    }
    this.pinTarget();
    this.pinPrimary();
    this.assignmentDrafts.update(drafts => ({
      ...drafts, [row.node.id]: { selected, target },
    }));
  }

  protected chooseParticipantWorkspace(row: Participant, id: string): void {
    const workspace = row.workspaces.find(ws => ws.id === id);
    if (!workspace) return;
    if (row.primary) this.selectMissionWorkspace(id);
    this.setParticipant(row, true, assignment(row.node.id, workspace, row.target.instruction));
  }

  protected editAssignment(row: Participant, instruction: string): void {
    this.setParticipant(row, true, { ...row.target, instruction });
  }

  protected toggleAvailablePeers(): void {
    const selected = !this.allPeersSelected();
    const peers = selected ? this.availablePeers() : this.selectedParticipants().filter(row => !row.primary);
    for (const row of peers) this.setParticipant(row, selected);
  }

  protected discardRemovedPeers(): void {
    this.assignmentDrafts.update(drafts => Object.fromEntries(
      Object.entries(drafts).filter(([id]) => this.nodeNames().has(id))));
  }

  // Termexo reports the end of an Agent turn. Only its output tells the user
  // whether the work described in that turn actually succeeded.
  protected assignmentStatus(task: MissionTask, starting = false): string {
    if (task.status === 'completed') return task.resultSummary?.trim() ? '已回复' : '未收到摘要';
    if (task.status === 'queued') return task.lastError ? '核对启动状态' : '等待启动回执';
    if (task.status === 'pending') return task.lastError ? '未启动' : starting ? '正在连接' : '待派发';
    return this.statusLabel(task.status);
  }

  protected async copyCollaboration(mission: Mission, tasks: MissionTask[]): Promise<void> {
    const sections = (mission.collaborationTargets ?? []).map(target => {
      const task = tasks.find(t => t.assignedNodeId === target.nodeId);
      const name = this.nodeNames().get(target.nodeId) || target.nodeId;
      const result = task?.resultSummary?.trim() || task?.lastError || (task?.status === 'completed' ? '' : '暂无结果');
      return [name + ' · ' + (task ? this.assignmentStatus(task) : '未启动'),
        target.workspaceName + ' · ' + target.projectPath, target.instruction, result].filter(Boolean).join('\n');
    });
    await this.copyText('results-' + mission.id, [mission.title, mission.goalPrompt, ...sections].join('\n\n'), '已复制各机分工和结果');
  }

  protected taskTitle(task: MissionTask, mission: Mission): string {
    // Only shorten the three generated titles. Custom titles and stored values stay intact.
    if (mission.workflowTemplate !== 'implement_verify_review') return task.title;
    const match = /^\[(1\/3 实现|2\/3 测试验证|3\/3 L4 异构审查)\] (.+)$/s.exec(task.title);
    if (!match) return task.title;
    if (match[2] !== mission.title) return match[2];
    return match[1].replace(/^\d\/3 (?:L4 )?/, '');
  }

  protected dependencyHint(task: MissionTask, tasks: MissionTask[], mission: Mission): string {
    const dependencies = tasks.filter(t => task.dependsOn.includes(t.id) && t.status !== 'completed');
    const blocked = dependencies.find(t => t.status === 'failed' || t.status === 'cancelled');
    if (blocked) return '上游「' + this.taskTitle(blocked, mission) + '」' + this.statusLabel(blocked.status) + '，请先处理';
    if (!dependencies.length) return '未找到上游任务，请同步后再试';
    const more = dependencies.length > 1 ? '等 ' + dependencies.length + ' 项' : '';
    return '等待「' + this.taskTitle(dependencies[0], mission) + '」' + more + '完成';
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
    const local = kind === 'local';
    const vpn = kind === 'tailscale';
    const transport = local ? 'local' : 'lan';
    this.focusDialog('#node-address');
    if (this.nodeTransport() === transport && this.vpnPreset() === vpn) return;
    const hadToken = !!this.nodeToken();
    this.resetProbe();
    this.vpnPreset.set(vpn);
    this.nodeToken.set('');
    this.nodeTokenVisible.set(false);
    this.nodeAllowInsecureTls.set(false);
    if (!this.nodeName().trim() || this.nodeName() === '本机 Termexo') {
      this.nodeName.set(local ? '本机 Termexo' : '');
    }
    if (['local', 'lan', 'vpn'].includes(this.nodeTags())) this.nodeTags.set(local ? 'local' : vpn ? 'vpn' : 'lan');
    this.nodeTransport.set(transport);
    this.nodeEndpoint.set(local ? 'http://127.0.0.1:7421/mcp' : '');
    if (hadToken) this.configHint.set('已切换连接方式，请重新粘贴对应机器的配置或令牌。');
  }

  // Compare the snapshot by identity. A user can start editing the next task
  // (even just its target or workflow) while the previous request is pending.
  private readonly composerDraft = computed(() => ({
    title: this.missionTitle(), goal: this.missionGoal(), workflow: this.selectedWorkflow(),
    node: this.selectedNodeId(), workspace: this.selectedWorkspaceId(), assignments: this.assignmentDrafts(),
    routing: this.selectedRoutingMode(), difficulty: this.selectedDifficulty(), mode: this.selectedExecutionMode(),
    agent: this.selectedAgent(), tags: this.requiredTagsInput(), profile: this.selectedMcpProfileId(),
    depth: this.maxDepth(), concurrency: this.maxConcurrency(), total: this.maxSubagents(), isolate: this.isolateWorktree(),
  }));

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
      const action = this.launchBlocker()?.action;
      if (action === 'connect') this.openNewNodeModal();
      else if (action === 'capacity' || action === 'settings' || this.plannerIssue()) this.revealExecution();
      this.notify(issue, 'error');
      return;
    }
    const mcpProfile =
      this.availableMcpProfiles().find((p) => p.id === this.selectedMcpProfileId())?.id ||
      this.availableMcpProfiles().find((p) => p.name.toLowerCase() === 'termexo fleet')?.id ||
      null;
    const requiredNodeTags = parseTags(this.requiredTagsInput());
    this.launching.set(true);
    const submitted = this.composerDraft();
    const multi = this.collaborating();
    const targets = multi ? this.selectedParticipants().map(row => ({
      ...row.target, instruction: row.target.instruction.trim(),
    })) : [];
    const showCreated = (id: string) => {
      if (this.composerDraft() !== submitted) return;
      this.missionTitle.set('');
      this.missionGoal.set('');
      this.assignmentDrafts.set({});
      this.previousPrompt.set(null);
      this.templatesOpen.set(false);
      this.advancedComposerOpen.set(false);
      this.composerCollapsed.set(true);
      if (this.activeTab() === 'missions' && !this.dialogOpen()) this.locateMission(id);
    };
    try {
      const [mission, task] = await this.backend.createMission({
        title,
        goalPrompt: goal,
        nodeId,
        workspaceId,
        projectId: '',
        routingMode: this.selectedRoutingMode(),
        workflowTemplate: this.selectedWorkflow(),
        collaborationTargets: targets,
        requiredNodeTags,
        executionMode: this.selectedExecutionMode(),
        preferredTerminalId: null,
        difficulty:
          this.selectedDifficulty() === 'auto'
            ? null
            : (this.selectedDifficulty() as DifficultyTier),
        preferredAgent: this.selectedAgent() ? (this.selectedAgent() as AgentType) : null,
        guardrails: {
          maxDepth: multi ? 0 : this.maxDepth() ?? 2,
          maxConcurrency: this.maxConcurrency() ?? 4,
          maxSubagents: this.maxSubagents() ?? 12,
          isolateWorktreeByDefault: !multi && this.isolateWorktree(),
        },
        fleetMcpProfileId: multi ? null : mcpProfile,
        autoDispatch: true,
      }, id => {
        this.startingGroupId.set(id);
        showCreated(id);
      });
      if (this.startingGroupId() !== mission.id) showCreated(mission.id);
      if (multi) {
        const started = this.backend.tasks().filter(t => t.missionId === mission.id
          && !t.lastError && t.status !== 'pending' && t.status !== 'failed' && t.status !== 'cancelled').length;
        if (!this.backend.desktop) this.notify('已创建 ' + targets.length + ' 项模拟分工，未发送到真实节点', 'info');
        else if (started === targets.length) this.notify('已向 ' + started + ' 台机器下发任务');
        else this.notify('已确认启动 ' + started + '/' + targets.length + ' 项，请查看各机状态，只重试未启动的分工', 'info');
      } else if (task.lastError) {
        this.notify('任务已保存，启动未确认。请查看流水线并在原任务上重试，避免重复创建。', 'error');
      } else {
        this.notify(this.backend.desktop ? '任务已下发至 Termexo' : '已创建模拟任务，未向真实终端发送指令');
      }
    } catch (error) {
      this.notify(errorText(error), 'error');
    } finally {
      this.startingGroupId.set(null);
      this.launching.set(false);
    }
  }

  protected openMcpDrawer(): void {
    this.closeNavigation();
    this.mcpVisible.set(false);
    this.mcpRemote.set(false);
    this.mcpRemoteUrl.set(this.backend.overview().mcpRemoteUrl ?? '');
    this.mcpRemoteError.set('');
    this.mcpDrawerOpen.set(true);
    this.focusDialog('.modal-panel .mode-btn');
  }

  protected selectMcpTarget(remote: boolean): void {
    this.mcpVisible.set(false);
    this.mcpRemote.set(remote);
    if (remote) requestAnimationFrame(() => document.getElementById('remote-mcp-address')?.focus());
  }

  protected readonly mcpAddressChanged = computed(() =>
    this.mcpRemoteUrl().trim() !== (this.backend.overview().mcpRemoteUrl ?? ''));

  protected async saveMcpRemoteUrl(): Promise<void> {
    if (this.mcpRemoteSaving() || !this.mcpAddressChanged()) return;
    this.mcpVisible.set(false);
    this.mcpRemoteSaving.set(true);
    this.mcpRemoteError.set('');
    try {
      const url = await this.backend.saveMcpRemoteUrl(this.mcpRemoteUrl());
      this.mcpRemoteUrl.set(url ?? '');
      this.notify(url ? '远程 MCP 地址已保存' : '已移除远程 MCP 地址');
    } catch (error) {
      this.mcpRemoteError.set(errorText(error));
      document.getElementById('remote-mcp-address')?.focus();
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
      taskId: task.id,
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
      taskId: item.missionTaskId,
      nodeId: item.nodeId,
      terminalId: item.terminalId,
      title: item.title,
      model: item.detail,
      status: item.kind,
      branch: null,
    });
  }

  private async openTerminalStream(meta: Omit<TerminalDrawerState, 'text' | 'loading' | 'updatedAtMs' | 'error'>): Promise<void> {
    this.stopDrawerPolling();
    this.drawerSession++;
    this.drawerAutoRefresh.set(false);
    this.approvalSent.set(false);
    this.findInTerminal.set(false);
    this.terminalQuery.set('');
    this.scrolledBack.set(false);
    this.terminalDrawer.set({ ...meta, text: '', loading: false, updatedAtMs: 0, error: '' });
    this.focusDialog(this.drawerContext()?.offline || this.drawerContext()?.approval ? '.terminal-output' : '.drawer-term-input');
    if (['running', 'waiting_approval', 'waiting_input'].includes(meta.status)) {
      this.toggleDrawerAutoRefresh(false);
    }
    await this.refreshTerminalDrawer();
  }

  protected closeTerminalDrawer(): void {
    this.drawerSession++;
    this.stopDrawerPolling();
    this.drawerAutoRefresh.set(false);
    this.findInTerminal.set(false);
    this.terminalQuery.set('');
    this.terminalDrawer.set(null);
    this.restoreFocus();
  }

  protected toggleDrawerAutoRefresh(showNotice = true): void {
    const next = !this.drawerAutoRefresh();
    this.drawerAutoRefresh.set(next);
    if (next) {
      this.stopDrawerPolling();
      this.drawerPollTimer = setInterval(() => {
        const drawer = this.drawerContext();
        if (drawer) {
          // Keep the displayed decision stable while the user reviews it.
          if (drawer.reviewLocked || this.findInTerminal()) return;
          void this.refreshTerminalDrawer();
        } else {
          this.stopDrawerPolling();
        }
      }, 3000);
      if (showNotice) this.notify('已开启终端每 3 秒自动刷新', 'info');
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

  protected openTerminalFind(): void {
    this.findInTerminal.set(true);
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('.terminal-find-input');
      input?.focus();
      input?.select();
    });
  }

  protected closeTerminalFind(): void {
    this.findInTerminal.set(false);
    this.terminalQuery.set('');
    this.terminalOutputEl()?.nativeElement.focus({ preventScroll: true });
  }

  protected updateTerminalFind(value: string): void {
    this.terminalQuery.set(value);
    this.terminalMatchIndex.set(0);
    this.revealTerminalMatch();
  }

  protected moveTerminalMatch(delta: number): void {
    const match = this.terminalMatch();
    if (!match) return;
    this.terminalMatchIndex.set((match.index - 1 + delta + match.count) % match.count);
    this.revealTerminalMatch();
  }

  private revealTerminalMatch(): void {
    requestAnimationFrame(() => this.terminalOutputEl()?.nativeElement
      .querySelector('mark')?.scrollIntoView?.({ block: 'center', inline: 'nearest' }));
  }

  protected handleTerminalFindKey(event: KeyboardEvent): void {
    if (event.isComposing || event.key !== 'Enter') return;
    event.preventDefault();
    this.moveTerminalMatch(event.shiftKey ? -1 : 1);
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

  protected async refreshTerminalDrawer(manual = false): Promise<void> {
    const cur = this.terminalDrawer();
    if (!cur || cur.loading) return;
    const session = this.drawerSession;
    this.terminalDrawer.set({ ...cur, loading: true });
    try {
      const text = await this.backend.readTerminalTail(cur.nodeId, cur.terminalId);
      if (session !== this.drawerSession) return;
      if (manual || !this.drawerContext()?.approval) this.approvalSent.set(false);
      if (manual) {
        const key = this.terminalKey(cur.nodeId, cur.terminalId);
        this.sendErrors.update(errors => ({ ...errors, [key]: '' }));
      }
      this.terminalDrawer.set({ ...cur, text, error: '', loading: false, updatedAtMs: Date.now() });
      requestAnimationFrame(() => {
        if (session !== this.drawerSession) return;
        if (this.findInTerminal() && this.terminalQuery()) this.revealTerminalMatch();
        else if (!this.scrolledBack()) this.scrollTerminalToBottom();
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

  protected async sendReply(
    nodeId: string, terminalId: string | null, quickText?: string, decision?: 'allow' | 'deny',
  ): Promise<void> {
    if (!terminalId) return;
    if (this.nodesById().get(nodeId)?.status === 'offline') {
      this.notify('节点已离线，回复草稿已保留。请重新同步节点。', 'error');
      return;
    }
    const key = this.terminalKey(nodeId, terminalId);
    const draft = this.replyDrafts()[key] ?? '';
    const current = this.drawerContext();
    const drawer = current?.nodeId === nodeId && current.terminalId === terminalId ? current : null;
    const session = this.drawerSession;
    if (decision && !drawer?.command) return;
    if (drawer?.offline || drawer?.reviewPending || (drawer?.approval && (drawer.loading || drawer.error || !drawer.text || quickText))) return;
    if (drawer?.command && !decision) return;
    const text = decision ? (decision === 'allow' ? 'y' : '\x1b') : (quickText ?? draft).trim();
    if (!text || this.sending()[key]) return;
    this.sending.update(state => ({ ...state, [key]: true }));
    this.sendErrors.update(errors => ({ ...errors, [key]: '' }));
    try {
      await this.backend.replyTerminal(nodeId, terminalId, text, drawer?.approval
        ? { expectedOutput: drawer.text, submit: !decision } : undefined);
      if (!decision && !quickText && this.replyDrafts()[key] === draft) this.updateReplyDraft(key, '');
      const feedback = decision === 'allow' ? '已发送本次许可' : decision === 'deny' ? '已发送拒绝按键' : '已写入终端，请查看输出';
      this.notify(this.backend.desktop ? feedback : '预览 · 已模拟发送，未写入真实终端');
      if (drawer && session === this.drawerSession) {
        if (drawer.approval) this.approvalSent.set(true);
        if (!this.drawerAutoRefresh()) this.toggleDrawerAutoRefresh(false);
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
