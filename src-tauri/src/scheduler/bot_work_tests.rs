use super::*;
use crate::persistent_agents::save_persistent_agent;
use crate::scheduled_tasks::proactive::{bot_work, save, Input};
use serde_json::{json, Value};

// Re-exec only this test so no parallel test can see the temporary agent directory.
#[tokio::test]
async fn isolated_bot_scheduler_roundtrip() {
    let var = "NOVA_TEST_BOT_ROOT";
    let Ok(dir) = std::env::var(var) else {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .env(var, &root)
            .env("NOVA_CODING_AGENT_DIR", &root)
            .args([
                "--exact",
                "scheduler::bot_work_tests::isolated_bot_scheduler_roundtrip",
                "--nocapture",
            ])
            .output()
            .unwrap();
        std::fs::remove_dir_all(root).unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    };
    assert_eq!(crate::commands::nova_agent_dir().unwrap(), Path::new(&dir));
    let profile = save_persistent_agent(
        serde_json::from_value(json!({
            "name":"观察员","instructions":"跟踪技术进展","description":"","skills":[],"tools":[]
        }))
        .unwrap(),
    )
    .unwrap();
    let bot = serde_json::to_value(profile).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let input = |goal: &str, report: &str, enabled: bool| -> Input {
        serde_json::from_value(json!({"goal":goal,"enabled":enabled,"projectPath":dir,
          "work":{"botId":bot,"start":"09:15","end":"21:00","interval":4,"report":report}}))
        .unwrap()
    };
    let manager = Arc::new(AgentManager::new(
        format!(
            "{}/test-fixtures/bot-work-cli.js",
            env!("CARGO_MANIFEST_DIR")
        ),
        Path::new(&dir).join("agents.json"),
    ));
    let scheduler = Arc::new(Scheduler {
        app: None,
        manager: manager.clone(),
        in_flight: AtomicUsize::new(0),
        running_tasks: tokio::sync::Mutex::new(HashSet::new()),
        wake: Notify::new(),
    });
    manager
        .ensure_personal_agent(Some(SpawnRequest {
            cwd: dir.clone(),
            worktree_enabled: false,
            parent_agent_id: None,
            model: None,
            provider: None,
            args: None,
            depth: 0,
        }))
        .await
        .unwrap();
    let mut events = manager.subscribe_global();
    let fire = |task: ScheduledTask| {
        tokio::time::timeout(
            std::time::Duration::from_secs(12),
            scheduler
                .clone()
                .fire_task(task, Local::now(), false, false),
        )
    };
    let job = save(input("跟踪官方博客", "direct", true)).unwrap();
    let next = job.next_run_at.clone();
    assert!(next.is_some() && proactive::all().unwrap().items.len() == 1);
    assert!(scheduled_tasks::read_scheduled_task_state()
        .unwrap()
        .items
        .is_empty());
    fire(job).await.unwrap();
    let load = || bot_work(bot.clone()).unwrap().unwrap();
    let first = load();
    assert_eq!(
        first.last_run_status.as_deref(),
        Some("completed"),
        "{:?}",
        first.runs
    );
    assert_eq!(first.next_run_at, next);
    assert!(first.session_file.is_some());
    async fn notice(rx: &mut tokio::sync::broadcast::Receiver<(String, Value)>) -> String {
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            loop {
                let (_, event) = rx.recv().await.unwrap();
                if event["type"] == "personal_attention" {
                    return event["content"].as_str().unwrap().to_owned();
                }
            }
        })
        .await
        .unwrap()
    }
    let queue = || -> Value {
        serde_json::from_slice(&std::fs::read(Path::new(&dir).join("inbox.json")).unwrap()).unwrap()
    };
    assert_eq!(queue()["items"][0]["status"], "pending");
    assert!(queue()["items"][0]["event"]["urgent"] == true);
    let slot = DateTime::parse_from_rfc3339(first.next_run_at.as_ref().unwrap())
        .unwrap()
        .with_timezone(&Local);
    assert!(scheduler
        .collect_due(slot - chrono::Duration::seconds(1))
        .is_empty());
    let (due, scheduled, catch_up) = scheduler.collect_due(slot).pop().unwrap();
    assert_eq!(due.id, first.id);
    scheduler
        .clone()
        .fire_task(due, scheduled, catch_up, true)
        .await;
    assert_ne!(load().next_run_at, next);
    assert_eq!(load().runs.len(), 2);
    assert_eq!(load().session_file, first.session_file);
    let record = save(input("只留记录", "record", true)).unwrap();
    assert!(record.session_file.is_none() && record.runs.is_empty());
    fire(record).await.unwrap();
    assert!(load().runs[0].summary.as_ref().unwrap().contains("新发现"));
    assert_eq!(queue()["items"].as_array().unwrap().len(), 1);
    let nova = save(input("岗位", "nova", true)).unwrap();
    fire(nova).await.unwrap();
    assert_eq!(queue()["items"].as_array().unwrap().len(), 2);
    assert_eq!(manager.curate(true, true).await.unwrap(), 1);
    assert_eq!(notice(&mut events).await, "Nova 整合后的消息");
    assert_eq!(manager.curate(true, true).await.unwrap(), 0);
    assert!(queue()["items"]
        .as_array()
        .unwrap()
        .iter()
        .all(|i| i["status"] == "sent"));
    let calls: Vec<Value> = std::fs::read_to_string(Path::new(&dir).join("rpc.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c["customType"] == "nova_studio.attention")
            .count(),
        1
    );
    assert!(calls.iter().any(|c| c["customType"] == "nova_studio.attention"
        && c["content"] == "【Bot 汇报 · 观察员】\n\nNova 整合后的消息"));
    assert!(calls.iter().any(|c| c["persistentAgentId"] == bot
        && c["sessionPath"] == first.session_file.as_ref().unwrap().as_str()));
    assert!(calls.iter().any(
        |c| c["type"] == "prompt" && c["message"].as_str().unwrap_or("").contains("上次运行：")
    ));
    let old = load();
    let paused = save(input("岗位", "nova", false)).unwrap();
    assert!(paused.next_run_at.is_none() && !proactive::current(&old, true).unwrap());
    begin_run(&paused.id, Local::now(), false, None, None, None, "running").unwrap();
    assert!(proactive::remove(&bot).is_err());
    proactive::recover().unwrap();
    assert_eq!(load().last_run_status.as_deref(), Some("error"));
    proactive::remove(&bot).unwrap();
    assert!(bot_work(bot).unwrap().is_none());
}
