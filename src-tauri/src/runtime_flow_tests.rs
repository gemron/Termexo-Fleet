use super::*;
use axum::{extract::State, routing::post, Json, Router};
use std::sync::Mutex as StdMutex;
use tokio::net::TcpListener;

#[derive(Default)]
struct Mock {
    workspace: &'static str,
    creates: StdMutex<Vec<Value>>,
    executions: StdMutex<u32>,
    board_reads: StdMutex<Vec<String>>,
    state: StdMutex<&'static str>,
    writes: StdMutex<u32>,
    last_write: StdMutex<Value>,
    stops: StdMutex<u32>,
}

async fn mcp(State(mock): State<Arc<Mock>>, Json(body): Json<Value>) -> Json<Value> {
    let id = &body["id"];
    let method = body["method"].as_str().unwrap();
    if method == "initialize" {
        return Json(
            json!({"jsonrpc":"2.0","id":id,"result":{"protocolVersion":"2025-11-25","capabilities":{}}}),
        );
    }
    if method == "notifications/initialized" {
        return Json(json!({}));
    }
    if method == "tools/list" {
        return Json(json!({"jsonrpc":"2.0","id":id,"result":{"tools":[
            {"name":"task_create","inputSchema":{"properties":{"accountProfileId":{},"mcpProfileIds":{}}}}
        ]}}));
    }
    let args = &body["params"]["arguments"];
    let status = *mock.state.lock().unwrap();
    let remote = |task_id: &str, execution_state: &str| {
        json!({
            "id":task_id, "workspaceId":mock.workspace, "projectId":"p", "title":"audit",
            "stage":if execution_state == "idle" { "todo" } else { "executing" },
            "executionState":if execution_state == "interrupted" { "waiting" } else { execution_state }, "promptDeliveryState":"delivered",
            "agentType":"codex", "modelName":"gpt-5.4", "terminalId":"term",
            "lastTerminalStatus": if execution_state == "waiting" { Some("RATE_LIMITED") } else { None },
            "outputTail": if execution_state == "completed" { Some("finished") } else { None }
        })
    };
    let payload = match body["params"]["name"].as_str().unwrap() {
        "workspace_list" => {
            if status == "slow" {
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
            let path = if status == "moved" {
                "D:/other"
            } else {
                "D:/fleet-flow-test-no-repository"
            };
            let workspace = json!({"id":mock.workspace,"name":"audit","projectPath":path,"terminalIds":["term"]});
            if mock.workspace == "remote-ws" {
                json!([{"id":"unrelated","name":"unrelated repo","projectPath":"D:/unrelated","terminalIds":[]}, workspace])
            } else {
                json!([workspace])
            }
        }
        "settings_get" if status == "limited" => {
            return Json(json!({"jsonrpc":"2.0","id":id,"result":{
                "isError":true,"content":[{"type":"text","text":"MCP access to this tool is disabled"}]
            }}));
        }
        "settings_get" => json!({"mcpProfiles":[{"id":"mcp-fleet","name":"Termexo Fleet"}]}),
        "terminal_list" => {
            json!([{"id":"term","workspaceId":mock.workspace,"name":"audit terminal",
            "agentType":"codex","status": match status {
                "completed" | "echo" | "answer" => "COMPLETED", "stop-ok" => "STOPPED",
                "input" => "WAITING_INPUT", "approval" => "WAITING_APPROVAL", _ => "IDLE"
            },
            "model":"gpt-5.4","live":true}])
        }
        "terminal_write" => {
            *mock.writes.lock().unwrap() += 1;
            *mock.last_write.lock().unwrap() = args.clone();
            if status == "prompt-changes" {
                *mock.state.lock().unwrap() = "approval";
            }
            json!({})
        }
        "terminal_read" => {
            json!({"sequence": match status { "echo" => 2, "answer" => 3, _ => 1 }, "data": match status {
                "waiting" => "rate limit exceeded",
                "approval" => "review this command",
                "echo" => "• Previous answer\nWorked for 3s\n› New task\n• Working (0s • esc to interrupt)\n› Ask Codex to do anything",
                "answer" => "• Previous answer\nWorked for 3s\n› New task\n• Latest answer\nWorked for 2s\n› Ask Codex to do anything",
                _ => "finished"
            }})
        }
        "task_list" => {
            let ws = args["workspaceId"].as_str().unwrap();
            mock.board_reads.lock().unwrap().push(ws.to_owned());
            let tasks: Vec<_> = if ws == mock.workspace {
                mock.creates
                    .lock()
                    .unwrap()
                    .iter()
                    .enumerate()
                    .map(|(i, request)| {
                        let mut task = remote(&format!("t{}", i + 1), status);
                        task["description"] = request["description"].clone();
                        task
                    })
                    .collect()
            } else {
                vec![]
            };
            let path = if status == "wrong-project" {
                "D:/audit"
            } else {
                "D:/fleet-flow-test-no-repository"
            };
            json!({"workspaceId":ws,"projects":[{"id":"p","workspaceId":ws,"name":"audit","path":path}],"tasks":tasks})
        }
        "task_create" => {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let mut creates = mock.creates.lock().unwrap();
            creates.push(args.clone());
            if status == "lost-create-response" {
                return Json(json!({"jsonrpc":"2.0","id":id,"result":{
                    "isError":true,"content":[{"type":"text","text":"Response lost after create"}]
                }}));
            }
            remote(&format!("t{}", creates.len()), "idle")
        }
        "task_execute" if status == "idle" => {
            return Json(json!({"jsonrpc":"2.0","id":id,"result":{
                "isError":true,"content":[{"type":"text","text":"The worker did not start the task"}]
            }}));
        }
        "task_execute" => {
            *mock.executions.lock().unwrap() += 1;
            if status == "lost-start-response" {
                *mock.state.lock().unwrap() = "running";
                return Json(json!({"jsonrpc":"2.0","id":id,"result":{
                    "isError":true,"content":[{"type":"text","text":"Start response lost"}]
                }}));
            }
            remote(args["taskId"].as_str().unwrap(), "running")
        }
        "task_stop" => {
            *mock.stops.lock().unwrap() += 1;
            if matches!(status, "stop-ok" | "waiting") {
                return Json(
                    json!({"jsonrpc":"2.0","id":id,"result":{"isError":false,"structuredContent":remote(args["taskId"].as_str().unwrap(),"stopped")}}),
                );
            }
            return Json(json!({"jsonrpc":"2.0","id":id,"result":{
                "isError":true,"content":[{"type":"text","text":"Stop rejected by worker"}]
            }}));
        }
        _ => json!({}),
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":{"isError":false,"structuredContent":payload}}))
}

fn runtime() -> Arc<FleetRuntime> {
    Arc::new(FleetRuntime {
        db: Arc::new(FleetDatabase::open(":memory:".into()).unwrap()),
        operations: Mutex::new(()),
        node_sync: Mutex::new(HashMap::new()),
        terminal_inputs: Default::default(),
        snapshots: RwLock::new(HashMap::new()),
        attention: RwLock::new(Vec::new()),
        token_cache: RwLock::new(HashMap::new()),
        mcp_token: "test".into(),
        mcp_url: RwLock::new("http://127.0.0.1:7425/mcp".into()),
        mcp_server: RwLock::new(None),
    })
}

async fn add_node(runtime: &FleetRuntime, node: &str, workspace: &'static str) -> Arc<Mock> {
    let mock = Arc::new(Mock {
        workspace,
        state: StdMutex::new("running"),
        ..Mock::default()
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route("/mcp", post(mcp))
        .with_state(mock.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    runtime
        .token_cache
        .write()
        .await
        .insert(node.into(), "test".into());
    runtime
        .db
        .save_node(&FleetNode {
            id: node.into(),
            name: node.into(),
            transport_type: TransportType::Local,
            endpoint: format!("http://{addr}/mcp"),
            allow_insecure_tls: false,
            status: NodeStatus::Online,
            tags: vec![node.into()],
            max_concurrency: 8,
            last_heartbeat_ms: None,
            last_error: None,
        })
        .unwrap();
    runtime
        .db
        .save_slot(&AccountModelSlot {
            id: format!("slot-{node}"),
            node_id: node.into(),
            label: "audit".into(),
            agent_type: AgentType::Codex,
            account_profile_id: None,
            model_profile_id: None,
            model_family: "openai".into(),
            model_name: "gpt-5.4".into(),
            supported_tiers: vec![
                DifficultyTier::L1,
                DifficultyTier::L2,
                DifficultyTier::L3,
                DifficultyTier::L4,
            ],
            cost_tier: 1,
            quality_tier: 5,
            max_concurrency: 8,
            active_count: 0,
            priority: 10,
            health: SlotHealth::Healthy,
            cooldown_until_ms: None,
        })
        .unwrap();
    runtime.sync_node(node).await.unwrap();
    mock
}

fn input(workflow: WorkflowTemplate, mode: ExecutionMode) -> CreateMissionInput {
    CreateMissionInput {
        title: "Audit flow".into(),
        goal_prompt: "Perform harmless check".into(),
        node_id: "primary".into(),
        workspace_id: "local-ws".into(),
        project_id: String::new(),
        routing_mode: RoutingMode::Balanced,
        workflow_template: workflow,
        collaboration_targets: vec![],
        required_node_tags: vec![],
        execution_mode: mode,
        preferred_terminal_id: None,
        difficulty: Some(DifficultyTier::L2),
        preferred_agent: None,
        guardrails: GuardrailPolicy {
            isolate_worktree_by_default: false,
            ..Default::default()
        },
        fleet_mcp_profile_id: None,
        auto_dispatch: true,
    }
}

fn task(runtime: &FleetRuntime, id: &str) -> MissionTask {
    runtime
        .db
        .list_tasks()
        .unwrap()
        .into_iter()
        .find(|t| t.id == id)
        .unwrap()
}

fn collaboration_input() -> CreateMissionInput {
    let mut request = input(WorkflowTemplate::MultiNode, ExecutionMode::Task);
    request.collaboration_targets = [
        ("primary", "local-ws", "frontend"),
        ("remote", "remote-ws", "backend"),
    ]
    .into_iter()
    .map(|(node, workspace, instruction)| CollaborationTarget {
        node_id: node.into(),
        workspace_id: workspace.into(),
        workspace_name: "audit".into(),
        project_path: "D:/fleet-flow-test-no-repository".into(),
        instruction: instruction.into(),
    })
    .collect();
    request
}

#[tokio::test]
async fn a_mission_saved_before_collaboration_keeps_its_original_workflow() {
    let runtime = runtime();
    add_node(&runtime, "primary", "local-ws").await;
    let mut request = input(WorkflowTemplate::ImplementVerifyReview, ExecutionMode::Task);
    request.auto_dispatch = false;
    let (mission, _) = runtime.create_mission(request).await.unwrap();
    let mut legacy = serde_json::to_value(&mission).unwrap();
    assert!(legacy.get("collaborationTargets").is_none());
    let restored: Mission = serde_json::from_value(legacy.clone()).unwrap();
    assert!(restored.collaboration_targets.is_empty());
    assert_eq!(
        restored.workflow_template,
        WorkflowTemplate::ImplementVerifyReview
    );
    legacy.as_object_mut().unwrap().remove("workflowTemplate");
    assert_eq!(
        serde_json::from_value::<Mission>(legacy)
            .unwrap()
            .workflow_template,
        WorkflowTemplate::Direct
    );
}

#[tokio::test]
async fn lost_execution_receipt_is_reconciled_without_sending_a_second_start() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    *b.state.lock().unwrap() = "lost-start-response";
    let (group, _) = runtime.create_mission(collaboration_input()).await.unwrap();
    let queued = runtime
        .mission_tasks(&group.id)
        .unwrap()
        .into_iter()
        .find(|task| task.status == TaskStatus::Queued)
        .unwrap();
    assert_eq!(queued.assigned_node_id.as_deref(), Some("remote"));
    assert!(queued.termexo_task_id.is_some() && queued.last_error.is_some());
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(task(&runtime, &queued.id).status, TaskStatus::Running);
    *a.state.lock().unwrap() = "completed";
    *b.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(
        mission(&runtime, &group.id).status,
        MissionStatus::Completed
    );
    assert!(task(&runtime, &queued.id).last_error.is_none());
    for node in [a, b] {
        assert_eq!(node.creates.lock().unwrap().len(), 1);
        assert_eq!(*node.executions.lock().unwrap(), 1);
    }
}

#[tokio::test]
async fn multi_node_dispatches_exactly_once_and_reconciles_both_workers() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    let (mission, _) = runtime.create_mission(collaboration_input()).await.unwrap();
    assert_eq!(mission.status, MissionStatus::Running);
    for (mock, own, other) in [(&a, "frontend", "backend"), (&b, "backend", "frontend")] {
        let creates = mock.creates.lock().unwrap();
        assert_eq!(creates.len(), 1);
        assert_eq!(creates[0]["workspaceId"], mock.workspace);
        let description = creates[0]["description"].as_str().unwrap();
        assert!(description.contains(own));
        assert!(!description.contains(other) && !description.contains("parent_token"));
    }
    *a.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(
        self::mission(&runtime, &mission.id).status,
        MissionStatus::Running
    );
    *b.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(
        self::mission(&runtime, &mission.id).status,
        MissionStatus::Completed
    );
    assert!(runtime
        .db
        .list_slots()
        .unwrap()
        .iter()
        .all(|slot| slot.active_count == 0));
    assert!(runtime
        .advance_mission_dag(&mission.id)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(a.creates.lock().unwrap().len(), 1);
    assert_eq!(b.creates.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_stale_or_duplicate_target_never_creates_a_partial_group() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    for change in 0..6 {
        let mut request = collaboration_input();
        match change {
            0 => request.collaboration_targets.truncate(1),
            1 => request.collaboration_targets[1] = request.collaboration_targets[0].clone(),
            2 => request.collaboration_targets[1].project_path = "D:/unrelated".into(),
            3 => request.required_node_tags = vec!["remote".into()],
            4 => request.guardrails.max_concurrency = 1,
            _ => request.execution_mode = ExecutionMode::Terminal,
        }
        assert!(runtime.create_mission(request).await.is_err());
    }
    assert!(runtime.db.list_missions().unwrap().is_empty());
    assert!(a.creates.lock().unwrap().is_empty() && b.creates.lock().unwrap().is_empty());
    let endpoint = runtime.db.list_nodes().unwrap()[0]
        .endpoint
        .replace("127.0.0.1", "localhost");
    assert!(runtime
        .check_node_endpoint("third", &format!("{endpoint}/"))
        .is_err());
}

#[tokio::test]
async fn moved_or_unavailable_project_stays_pinned_and_never_replays_on_refresh() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    *b.state.lock().unwrap() = "moved";
    let (group, _) = runtime.create_mission(collaboration_input()).await.unwrap();
    let pending = runtime
        .mission_tasks(&group.id)
        .unwrap()
        .into_iter()
        .find(|t| t.status == TaskStatus::Pending)
        .unwrap();
    assert_eq!(pending.assigned_node_id.as_deref(), Some("remote"));
    assert!(pending.last_error.as_deref().unwrap().contains("路径"));
    *b.state.lock().unwrap() = "wrong-project";
    assert!(runtime.dispatch_task(&pending.id).await.is_err());
    *b.state.lock().unwrap() = "limited";
    runtime.sync_all_nodes().await.unwrap();
    assert!(runtime.dispatch_task(&pending.id).await.is_err());
    *b.state.lock().unwrap() = "running";
    runtime.sync_all_nodes().await.unwrap();
    assert!(b.creates.lock().unwrap().is_empty());
    runtime.dispatch_task(&pending.id).await.unwrap();
    assert_eq!(a.creates.lock().unwrap().len(), 1);
    assert_eq!(b.creates.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn recovery_finds_the_existing_card_when_the_create_response_was_lost() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    *b.state.lock().unwrap() = "lost-create-response";
    let (group, _) = runtime.create_mission(collaboration_input()).await.unwrap();
    let pending = runtime
        .mission_tasks(&group.id)
        .unwrap()
        .into_iter()
        .find(|task| task.status == TaskStatus::Pending)
        .unwrap();
    assert!(pending.termexo_task_id.is_none());
    *b.state.lock().unwrap() = "idle";
    assert!(runtime.dispatch_task(&pending.id).await.is_err());
    let recovered = task(&runtime, &pending.id);
    assert_eq!(recovered.termexo_task_id.as_deref(), Some("t1"));
    runtime.sync_all_nodes().await.unwrap();
    *b.state.lock().unwrap() = "running";
    runtime.dispatch_task(&pending.id).await.unwrap();
    assert_eq!(b.creates.lock().unwrap().len(), 1);
    assert_eq!(a.creates.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn partial_execute_failure_can_resume_the_same_board_card_without_repeating_other_nodes() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    let b = add_node(&runtime, "remote", "remote-ws").await;
    *b.state.lock().unwrap() = "idle";
    let (group, _) = runtime.create_mission(collaboration_input()).await.unwrap();
    runtime.sync_all_nodes().await.unwrap();
    let pending = runtime
        .mission_tasks(&group.id)
        .unwrap()
        .into_iter()
        .find(|t| t.status == TaskStatus::Pending)
        .unwrap();
    assert!(pending.last_error.is_some());
    *b.state.lock().unwrap() = "running";
    let resumed = runtime.dispatch_task(&pending.id).await.unwrap();
    assert_eq!(resumed.termexo_task_id, pending.termexo_task_id);
    assert_eq!(a.creates.lock().unwrap().len(), 1);
    assert_eq!(b.creates.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_limited_node_reports_why_and_recovers_without_losing_the_workspace() {
    let runtime = runtime();
    let a = add_node(&runtime, "primary", "local-ws").await;
    *a.state.lock().unwrap() = "limited";
    let node = runtime.sync_node("primary").await.unwrap();
    assert_eq!(node.status, NodeStatus::Degraded);
    let probe = runtime
        .probe_saved_node(&node.id, &node.endpoint, false)
        .await
        .unwrap();
    assert!(probe.reachable && !probe.supports_account_routing);
    assert!(probe.error.unwrap().contains("设置"));
    assert_eq!(runtime.snapshots.read().await[&node.id].workspaces.len(), 1);
    *a.state.lock().unwrap() = "running";
    let node = runtime.sync_node("primary").await.unwrap();
    assert!(node.last_error.is_none() && node.status == NodeStatus::Online);
}

#[tokio::test]
async fn a_slow_worker_does_not_lock_the_entire_fleet() {
    let runtime = runtime();
    let slow = add_node(&runtime, "primary", "local-ws").await;
    add_node(&runtime, "remote", "remote-ws").await;
    *slow.state.lock().unwrap() = "slow";
    let syncing = runtime.clone();
    let job = tokio::spawn(async move { syncing.sync_node("primary").await });
    tokio::time::sleep(Duration::from_millis(60)).await;
    tokio::time::timeout(Duration::from_millis(450), runtime.sync_node("remote"))
        .await
        .expect("fast node was blocked by the other worker")
        .unwrap();
    job.await.unwrap().unwrap();
}

#[test]
fn results_prefer_a_complete_answer_and_do_not_copy_the_parent_token() {
    let text = "› instructions\n  parent_token: SECRET\n• Finished the review\n  All tests pass\n\nWorked for 3s • 12:01\n› Ask Codex to do anything\n← for agents";
    assert_eq!(
        task_summary(
            Some(&AgentType::Codex),
            Some("noisy tail"),
            Some(text),
            "SECRET"
        ),
        Some("Finished the review\n  All tests pass".into())
    );
    assert_eq!(
        task_summary(None, Some("result SECRET"), None, "SECRET"),
        Some("result [已隐藏]".into())
    );
}

#[test]
fn refreshing_default_models_tracks_sign_in_and_keeps_tuning_and_reservations() {
    let runtime = runtime();
    let settings = |auth: bool| {
        serde_json::from_value::<TermexoSettingsSnapshot>(json!({
        "modelProfiles":[{"id":"default","name":"Codex","provider":"openai","isDefault":true,
            "hasCredential":false,"codexEnabled":true,"claudeEnabled":false,"codexModel":""}],
        "accountProfiles":[{"id":"system","name":"CLI","agentType":"codex","authenticated":auth,"isDefault":true}]
    })).unwrap()
    };
    let out = settings(false);
    let signed_in = settings(true);
    runtime.sync_slots_from_settings("a", &out, None).unwrap();
    let mut slot = runtime.db.list_slots().unwrap().pop().unwrap();
    assert_eq!(slot.health, SlotHealth::AuthExpired);
    assert!(slot.model_name.is_empty());
    slot.priority = 55;
    slot.active_count = 1;
    slot.model_name = "codex".into();
    runtime.db.save_slot(&slot).unwrap();
    runtime
        .sync_slots_from_settings("a", &signed_in, Some(&out))
        .unwrap();
    let slot = runtime.db.list_slots().unwrap().pop().unwrap();
    assert_eq!(slot.health, SlotHealth::Healthy);
    assert!(slot.model_name.is_empty() && slot.priority == 55 && slot.active_count == 1);
    runtime
        .sync_slots_from_settings("a", &TermexoSettingsSnapshot::default(), Some(&signed_in))
        .unwrap();
    assert_eq!(
        runtime.db.list_slots().unwrap()[0].health,
        SlotHealth::Disabled
    );
    runtime
        .sync_slots_from_settings("a", &signed_in, Some(&TermexoSettingsSnapshot::default()))
        .unwrap();
    let mut restored = runtime.db.list_slots().unwrap().pop().unwrap();
    assert_eq!(restored.health, SlotHealth::Healthy);
    assert_eq!((restored.priority, restored.active_count), (55, 1));
    restored.health = SlotHealth::RateLimited;
    restored.cooldown_until_ms = Some(now_ms() - 1);
    runtime.db.save_slot(&restored).unwrap();
    runtime
        .sync_slots_from_settings("a", &signed_in, Some(&signed_in))
        .unwrap();
    assert_eq!(
        runtime.db.list_slots().unwrap()[0].health,
        SlotHealth::Healthy
    );
    let mut custom = out.clone();
    custom.model_profiles[0].has_credential = true;
    restored.health = SlotHealth::AuthExpired;
    restored.cooldown_until_ms = None;
    runtime.db.save_slot(&restored).unwrap();
    runtime
        .sync_slots_from_settings("a", &custom, Some(&custom))
        .unwrap();
    assert_eq!(
        runtime.db.list_slots().unwrap()[0].health,
        SlotHealth::AuthExpired
    );
    runtime
        .sync_slots_from_settings("a", &custom, Some(&out))
        .unwrap();
    assert_eq!(
        runtime.db.list_slots().unwrap()[0].health,
        SlotHealth::Healthy
    );
}

fn mission(runtime: &FleetRuntime, id: &str) -> Mission {
    runtime
        .db
        .list_missions()
        .unwrap()
        .into_iter()
        .find(|m| m.id == id)
        .unwrap()
}

#[tokio::test]
async fn inbox_distinguishes_nodes_and_preserves_wait_start_until_kind_changes() {
    let runtime = runtime();
    let first = add_node(&runtime, "primary", "local-ws").await;
    let second = add_node(&runtime, "remote", "remote-ws").await;
    *first.state.lock().unwrap() = "input";
    *second.state.lock().unwrap() = "input";
    runtime.sync_all_nodes().await.unwrap();
    let items = runtime.overview().await.unwrap().attention;
    assert_eq!(items.len(), 2);
    assert_ne!(items[0].id, items[1].id);
    for item in runtime.attention.write().await.iter_mut() {
        item.detected_at_ms = 42;
    }
    *first.state.lock().unwrap() = "approval";
    runtime.sync_all_nodes().await.unwrap();
    for item in runtime.overview().await.unwrap().attention {
        assert_eq!(item.detected_at_ms == 42, item.node_id == "remote");
    }
}

#[tokio::test]
async fn probe_reuses_saved_token_only_for_original_endpoint() {
    let runtime = runtime();
    add_node(&runtime, "primary", "local-ws").await;
    let node = runtime.db.list_nodes().unwrap().pop().unwrap();
    let probe = runtime
        .probe_saved_node(&node.id, &node.endpoint, false)
        .await
        .unwrap();
    assert!(probe.reachable);
    assert!(runtime
        .probe_saved_node(&node.id, "http://localhost:7421", false)
        .await
        .is_err());
}

#[tokio::test]
async fn a_new_approval_interrupts_a_paste_before_enter() {
    let runtime = runtime();
    let node = add_node(&runtime, "primary", "ws").await;
    *node.state.lock().unwrap() = "prompt-changes";
    let error = runtime
        .reply_terminal("primary", "term", "hello", true, None)
        .await
        .unwrap_err();
    assert!(error.contains("未发送回车"));
    assert_eq!(*node.writes.lock().unwrap(), 1);
    assert_eq!(
        *node.last_write.lock().unwrap(),
        json!({"terminalId":"term","data":"\x1b[200~hello\x1b[201~","submit":false})
    );
}

#[tokio::test]
async fn interrupted_task_stays_actionable_until_the_remote_board_resumes() {
    let runtime = runtime();
    let node = add_node(&runtime, "primary", "local-ws").await;
    let (_, launched) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Task))
        .await
        .unwrap();
    *node.state.lock().unwrap() = "interrupted";
    runtime.sync_all_nodes().await.unwrap();
    let items = runtime.attention.read().await.clone();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].mission_task_id.as_ref(), Some(&launched.id));
    assert_eq!(items[0].kind, AttentionKind::WaitingInput);
    *node.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    assert!(runtime.attention.read().await.is_empty());
}

#[tokio::test]
async fn only_the_reviewed_terminal_prompt_accepts_an_approval_key() {
    let runtime = runtime();
    let node = add_node(&runtime, "primary", "ws").await;
    *node.state.lock().unwrap() = "approval";
    let prompt = Some("review this command");
    for (message, expected) in [
        ("continue", None),
        ("y", Some("old prompt")),
        ("y", Some("")),
    ] {
        assert!(runtime
            .reply_terminal("primary", "term", message, true, expected)
            .await
            .is_err());
    }
    assert_eq!(*node.writes.lock().unwrap(), 0);
    runtime
        .reply_terminal("primary", "term", "\u{1b}", false, prompt)
        .await
        .unwrap();
    assert_eq!(
        *node.last_write.lock().unwrap(),
        json!({"terminalId":"term","data":"\u{1b}","submit":false})
    );
    *node.state.lock().unwrap() = "input";
    assert!(runtime
        .reply_terminal("primary", "term", "y", false, prompt)
        .await
        .is_err());
    assert!(runtime
        .reply_terminal("primary", "gone", "hello", true, None)
        .await
        .is_err());
    assert_eq!(*node.writes.lock().unwrap(), 1);
    runtime
        .reply_terminal("primary", "term", "hello", true, None)
        .await
        .unwrap();
    assert_eq!(*node.writes.lock().unwrap(), 3);
    assert_eq!(
        *node.last_write.lock().unwrap(),
        json!({"terminalId":"term","data":"\r","submit":false})
    );
}

#[tokio::test]
async fn cross_node_completed_task_should_be_reconciled() {
    let runtime = runtime();
    add_node(&runtime, "primary", "local-ws").await;
    let remote = add_node(&runtime, "remote", "remote-ws").await;
    let mut request = input(WorkflowTemplate::Direct, ExecutionMode::Task);
    request.required_node_tags = vec!["remote".into()];
    let (_, created) = runtime.create_mission(request).await.unwrap();
    assert_eq!(
        remote.creates.lock().unwrap()[0]["workspaceId"],
        "remote-ws"
    );
    assert_eq!(created.assigned_workspace_id.as_deref(), Some("remote-ws"));
    *remote.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    let reads = remote.board_reads.lock().unwrap().clone();
    assert_eq!(
        task(&runtime, &created.id).status,
        TaskStatus::Completed,
        "remote board queries: {reads:?}"
    );
    assert_eq!(reads, ["remote-ws", "remote-ws"]);
}

#[tokio::test]
async fn a_failed_launch_reuses_the_created_remote_task() {
    let runtime = runtime();
    let worker = add_node(&runtime, "primary", "local-ws").await;
    *worker.state.lock().unwrap() = "idle";
    let result = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Task))
        .await;
    assert!(result.is_err());
    let queued = runtime.db.list_tasks().unwrap().pop().unwrap();
    assert_eq!(queued.status, TaskStatus::Queued);
    runtime.sync_node("primary").await.unwrap();
    assert_eq!(task(&runtime, &queued.id).status, TaskStatus::Pending);
    *worker.state.lock().unwrap() = "running";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(worker.creates.lock().unwrap().len(), 1);
    let started = task(&runtime, &queued.id);
    assert_eq!(started.termexo_task_id, queued.termexo_task_id);
    assert_eq!(started.status, TaskStatus::Running);
}

#[tokio::test]
async fn prompt_echo_in_a_completed_terminal_cannot_finish_the_next_task() {
    let runtime = runtime();
    let node = add_node(&runtime, "primary", "local-ws").await;
    *node.state.lock().unwrap() = "completed";
    let (_, mut created) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Terminal))
        .await
        .unwrap();
    created.updated_at_ms -= 3000;
    runtime.db.save_task(&created).unwrap();
    *node.state.lock().unwrap() = "echo";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(task(&runtime, &created.id).status, TaskStatus::Running);
    assert_eq!(runtime.db.list_slots().unwrap()[0].active_count, 1);
    *node.state.lock().unwrap() = "answer";
    runtime.sync_all_nodes().await.unwrap();
    let finished = task(&runtime, &created.id);
    assert_eq!(finished.status, TaskStatus::Completed);
    assert_eq!(finished.result_summary.as_deref(), Some("Latest answer"));
    assert_eq!(runtime.db.list_slots().unwrap()[0].active_count, 0);
}

