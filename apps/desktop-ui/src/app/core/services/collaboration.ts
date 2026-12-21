import type {
  AccountModelSlot, AgentType, CollaborationTarget, DifficultyTier, FleetNode,
  FleetStateOverview, RoutingMode, TermexoWorkspaceSummary,
} from '../models/fleet.models';
import { accountIssue, rankSlots } from './route-preview';

export type AssignmentDrafts = Record<string, { selected: boolean; target: CollaborationTarget }>;

export interface Participant {
  node: FleetNode;
  primary: boolean;
  selected: boolean;
  target: CollaborationTarget;
  workspaces: TermexoWorkspaceSummary[];
  workspace?: TermexoWorkspaceSummary;
  slot?: AccountModelSlot;
  issue: string;
  differentName: boolean;
  free: number;
}

export function matchingWorkspaces(workspaces: TermexoWorkspaceSummary[], name?: string) {
  if (!name?.trim()) return [];
  return workspaces.filter(ws => ws.name.trim().toLowerCase() === name.trim().toLowerCase());
}

export function assignment(nodeId: string, workspace?: TermexoWorkspaceSummary, instruction = ''): CollaborationTarget {
  return {
    nodeId, workspaceId: workspace?.id ?? '', workspaceName: workspace?.name ?? '',
    projectPath: workspace?.projectPath ?? '', instruction,
  };
}

export function participants(
  state: FleetStateOverview, primaryId: string, origin: TermexoWorkspaceSummary | null,
  drafts: AssignmentDrafts, tier: DifficultyTier, routingMode: RoutingMode,
  preferredAgent: AgentType | null, tags: string[], now = Date.now(),
): Participant[] {
  const ordered = [...state.nodes].sort((a, b) => Number(b.id === primaryId) - Number(a.id === primaryId));
  return ordered.map(node => {
    const primary = node.id === primaryId;
    const draft = drafts[node.id];
    const workspaces = state.snapshots[node.id]?.workspaces ?? [];
    const matches = matchingWorkspaces(workspaces, origin?.name);
    const suggested = primary ? origin ?? undefined : matches.length === 1 ? matches[0] : undefined;
    const target = draft?.target ?? assignment(node.id, suggested);
    // A selected path belongs to the user's draft. A refresh must never redirect it.
    const workspace = workspaces.find(ws => ws.id === target.workspaceId
      && ws.name === target.workspaceName && ws.projectPath === target.projectPath);
    const slots = state.slots.filter(s => s.nodeId === node.id);
    const free = Math.max(0, node.maxConcurrency - slots.reduce((n, s) => n + s.activeCount, 0));
    const missing = tags.filter(tag => !node.tags.some(t => t.toLowerCase() === tag.toLowerCase()));
    const slot = workspace && rankSlots(state, tier, routingMode, {
      nodeId: node.id, workspaceId: workspace.id, executionMode: 'task',
      pinNode: true, preferredAgent, requiredNodeTags: tags,
    }, now)[0];
    let issue = '';
    if (node.status === 'offline') issue = '已离线，请检查连接后同步';
    else if (node.status === 'degraded') issue = node.lastError || '权限受限，请检查 MCP 设置';
    else if (!workspaces.length) issue = '请在该节点打开工作区后同步';
    else if (!workspace && target.workspaceId) issue = '工作区或路径已变更，请重新选择';
    else if (!workspace) issue = matches.length > 1 ? '同名工作区有多个，请选择路径' : '请选择该节点对应的工作区';
    else if (!workspace.projectPath.trim()) issue = '工作区未关联项目目录';
    else if (missing.length) issue = '缺少标签 ' + missing.join('、');
    else if (!free) issue = '并发已满，等待任务完成';
    else if (!slot) issue = accountIssue(slots, preferredAgent, now) || '请检查当前工作区和执行设置';
    return {
      node, primary, selected: primary || !!draft?.selected, target, workspaces,
      workspace, slot, issue, free,
      differentName: !primary && !!workspace && !matches.includes(workspace),
    };
  });
}
