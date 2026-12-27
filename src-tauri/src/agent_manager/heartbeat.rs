use super::{AgentManager, PERSONAL_AGENT_ID};
use crate::commands::AgentManagerState;
use chrono::{DateTime, Local, NaiveDate, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use tauri::State;
use tokio::fs;

#[derive(Default, Serialize, Deserialize, PartialEq)]
pub(crate) struct Settings {
    enabled: bool,
    repository: String,
}

#[derive(Default, Serialize, Deserialize)]
struct Journal {
    day: String,
    #[serde(default)]
    attempts: u8,
    checked: Vec<String>,
    last_attempt: i64,
    repository: String,
    fetched: i64,
    tag: Option<String>,
    pending_release: Option<(String, Value)>,
}

async fn load<T: Default + serde::de::DeserializeOwned>(path: &Path) -> Result<T, String> {
    match fs::read(path).await {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.to_string()),
    }
}

async fn save(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let temp = path.with_extension(uuid::Uuid::new_v4().to_string());
    fs::write(&temp, serde_json::to_vec(value).map_err(|e| e.to_string())?)
        .await
        .map_err(|e| e.to_string())?;
    fs::rename(temp, path).await.map_err(|e| e.to_string())
}

fn valid_repo(repo: &str) -> bool {
    let valid = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && s != "."
            && s != ".."
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    repo.is_empty()
        || repo
            .split_once('/')
            .is_some_and(|(owner, name)| valid(owner) && valid(name))
}

#[tauri::command]
pub(crate) async fn heartbeat_settings(
    state: State<'_, AgentManagerState>,
) -> Result<Settings, String> {
    state.0.heartbeat_config().await
}

#[tauri::command]
pub(crate) async fn save_heartbeat(
    state: State<'_, AgentManagerState>,
    settings: Settings,
) -> Result<(), String> {
    if !valid_repo(&settings.repository) {
        return Err("请填写 owner/repo 格式的公开仓库".into());
    }
    save(
        &state.0.state_path.with_file_name("heartbeat.json"),
        &settings,
    )
    .await
}

fn awake(hour: u32) -> bool {
    (9..22).contains(&hour)
}

impl Journal {
    fn ready(&mut self, now: DateTime<Local>) -> bool {
        let day = now.date_naive().to_string();
        if self.day != day {
            self.day = day;
            self.attempts = 0;
            self.checked.clear();
        }
        awake(now.hour()) && self.attempts < 6 && now.timestamp() - self.last_attempt >= 1800
    }

    fn todo(&self, todos: Vec<Value>, now: DateTime<Local>) -> Option<(String, Value)> {
        todos
            .into_iter()
            .filter_map(|todo| {
                let due = todo["due"].as_str().and_then(|s| {
                    DateTime::parse_from_rfc3339(s)
                        .ok()
                        .map(|dt| dt.timestamp())
                        .or_else(|| {
                            NaiveDate::parse_from_str(s, "%Y-%m-%d")
                                .ok()?
                                .and_hms_opt(23, 59, 59)?
                                .and_local_timezone(Local)
                                .earliest()
                                .map(|dt| dt.timestamp())
                        })
                });
                let stale = todo["priority"] == "high"
                    && todo["updated"]
                        .as_str()
                        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                        .is_some_and(|dt| now.timestamp() - dt.timestamp() >= 3 * 86400);
                let (kind, rank) = match due {
                    Some(t) if (-86400..=86400).contains(&(t - now.timestamp())) => ("deadline", t),
                    _ if stale => ("stalled", i64::MAX),
                    _ => return None,
                };
                let key = format!("todo:{}:{}", todo["id"], todo["due"]);
                (!self.checked.contains(&key))
                    .then(|| (rank, key, json!({"kind":kind,"todo":todo})))
            })
            .min_by_key(|v| v.0)
            .map(|(_, key, event)| (key, event))
    }

    fn release(&mut self, tag: String, title: String) -> Option<(String, Value)> {
        let old = self.tag.replace(tag.clone())?;
        if old == tag {
            return None;
        }
        let key = format!("release:{}:{tag}", self.repository);
        Some((
            key,
            json!({"kind":"github_release","repo":self.repository,"previous":old,"tag":tag,"title":title}),
        ))
    }
}

// Fixed public endpoint, no credentials, local curl config or redirects.
async fn latest(repo: &str) -> Result<(String, String), String> {
    let output = tokio::process::Command::new("curl")
        .args([
            "-q",
            "-fsS",
            "--max-time",
            "10",
            "--max-filesize",
            "1048576",
            &format!("https://api.github.com/repos/{repo}/releases/latest"),
        ])
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("GitHub 发布信息不可用".into());
    }
    let data: Value = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
    let tag = data["tag_name"].as_str().ok_or("Missing release tag")?;
    Ok((
        tag.chars().take(120).collect(),
        data["name"]
            .as_str()
            .unwrap_or("")
            .chars()
            .take(160)
            .collect(),
    ))
}

impl AgentManager {
    pub(super) async fn heartbeat_config(&self) -> Result<Settings, String> {
        let config: Settings = load(&self.state_path.with_file_name("heartbeat.json")).await?;
        if !valid_repo(&config.repository) {
            return Err("Invalid repository".into());
        }
        Ok(config)
    }