#[tokio::test]
async fn completed_terminal_track_should_release_slot() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (_, created) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Terminal))
        .await
        .unwrap();
    assert_eq!(*mock.writes.lock().unwrap(), 2);
    *mock.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(
        (
            task(&runtime, &created.id).status,
            runtime.db.list_slots().unwrap()[0].active_count
        ),
        (TaskStatus::Completed, 0)
    );
}

#[tokio::test]
async fn failed_stop_should_preserve_running_state_and_capacity() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (_, created) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Task))
        .await
        .unwrap();
    let result = runtime.cancel_task(&created.id).await;
    assert_eq!(*mock.stops.lock().unwrap(), 1);
    assert_eq!(
        (
            result.is_err(),
            task(&runtime, &created.id).status,
            runtime.db.list_slots().unwrap()[0].active_count
        ),
        (true, TaskStatus::Running, 1)
    );
}

#[tokio::test]
async fn one_task_should_create_one_remote_job_when_dispatched_twice() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let mut request = input(WorkflowTemplate::Direct, ExecutionMode::Task);
    request.auto_dispatch = false;
    let (_, pending) = runtime.create_mission(request).await.unwrap();
    let _ = tokio::join!(
        runtime.dispatch_task(&pending.id),
        runtime.dispatch_task(&pending.id)
    );
    assert_eq!(mock.creates.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn manual_dispatch_should_respect_unfinished_dag_dependencies() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (_, root) = runtime
        .create_mission(input(
            WorkflowTemplate::ImplementVerifyReview,
            ExecutionMode::Task,
        ))
        .await
        .unwrap();
    let verify = runtime
        .db
        .list_tasks()
        .unwrap()
        .into_iter()
        .find(|t| t.depends_on == vec![root.id.clone()])
        .unwrap();
    let result = runtime.dispatch_task(&verify.id).await;
    assert_eq!(
        (result.is_err(), mock.creates.lock().unwrap().len()),
        (true, 1)
    );
}

