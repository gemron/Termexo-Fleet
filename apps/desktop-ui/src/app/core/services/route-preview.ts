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
}

export function rankSlots(
  state: FleetStateOverview, tier: DifficultyTier, mode: RoutingMode, target?: Target,
): AccountModelSlot[] {
  const { nodes, snapshots, tasks, slots } = state;
  const origin = target && snapshots[target.nodeId]?.workspaces.find(w => w.id === target.workspaceId);
  if (target && !origin) return [];
  const now = Date.now();
  const load = new Map<string, number>();
  for (const slot of slots) {
    load.set(slot.nodeId, (load.get(slot.nodeId) ?? 0) + slot.activeCount);
  }
  const candidates: { slot: AccountModelSlot; score: number }[] = [];
  for (const node of nodes) {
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
      if (slot.nodeId !== node.id || slot.activeCount >= Math.max(1, slot.maxConcurrency)) continue;
      if (slot.health !== 'healthy' && !(slot.health === 'rate_limited'
          && slot.cooldownUntilMs !== null && slot.cooldownUntilMs <= now)) continue;
      if (target?.preferredAgent && slot.agentType !== target.preferredAgent) continue;
      if (target?.executionMode === 'terminal' && !snapshot.terminals.some(t =>
        t.live && t.workspaceId === workspace?.id && ['IDLE', 'COMPLETED', 'WAITING_INPUT'].includes(t.status)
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