    pub(super) async fn heartbeat_current(
        &self,
        event: &Value,
        todos: &[Value],
    ) -> Result<bool, String> {
        let config = self.heartbeat_config().await?;
        Ok(config.enabled
            && (event["kind"] != "github_release" || event["repo"] == config.repository)
            && event.get("todo").is_none_or(|item| todos.contains(item)))
    }

    pub(crate) async fn heartbeat(&self) -> Result<(), String> {
        let config = self.heartbeat_config().await?;
        let now = Local::now();
        if !config.enabled
            || !awake(now.hour())
            || self.get_process(PERSONAL_AGENT_ID).await.is_none()
        {
            return Ok(());
        }
        let path = self.state_path.with_file_name("heartbeat-journal.json");
        let mut journal: Journal = load(&path).await?;
        if !journal.ready(now) {
            return Ok(());
        }
        let todos = tokio::task::spawn_blocking(crate::commands::heartbeat_todos)
            .await
            .map_err(|e| e.to_string())??;
        let mut candidate = journal.todo(todos, now);
        if config.repository != journal.repository {
            journal.repository = config.repository;
            journal.fetched = 0;
            journal.tag = None;
            journal.pending_release = None;
            save(&path, &journal).await?;
        }
        if candidate.is_none()
            && !journal.repository.is_empty()
            && now.timestamp() - journal.fetched >= 10800
        {
            journal.fetched = now.timestamp();
            match latest(&journal.repository).await {
                Ok((tag, title)) => {
                    if let Some(next) = journal.release(tag, title) {
                        journal.pending_release = Some(next);
                    }
                }
                Err(e) => log::warn!("Heartbeat: {e}"),
            }
            save(&path, &journal).await?;
        }
        if candidate.is_none() {
            candidate = journal.pending_release.clone();
        }
        let followup = "conversation".to_string();
        if candidate.is_none() && now.hour() >= 10 && !journal.checked.contains(&followup) {
            candidate = Some((
                followup,
                json!({"kind":"conversation","text":"检查最近对话中明确未解决的目标。只有能提出具体新思路或到了约定跟进时间才开口。"}),
            ));
        }
        let Some((key, mut event)) = candidate else {
            return Ok(());
        };
        if journal.checked.contains(&key) {
            return Ok(());
        }
        event["now"] = json!(now.to_rfc3339());
        journal.attempts += 1;
        journal.last_attempt = now.timestamp();
        save(&path, &journal).await?;
        self.enqueue(&format!("heartbeat:{}:{key}", journal.day), event)?;
        if journal
            .pending_release
            .as_ref()
            .is_some_and(|(id, _)| id == &key)
        {
            journal.pending_release = None;
        }
        journal.checked.push(key);
        save(&path, &journal).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn noon() -> DateTime<Local> {
        Local.with_ymd_and_hms(2026, 12, 15, 12, 0, 0).unwrap()
    }

    #[test]
    fn network_requires_a_single_public_repo_path() {
        assert!(valid_repo("") && valid_repo("owner/repo.js"));
        for bad in [
            "https://example.com/x",
            "../repo",
            "org/..",
            "a/b/c",
            "a/b?x",
            "a/b#c",
            "a/b\n",
        ] {
            assert!(!valid_repo(bad));
        }
    }

    #[test]
    fn quiet_hours_and_persisted_limits() {
        assert!(!awake(8) && awake(9) && awake(21) && !awake(22));
        let now = noon();
        let mut journal = Journal::default();
        assert!(journal.ready(now));
        journal.attempts = 6;
        assert!(!journal.ready(now));
        let mut restored: Journal = serde_json::from_value(json!(journal)).unwrap();
        assert!(!restored.ready(now));
        assert!(restored.ready(now + chrono::Duration::days(1)));
    }

    #[test]
    fn deadlines_before_stalled_and_no_duplicate_decision() {
        let now = noon();
        let mut journal = Journal::default();
        let todos = vec![
            json!({"id":"a","priority":"high","updated":(now-chrono::Duration::days(4)).to_rfc3339()}),
            json!({"id":"b","due":"2026-12-15"}),
            json!({"id":"c","due":"2026-12-20"}),
        ];
        let (key, event) = journal.todo(todos.clone(), now).unwrap();
        assert_eq!(event["kind"], "deadline");
        journal.checked.push(key);
        let (key, event) = journal.todo(todos.clone(), now).unwrap();
        assert_eq!(event["kind"], "stalled");
        journal.checked.push(key);
        assert!(journal.todo(todos, now).is_none());
    }

    #[test]
    fn first_fetch_and_unchanged_tags_stay_silent() {
        let mut journal = Journal::default();
        assert!(journal.release("v1".into(), "".into()).is_none());
        assert!(journal.release("v1".into(), "".into()).is_none());
        let (_, event) = journal.release("v2".into(), "new".into()).unwrap();
        assert_eq!(event["previous"], "v1");
        assert_eq!(event["tag"], "v2");
    }

    #[tokio::test]
    async fn absent_config_is_off_and_saved_config_survives_restart() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let defaults: Settings = load(&path).await.unwrap();
        assert!(!defaults.enabled);
        let config = Settings {
            enabled: true,
            repository: "org/repo".into(),
        };
        save(&path, &config).await.unwrap();
        assert!(load::<Settings>(&path).await.unwrap() == config);
        fs::remove_file(path).await.unwrap();
    }
}