#[tokio::test]
async fn successful_stop_should_resolve_blocked_dag() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (flow, root) = runtime
        .create_mission(input(
            WorkflowTemplate::ImplementVerifyReview,
            ExecutionMode::Task,
        ))
        .await
        .unwrap();
    *mock.state.lock().unwrap() = "stop-ok";
    runtime.cancel_task(&root.id).await.unwrap();
    assert_eq!(*mock.stops.lock().unwrap(), 1);
    runtime.sync_all_nodes().await.unwrap();
    assert_ne!(mission(&runtime, &flow.id).status, MissionStatus::Running);
}

#[tokio::test]
async fn a_provider_waiting_on_rate_limit_should_switch_account_or_node() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let fallback = add_node(&runtime, "backup", "local-ws").await;
    let (_, created) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Task))
        .await
        .unwrap();
    assert_eq!(created.assigned_node_id.as_deref(), Some("primary"));
    *mock.state.lock().unwrap() = "waiting";
    runtime.sync_all_nodes().await.unwrap();
    assert_eq!(
        (
            task(&runtime, &created.id).assigned_node_id.as_deref(),
            fallback.creates.lock().unwrap().len()
        ),
        (Some("backup"), 1)
    );
}

#[tokio::test]
async fn planner_submission_should_respect_total_subagent_budget() {
    let runtime = runtime();
    add_node(&runtime, "primary", "local-ws").await;
    let mut request = input(WorkflowTemplate::PlannerDag, ExecutionMode::Task);
    request.guardrails.max_subagents = 1;
    let (_, planner) = runtime.create_mission(request).await.unwrap();
    let outcome = runtime
        .handle_submit_plan(json!({"parent_token":planner.parent_token,"steps":[
            {"key":"a","title":"a","goal":"a","difficulty":"L2"},
            {"key":"b","title":"b","goal":"b","difficulty":"L2"}
        ]}))
        .await;
    assert!(
        outcome.is_err(),
        "plan exceeding max_subagents was accepted: {outcome:?}"
    );
}

