use super::*;
use fleet_connector::{NodeResources, TerminalReadResponse};
use tokio::sync::OwnedMutexGuard;

pub(super) struct ObservedTask {
    status: TaskStatus,
    updated_at_ms: i64,
    remote_id: Option<String>,
    pub remote: Option<TermexoTaskRecord>,
    pub output: Option<TerminalReadResponse>,
}

impl ObservedTask {
    pub fn current(&self, task: &MissionTask) -> bool {
        task.status == self.status
            && task.updated_at_ms == self.updated_at_ms
            && task.termexo_task_id == self.remote_id
    }
}

pub(super) struct Observation {
    resources: NodeResources,
    tasks: HashMap<String, ObservedTask>,
    board_error: Option<String>,
}

impl FleetRuntime {
    // Serialize the same worker's edits, removals and heartbeats without blocking
    // dispatch or reads from a different worker while a network request is pending.
    pub(super) async fn lock_node_sync(&self, id: &str) -> OwnedMutexGuard<()> {
        let gate = {
            let mut gates = self.node_sync.lock().await;
            gates.retain(|_, gate| Arc::strong_count(gate) > 1);
            gates.entry(id.to_owned()).or_default().clone()
        };
        gate.lock_owned().await
    }

    pub(super) fn check_node_endpoint(&self, id: &str, endpoint: &str) -> Result<(), String> {
        let key = endpoint_key(endpoint);
        for node in self.db.list_nodes()? {
            let same = endpoint_key(&node.endpoint) == key;
            if node.id != id && same {
                return Err(format!("此地址已连接为「{}」，请编辑已有节点", node.name));
            }
            if node.id == id
                && !same
                && self.db.list_tasks()?.iter().any(|task| {
                    task.assigned_node_id.as_deref() == Some(id)
                        && (task.status.is_active() || task.status == TaskStatus::Pending)
                })
            {
                return Err("该节点仍有未结束的任务，请先处理任务再更换地址".into());
            }
        }
        Ok(())
    }

    pub async fn sync_node(&self, node_id: &str) -> Result<FleetNode, String> {
        let _sync = self.lock_node_sync(node_id).await;
        let mut node = self
            .db
            .list_nodes()?
            .into_iter()
            .find(|node| node.id == node_id)
            .ok_or_else(|| format!("Node not found: {node_id}"))?;
        let result = async {
            let client = self.client_for_node(&node).await?;
            let check_board = node.status == NodeStatus::Degraded;
            let observation = self.observe_node(&node, &client, check_board).await?;
            Ok::<_, String>((client, observation))
        }
        .await;

        let _operation = self.operations.lock().await;
        match result {
            Ok((client, observation)) => self.sync_connected_node(node, &client, observation).await,
            Err(error) => {
                node.status = NodeStatus::Offline;
                node.last_error = Some(error.clone());
                self.db.save_node(&node)?;
                Err(error)
            }
        }
    }

    pub(super) async fn observe_node(
        &self,
        node: &FleetNode,
        client: &TermexoMcpClient,
        check_board: bool,
    ) -> Result<Observation, String> {
        let resources = client
            .resources()
            .await
            .map_err(|error| error.to_string())?;
        let mut boards = HashMap::new();
        let mut board_error = None;
        if check_board {
            if let Some(ws) = resources.workspaces.first() {
                match client.task_list(&ws.id).await {
                    Ok(board) => {
                        boards.insert(ws.id.clone(), Some(board));
                    }
                    Err(error) => {
                        board_error = Some(format!("无法读取任务看板，请在 Termexo「AI 操控 (MCP)」检查「任务」权限并重新同步。{error}"));
                    }
                }
            }
        }
        let mut tasks = HashMap::new();
        let active = self.db.list_tasks()?.into_iter().filter(|task| {
            task.assigned_node_id.as_deref() == Some(&node.id) && task.status.is_active()
        });
        let mut missions = None;
        for task in active {
            let remote = if let Some(id) = &task.termexo_task_id {
                if missions.is_none() {
                    missions = Some(self.db.list_missions()?);
                }
                let Some(mission) = missions
                    .as_ref()
                    .and_then(|list| list.iter().find(|mission| mission.id == task.mission_id))
                else {
                    continue;
                };
                find_remote_task(
                    client,
                    &task,
                    mission,
                    &resources.workspaces,
                    &mut boards,
                    id,
                )
                .await
            } else {
                None
            };
            let terminal = remote
                .as_ref()
                .and_then(|item| item.terminal_id.as_ref())
                .or(task.termexo_terminal_id.as_ref());
            // A running board task has its own state. Read the screen only when
            // finishing or diagnosing a wait, or when following a terminal directly.
            let needs_output = task.execution_mode == ExecutionMode::Terminal
                || remote.as_ref().is_some_and(|item| {
                    !matches!(item.execution_state.as_str(), "running" | "idle")
                });
            let output = match terminal {
                Some(id) if needs_output => client.terminal_read(id, Some(16_000)).await.ok(),
                _ => None,
            };
            tasks.insert(
                task.id,
                ObservedTask {
                    status: task.status,
                    updated_at_ms: task.updated_at_ms,
                    remote_id: task.termexo_task_id,
                    remote,
                    output,
                },
            );
        }
        if boards.values().any(Option::is_none) && board_error.is_none() {
            board_error =
                Some("任务看板同步失败，已保留上次进度。请检查工作区和任务权限后同步。".into());
        }
        Ok(Observation {
            resources,
            tasks,
            board_error,
        })
    }

    pub(super) async fn sync_connected_node(
        &self,
        mut node: FleetNode,
        client: &TermexoMcpClient,
        observation: Observation,
    ) -> Result<FleetNode, String> {
        let Observation {
            resources,
            tasks,
            board_error,
        } = observation;
        let NodeResources {
            workspaces,
            terminals,
            settings,
            warning,
        } = resources;
        let now = now_ms();
        node.status = if settings.is_none() || board_error.is_some() {
            NodeStatus::Degraded
        } else {
            NodeStatus::Online
        };
        node.last_heartbeat_ms = Some(now);
        node.last_error = warning.or(board_error);
        if let Some(settings) = &settings {
            let snapshots = self.snapshots.read().await;
            let previous = snapshots.get(&node.id).map(|snapshot| &snapshot.settings);
            self.sync_slots_from_settings(&node.id, settings, previous)?;
        }
        self.db.save_node(&node)?;
        self.snapshots.write().await.insert(
            node.id.clone(),
            NodeLiveSnapshot {
                node_id: node.id.clone(),
                workspaces,
                terminals: terminals.clone(),
                settings: settings.unwrap_or_default(),
                synced_at_ms: now,
            },
        );
        self.sync_running_tasks(&node, client, &terminals, tasks)
            .await?;
        Ok(node)
    }

    pub async fn sync_all_nodes(&self) -> Result<(), String> {
        stream::iter(self.db.list_nodes()?)
            .for_each_concurrent(8, |node| async move {
                // A failed node has already recorded its own reason. Keep going.
                let _ = self.sync_node(&node.id).await;
            })
            .await;
        for mission in self.db.list_missions()? {
            if mission.status == MissionStatus::Running {
                if mission.workflow_template == WorkflowTemplate::MultiNode {
                    // Never replay a failed or ambiguous user assignment on a timer.
                    let _operation = self.operations.lock().await;
                    self.reconcile_mission(&mission.id).await?;
                } else {
                    self.advance_mission_dag(&mission.id).await?;
                }
            }
        }
        Ok(())
    }
}
