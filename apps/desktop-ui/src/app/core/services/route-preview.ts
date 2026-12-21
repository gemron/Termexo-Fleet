import type {
  AccountModelSlot, AgentType, DifficultyTier, FleetStateOverview, RoutingMode,
} from '../models/fleet.models';

// Mirror fleet-router's first-attempt rules. The runtime rechecks availability at dispatch.
export function estimateTier(title: string, goal: string): DifficultyTier {
  const text = (title + '\n' + goal).toLowerCase();
  if (/review|audit|security|审查|评审|安全检查|交叉验证|验收/.test(text)) return 'L4';
  const length = Array.from(goal).length;
  if (length > 600 || /architect|refactor|concurrency|deadlock|race condition|migration|performance|memory leak|distributed|架构|重构|并发|死锁|性能|迁移|底层/.test(text)) return 'L3';
  if (length < 200 && /typo|readme|comment|format|lint|rename|copy|文案|注释|格式化|查看|列出/.test(text)) return 'L1';
  return 'L2';
}

interface Target {
  nodeId: string;
  workspaceId: string;
  preferredAgent: AgentType | null;
  requiredNodeTags: string[];
  executionMode: 'task' | 'terminal';
  pinNode?: boolean;
}

export function slotHealthy(slot: AccountModelSlot, now: number): boolean {
  return slot.health === 'healthy' ||
    (slot.health === 'rate_limited' && slot.cooldownUntilMs !== null && slot.cooldownUntilMs <= now);
}

function slotAvailable(slot: AccountModelSlot, now: number): boolean {
  return slotHealthy(slot, now) && slot.activeCount < Math.max(1, slot.maxConcurrency);
}

/** Keep the node cards, account filters and routing preview on the same capacity rules. */
export function summarizeSlots(state: FleetStateOverview, now = Date.now()) {
  const nodes = new Map(state.nodes.map(node => [node.id, { active: 0, total: 0, available: 0, unhealthy: 0 }]));
  const unhealthyIds = new Set<string>();
  const availableIds = new Set<string>();
  for (const slot of state.slots) {
    const node = nodes.get(slot.nodeId);
    const unhealthy = !slotHealthy(slot, now);
    if (unhealthy) unhealthyIds.add(slot.id);
    if (!node) continue;
    node.total++;
    node.active += slot.activeCount;
    if (unhealthy) node.unhealthy++;
  }
  const ready = new Set(state.nodes.filter(n => n.status === 'online' &&
    nodes.get(n.id)!.active < n.maxConcurrency).map(n => n.id));
  for (const slot of state.slots) {
    if (ready.has(slot.nodeId) && slotAvailable(slot, now)) {
      availableIds.add(slot.id);
      nodes.get(slot.nodeId)!.available++;
    }
  }
  return { nodes, unhealthyIds, availableIds };
}

export function availableSlots(state: FleetStateOverview): AccountModelSlot[] {
  const { availableIds } = summarizeSlots(state);
  return state.slots.filter(slot => availableIds.has(slot.id));
}

export function accountIssue(slots: AccountModelSlot[], preferredAgent: AgentType | null, now = Date.now()): string {
  if (!slots.length) return '未同步到账号，请在 Termexo 配置模型后同步';
  const matching = slots.filter(s => !preferredAgent || s.agentType === preferredAgent);
  if (!matching.length) return '未配置所选 Agent，请切换 Agent 或调整节点配置';
  if (matching.some(s => slotAvailable(s, now))) return '';
  if (matching.some(s => slotHealthy(s, now))) return '账号并发已满，请等待任务结束或切换节点';
  if (matching.every(s => s.health === 'auth_expired')) return '账号需重新登录，请在 Termexo 登录后同步';
  if (matching.every(s => s.health === 'rate_limited')) return '账号限流中，请稍后再试';
  if (matching.every(s => s.health === 'disabled')) return '账号已禁用，请检查账号状态';
  return '暂无可用账号，请检查登录和限流状态';
}

export function rankSlots(
  state: FleetStateOverview, tier: DifficultyTier, mode: RoutingMode, target?: Target, now = Date.now(),
): AccountModelSlot[] {
  const { nodes, snapshots, tasks, slots } = state;
  const origin = target && snapshots[target.nodeId]?.workspaces.find(w => w.id === target.workspaceId);
  if (target && !origin) return [];
  const load = new Map<string, number>();
  for (const slot of slots) {
    load.set(slot.nodeId, (load.get(slot.nodeId) ?? 0) + slot.activeCount);
  }
  const candidates: { slot: AccountModelSlot; score: number }[] = [];
  for (const node of nodes) {
    if (target?.pinNode && node.id !== target.nodeId) continue;
    const free = node.maxConcurrency - (load.get(node.id) ?? 0);
    if (node.status !== 'online' || free <= 0) continue;
    const snapshot = snapshots[node.id];
    let workspace = origin;
    if (target) {
      if (!snapshot || !target.requiredNodeTags.every(tag =>
        node.tags.some(t => t.toLowerCase() === tag.toLowerCase()))) continue;
      if (node.id !== target.nodeId) {
        const matches = snapshot.workspaces.filter(w =>
          w.name.trim().toLowerCase() === origin?.name.trim().toLowerCase());
        if (matches.length !== 1) continue;
        workspace = matches[0];
      }
    }
    for (const slot of slots) {
      if (slot.nodeId !== node.id || !slotAvailable(slot, now)) continue;
      if (target?.preferredAgent && slot.agentType !== target.preferredAgent) continue;
      if (target?.executionMode === 'terminal' && !snapshot.terminals.some(t =>
        t.live && t.workspaceId === workspace?.id && ['IDLE', 'COMPLETED'].includes(t.status)
        && t.agentType.toLowerCase() === slot.agentType
        && (!t.model || !slot.modelName || t.model.toLowerCase() === slot.modelName.toLowerCase())
        && (t.accountProfileId ?? null) === slot.accountProfileId
        && !tasks.some(task => task.assignedNodeId === node.id && task.termexoTerminalId === t.id
          && ['running', 'queued', 'waiting_input', 'waiting_approval'].includes(task.status))
      )) continue;
      const savings = 6 - Math.min(5, slot.costTier);
      const ideal = tier === 'L1' ? 2 : tier === 'L2' ? 3 : 5;
      const modeScore = mode === 'cost' ? savings * 120 + slot.qualityTier * 20
        : mode === 'quality' ? slot.qualityTier * 140 - slot.costTier * 10
        : 150 - Math.abs(slot.qualityTier - ideal) * 35 + savings * 30;
      const score = modeScore + slot.priority * 10 + free * 25 - slot.activeCount * 60
        + (slot.supportedTiers.includes(tier) ? 1000 : 0) - (slot.health === 'rate_limited' ? 50 : 0);
      candidates.push({ slot, score });
    }
  }

  const preferred = candidates.filter(c => c.slot.nodeId === target?.nodeId);
  const pool = preferred.length ? preferred : candidates;
  const exact = pool.filter(({ slot }) => !slot.supportedTiers.length || slot.supportedTiers.includes(tier));
  // Rust max_by_key keeps the last slot on a tie.
  return (exact.length ? exact : pool).sort((a, b) =>
    b.score - a.score || slots.indexOf(b.slot) - slots.indexOf(a.slot)).map(c => c.slot);
}