#[tokio::test]
async fn l4_reviewer_should_wait_if_only_author_family_is_available() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (_, root) = runtime
        .create_mission(input(
            WorkflowTemplate::ImplementVerifyReview,
            ExecutionMode::Task,
        ))
        .await
        .unwrap();
    assert_eq!(root.assigned_model_name.as_deref(), Some("gpt-5.4"));
    *mock.state.lock().unwrap() = "completed";
    runtime.sync_all_nodes().await.unwrap();
    runtime.sync_all_nodes().await.unwrap();
    let reviewer = runtime
        .db
        .list_tasks()
        .unwrap()
        .into_iter()
        .find(|t| t.role == TaskRole::Reviewer)
        .unwrap();
    assert_eq!(reviewer.exclude_model_family.as_deref(), Some("openai"));
    assert_eq!(
        (reviewer.status, reviewer.assigned_model_name),
        (TaskStatus::Pending, None)
    );
}

#[tokio::test]
async fn requested_worktree_isolation_should_not_silently_start_unisolated() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let (_, parent) = runtime
        .create_mission(input(WorkflowTemplate::Direct, ExecutionMode::Task))
        .await
        .unwrap();
    let result = runtime
        .handle_spawn_subagent(json!({"parent_token":parent.parent_token,
            "title":"Isolated child", "goal":"Check isolation", "isolate_worktree":true
        }))
        .await;
    let creates = mock.creates.lock().unwrap();
    assert!(
        result.is_err() || creates.last().unwrap().get("workingDirectory").is_some(),
        "isolated child started without a worktree"
    );
}

