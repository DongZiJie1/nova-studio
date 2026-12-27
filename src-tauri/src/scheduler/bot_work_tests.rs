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
    assert_eq!(job.permission_mode, "allow");
    let mut legacy = proactive::read_for(&job.id).unwrap();
    legacy.items[0].permission_mode = "ask".into();
    proactive::write_for(&job.id, &legacy).unwrap();
    proactive::recover().unwrap();
    assert_eq!(bot_work(bot.clone()).unwrap().unwrap().permission_mode, "allow");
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
    assert_eq!(queue()["items"][0]["event"]["summary"], "新发现 https://example.org/release");
    assert_eq!(queue()["items"][0]["event"]["scores"]["importance"], 4);
    assert_eq!(first.runs[0].summary.as_deref(), Some("<finding>新发现 https://example.org/release</finding><scores>4,2,5</scores>已检查"));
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
    let chat = crate::persistent_agents::open_bot(&manager, &bot).await.unwrap();
    assert_eq!(Some(&chat.id), first.last_agent_id.as_ref());
    assert_eq!(chat.session_file, first.session_file);
    let process = manager.get_process(&chat.id).await.unwrap();
    let held = process.prompt_lock.lock().await;
    let turn = manager.send_prompt(&chat.id, "手动消息".into(), None, None, None);
    tokio::pin!(turn);
    assert!(tokio::time::timeout(std::time::Duration::from_millis(20), &mut turn).await.is_err());
    drop(held);
    tokio::time::timeout(std::time::Duration::from_secs(3), turn).await.unwrap().unwrap();
    manager.stop(&chat.id).await.unwrap();
    let record = save(input("只留记录", "record", true)).unwrap();
    assert!(record.session_file.is_none() && record.runs.is_empty());
    fire(record).await.unwrap();
    assert!(load().runs[0].summary.as_ref().unwrap().contains("新发现"));
    assert_eq!(queue()["items"].as_array().unwrap().len(), 1);
    let nova = save(input("岗位", "nova", true)).unwrap();
    assert_eq!(nova.proactive.as_ref().unwrap().report, proactive::Report::Direct);
    fire(nova).await.unwrap();
    assert_eq!(queue()["items"].as_array().unwrap().len(), 2);
    assert_eq!(manager.curate(true, true).await.unwrap(), 1);
    assert_eq!(notice(&mut events).await, "新发现 https://example.org/release");
    assert_eq!(manager.curate(true, true).await.unwrap(), 0);
    assert_eq!(queue()["items"][0]["status"], "sent");
    assert_eq!(queue()["items"][1]["status"], "discarded");
    let calls: Vec<Value> = std::fs::read_to_string(Path::new(&dir).join("rpc.jsonl"))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert!(!calls.iter().any(|c| c["agentId"].as_str().unwrap_or("").starts_with("temporary-")));
    let mut enabled = false;
    for call in calls.iter().filter(|c| c["agentId"] == chat.id) {
        match call["type"].as_str() {
            Some("agent_create") => enabled = false,
            Some("set_tool_permission_mode") => {
                assert_eq!(call["mode"], "allow");
                enabled = true;
            }
            Some("prompt") => assert!(enabled, "Bot prompt preceded permission setup"),
            _ => {}
        }
    }
    assert!(enabled);
    assert_eq!(
        calls
            .iter()
            .filter(|c| c["customType"] == "nova_studio.attention")
            .count(),
        1
    );
    assert!(calls.iter().any(|c| c["customType"] == "nova_studio.attention"
        && c["content"] == "【Bot 汇报 · 观察员】\n\n新发现 https://example.org/release"));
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

    // Exercise the actual feed transport, assessment, queue and timeline with no live credentials.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/feed", listener.local_addr().unwrap());
    let app = axum::Router::new().route("/feed", axum::routing::get(|| async {
        axum::Json(json!({"items":[
            {"title":"新论文","url":"https://mp.weixin.qq.com/s/example","content_html":"可复现的研究结果".repeat(20)},
            {"title":"低分文章","url":"https://mp.weixin.qq.com/s/other","content_html":"无价值的广告".repeat(20)}
        ]}))
    }));
    // Both requests must be in flight before either response can complete.
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(2));
    let mut app = app;
    for (path, title) in [("/a","同一事件"),("/b","事件主文"),("/c","重复报道"),("/d","新增实测"),("/e","反例"),("/f","同一事件")] {
        let gate = barrier.clone();
        let first = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
        app = app.route(path, axum::routing::get(move || async move {
            if matches!(path, "/a" | "/b") && first.swap(false, std::sync::atomic::Ordering::Relaxed) {
                tokio::time::timeout(std::time::Duration::from_secs(3),gate.wait()).await.unwrap();
            }
            axum::Json(json!({"items":[{"title":title,"url":format!("https://mp.weixin.qq.com/s{path}"),"content_html":title.repeat(60)}]}))
        }));
    }
    let server = tokio::spawn(async move {axum::serve(listener,app).await.unwrap()});
    let settings = Path::new(&dir).join("wechat-reader.json");
    std::fs::write(&settings, json!({"config":{"enabled":true,"sources":[{"name":"测试号","feed":url}]}}).to_string()).unwrap();
    manager.wx_run(false,None).await.unwrap();
    let state: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    assert_eq!(state["logs"][0]["status"],"已过滤","{state}");
    assert_eq!(state["logs"][1]["status"],"已入队");
    manager.wx_run(true,None).await.unwrap();
    assert_eq!(queue()["items"].as_array().unwrap().iter().filter(|i|i["event"]["kind"]=="wechat").count(),1);
    assert_eq!(manager.curate(true,true).await.unwrap(),1);
    let calls = std::fs::read_to_string(Path::new(&dir).join("rpc.jsonl")).unwrap();
    assert!(calls.contains("【Bot 汇报 · 公众号阅读员】"));
    assert!(calls.contains("[微信原文](https://mp.weixin.qq.com/s/example)"));
    let mut saved: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    saved["config"]["sources"].as_array_mut().unwrap().push(json!({"name":"第二号","feed":url}));
    saved["last"] = json!(123);
    saved["offset"] = json!(1);
    std::fs::write(&settings, saved.to_string()).unwrap();
    let events = std::sync::Mutex::new(Vec::new());
    let report = |event| events.lock().unwrap().push(event);
    assert_eq!(manager.wx_check(true, None, Some(1), report).await.unwrap(), 1);
    assert_eq!(events.lock().unwrap()[1], json!({"index":1,"current":1,"total":1,"name":"第二号"}));
    let after: Value = serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    assert_eq!(after["last"], 123);
    assert_eq!(after["offset"], 1);
    assert_eq!(after["logs"][0]["name"], "第二号");
    assert!(manager.wx_check(true, None, Some(2), report).await.is_err());
    events.lock().unwrap().clear();
    assert_eq!(manager.wx_check(true, None, None, report).await.unwrap(), 2);
    assert_eq!(events.lock().unwrap()[2], json!({"index":0,"current":2,"total":2,"name":"测试号"}));
    let feeds = ["a","b","c","d","e","f"].map(|id| json!({"name":id,"feed":url.replace("/feed",&format!("/{id}"))}));
    std::fs::write(&settings, json!({"config":{"enabled":true,"sources":&feeds[..2]}}).to_string()).unwrap();
    let count = || queue()["items"].as_array().unwrap().iter().filter(|i|i["event"]["kind"]=="wechat").count();
    manager.wx_run(true,None).await.unwrap();
    assert_eq!(count(),2);
    let q=queue();
    let event=&q["items"].as_array().unwrap().last().unwrap()["event"];
    assert_eq!(event["source"],"b");
    assert_eq!(event["references"][1]["name"],"a");
    let mut state:Value=serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    state["config"]["sources"]=json!(feeds);
    std::fs::write(&settings,state.to_string()).unwrap();
    for (index,expected) in [(2,2),(3,3),(4,4)] {
        manager.wx_check(true,None,Some(index), |_| {}).await.unwrap();
        assert_eq!(count(),expected);
    }
    let result:Value=serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
    assert_eq!(result["logs"][2]["status"],"重复报道");
    assert_eq!(result["logs"][1]["review"]["change"],"evidence");
    assert_eq!(result["logs"][0]["review"]["change"],"conflict");
    // Recheck the secondary reference by URL, then a different URL with identical text.
    for (idx, status) in [(0, "检查完成"), (5, "已去重")] {
        manager.wx_check(true, None, Some(idx), |_| {}).await.unwrap();
        let result:Value=serde_json::from_slice(&std::fs::read(&settings).unwrap()).unwrap();
        assert_eq!(result["logs"][0]["status"],status);
        assert_eq!(count(),4);
    }
    assert_eq!(manager.curate(true,true).await.unwrap(),1);
    let calls=std::fs::read_to_string(Path::new(&dir).join("rpc.jsonl")).unwrap();
    assert!(calls.contains("[a](https://mp.weixin.qq.com/s/a)"));
    assert!(calls.contains("[b](https://mp.weixin.qq.com/s/b)"));
    server.abort();
}
