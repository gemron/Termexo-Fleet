use super::*;

pub(super) fn assignment_marker(task: &MissionTask) -> String {
    format!(
        "[Termexo Fleet · {}/{} · attempt {}]",
        task.mission_id, task.id, task.retry_count
    )
}

pub(super) fn existing_assignment<'a>(
    task: &MissionTask,
    board: &'a TermexoTaskBoardSnapshot,
    project_id: &str,
) -> Result<Option<&'a TermexoTaskRecord>, String> {
    if Some(&board.workspace_id) != task.assigned_workspace_id.as_ref() {
        return Err("返回的任务看板不属于指定工作区，已暂停下发".into());
    }
    let marker = assignment_marker(task);
    let mut matches = board.tasks.iter().filter(|remote| {
        if let Some(id) = &task.termexo_task_id {
            return remote.id == *id;
        }
        remote
            .description
            .as_deref()
            .and_then(|text| text.lines().next())
            == Some(marker.as_str())
    });
    let Some(remote) = matches.next() else {
        if task.termexo_task_id.is_some() {
            return Err("原任务卡已移除，请检查目标机器的任务看板".into());
        }
        return Ok(None);
    };
    if matches.next().is_some()
        || remote.workspace_id != board.workspace_id
        || remote.project_id != project_id
        || task
            .assigned_agent_type
            .as_ref()
            .is_none_or(|agent| remote.agent_type != agent.as_str())
    {
        return Err("已有任务与本次分工不一致，请核对目标机器的任务看板".into());
    }
    Ok(Some(remote))
}

/// Covers accidental duplicate registrations such as localhost vs. 127.0.0.1.
/// We cannot infer whether different LAN hostnames point at the same machine.
pub(super) fn endpoint_key(endpoint: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(endpoint.trim()) else {
        return endpoint.trim().trim_end_matches('/').to_owned();
    };
    if is_loopback_endpoint(endpoint) {
        let _ = url.set_host(Some("localhost"));
    }
    url.set_fragment(None);
    url.to_string().trim_end_matches('/').to_owned()
}

pub(super) fn same_project(left: &str, right: &str) -> bool {
    if left.is_empty() || right.is_empty() {
        return false;
    }
    if left == right {
        return true;
    }
    // Paths belong to the worker. Do not resolve them on the controller.
    if left.as_bytes().get(1) == Some(&b':') || left.starts_with("\\\\") {
        let normalize = |path: &str| path.replace('\\', "/").trim_end_matches('/').to_owned();
        normalize(left).eq_ignore_ascii_case(&normalize(right))
    } else {
        left.trim_end_matches('/') == right.trim_end_matches('/')
    }
}

pub(super) fn target_matches(target: &CollaborationTarget, ws: &TermexoWorkspaceSummary) -> bool {
    ws.id == target.workspace_id
        && ws.name == target.workspace_name
        && same_project(&ws.project_path, &target.project_path)
}

pub(super) fn pinned_target<'a>(
    mission: &'a Mission,
    task: &MissionTask,
) -> Result<Option<&'a CollaborationTarget>, String> {
    if mission.workflow_template != WorkflowTemplate::MultiNode {
        return Ok(None);
    }
    mission
        .collaboration_targets
        .iter()
        .find(|target| {
            Some(&target.node_id) == task.assigned_node_id.as_ref()
                && Some(&target.workspace_id) == task.assigned_workspace_id.as_ref()
        })
        .map(Some)
        .ok_or_else(|| "未找到原协作目标，已停止下发".to_owned())
}

impl FleetRuntime {
    pub(super) async fn collaboration_tasks(
        &self,
        mission: &Mission,
        difficulty: DifficultyTier,
        auto: bool,
        agent: Option<AgentType>,
    ) -> Result<Vec<MissionTask>, String> {
        let targets = &mission.collaboration_targets;
        if targets.len() < 2 || mission.goal_prompt.is_empty() {
            return Err("请填写共同目标，并选择至少两台节点".into());
        }
        if targets.len() > mission.guardrails.max_concurrency as usize {
            return Err("所选节点数超过并发上限，请减少节点或调高并发上限".into());
        }
        if !targets
            .iter()
            .any(|t| t.node_id == mission.node_id && t.workspace_id == mission.workspace_id)
        {
            return Err("协作目标需要包含当前节点和工作区".into());
        }
        let nodes = self.db.list_nodes()?;
        let slots = self.db.list_slots()?;
        let snapshots = self.snapshots.read().await;
        let mut endpoints = HashSet::new();
        let mut tasks = Vec::with_capacity(targets.len());
        for (index, target) in targets.iter().enumerate() {
            let node = nodes
                .iter()
                .find(|node| node.id == target.node_id)
                .ok_or("协作节点已移除，请重新选择")?;
            if !endpoints.insert(endpoint_key(&node.endpoint)) {
                return Err(format!(
                    "{} 与其他节点指向同一台 Termexo，请勿重复下发",
                    node.name
                ));
            }
            if node.status != NodeStatus::Online {
                return Err(format!("{} 不可用，请先检查连接和 MCP 权限", node.name));
            }
            if !snapshots.get(&node.id).is_some_and(|snapshot| {
                snapshot
                    .workspaces
                    .iter()
                    .any(|ws| target_matches(target, ws))
            }) {
                return Err(format!("{} 的工作区或路径已变化，请重新选择", node.name));
            }
            select_slot_across_fleet(
                std::slice::from_ref(node),
                &slots,
                &RouteRequest {
                    difficulty,
                    mode: mission.routing_mode,
                    preferred_node_id: Some(node.id.clone()),
                    required_node_tags: mission.required_node_tags.clone(),
                    preferred_agent: agent.clone(),
                    exclude_model_family: None,
                    now_ms: now_ms(),
                },
            )
            .map_err(|_| format!("{} 暂无符合条件的空闲账号，请同步后再试", node.name))?;

            let instruction = target.instruction.trim();
            let description = if instruction.is_empty() {
                mission.goal_prompt.clone()
            } else {
                format!(
                    "共同目标\n{}\n\n本机只负责以下分工\n{instruction}",
                    mission.goal_prompt
                )
            };
            let mut task = new_mission_task(
                mission,
                None,
                0,
                vec![],
                TaskRole::Worker,
                ExecutionMode::Task,
                None,
                format!("[{}] {}", node.name, mission.title),
                description,
                String::new(),
                difficulty,
                auto,
                agent.clone(),
                mission.required_node_tags.clone(),
                mission.created_at_ms + index as i64,
            );
            task.assigned_node_id = Some(node.id.clone());
            task.assigned_workspace_id = Some(target.workspace_id.clone());
            // An operator decides whether a failed assignment may repeat side effects.
            task.max_retries = 0;
            tasks.push(task);
        }
        Ok(tasks)
    }
}