#[tokio::test]
async fn failed_connect_should_not_resolve_as_success() {
    let runtime = runtime();
    let result = runtime
        .upsert_node(UpsertNodeInput {
            id: Some("audit-offline".into()),
            name: "audit offline".into(),
            transport_type: TransportType::Local,
            endpoint: "http://127.0.0.1:1/mcp".into(),
            token: None,
            tags: vec![],
            max_concurrency: 1,
            allow_insecure_tls: false,
        })
        .await;
    assert!(result.is_err());
    assert!(runtime.db.list_nodes().unwrap().is_empty());
}

#[test]
fn remote_mcp_url_is_saved_as_https_without_altering_the_local_address() {
    let runtime = runtime();
    assert!(runtime
        .save_mcp_remote_url("http://example.net/mcp")
        .is_err());
    assert!(runtime
        .save_mcp_remote_url("https://127.0.0.1/mcp")
        .is_err());
    assert!(runtime
        .save_mcp_remote_url("https://user@example.net/mcp")
        .is_err());
    assert_eq!(
        runtime
            .save_mcp_remote_url(" https://fleet.example.net/mcp ")
            .unwrap()
            .as_deref(),
        Some("https://fleet.example.net/mcp")
    );
    assert_eq!(
        runtime
            .db
            .read_setting(FLEET_MCP_REMOTE_URL_KEY)
            .unwrap()
            .as_deref(),
        Some("https://fleet.example.net/mcp")
    );
    assert_eq!(runtime.save_mcp_remote_url("").unwrap(), None);
    assert_eq!(
        *runtime.mcp_url.try_read().unwrap(),
        "http://127.0.0.1:7425/mcp"
    );
}

#[tokio::test]
async fn repeated_plan_submission_reuses_the_plan_and_respects_active_limit() {
    let runtime = runtime();
    let mock = add_node(&runtime, "primary", "local-ws").await;
    let mut request = input(WorkflowTemplate::PlannerDag, ExecutionMode::Task);
    request.guardrails.max_concurrency = 1;
    let (flow, planner) = runtime.create_mission(request).await.unwrap();
    let plan = json!({"parent_token":planner.parent_token,"steps":[
        {"key":"a","title":"a","goal":"a","difficulty":"L2"},
        {"key":"b","title":"b","goal":"b","difficulty":"L2"}
    ]});
    let first = runtime.handle_submit_plan(plan.clone()).await.unwrap();
    let repeated = runtime.handle_submit_plan(plan).await.unwrap();
    assert_eq!(first["createdTaskIds"], repeated["createdTaskIds"]);
    assert_eq!(first["dispatchedTaskIds"].as_array().unwrap().len(), 1);
    assert_eq!(mock.creates.lock().unwrap().len(), 2);
    assert_eq!(runtime.mission_tasks(&flow.id).unwrap().len(), 3);
}
