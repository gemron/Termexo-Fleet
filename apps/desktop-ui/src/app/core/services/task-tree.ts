import type { MissionTask } from '../models/fleet.models';

export interface TaskTreeRow {
  task: MissionTask;
  childCount: number;
  collapsed: boolean;
  indent: number;
}

/** Preserve the backend order within a branch. Traverse hidden children so the
 * orphan fallback never promotes a folded descendant to a second root. */
export function visibleTaskTree(tasks: MissionTask[], folded: ReadonlySet<string>): TaskTreeRow[] {
  const children = new Map<string, MissionTask[]>();
  const ids = new Set(tasks.map(task => task.id));
  for (const task of tasks) {
    if (!task.parentTaskId) continue;
    const siblings = children.get(task.parentTaskId) ?? [];
    siblings.push(task);
    children.set(task.parentTaskId, siblings);
  }
  const rows: TaskTreeRow[] = [];
  const seen = new Set<string>();
  const visit = (task: MissionTask, depth = 0, hidden = false) => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    const branch = children.get(task.id) ?? [];
    const collapsed = branch.length > 0 && folded.has(task.id);
    if (!hidden) rows.push({ task, childCount: branch.length, collapsed, indent: Math.min(depth, 4) });
    for (const child of branch) visit(child, depth + 1, hidden || collapsed);
  };
  for (const task of tasks) if (!task.parentTaskId || !ids.has(task.parentTaskId)) visit(task);
  // A partial or cyclic snapshot should not lose entire branches.
  for (const task of tasks) visit(task);
  return rows;
}
