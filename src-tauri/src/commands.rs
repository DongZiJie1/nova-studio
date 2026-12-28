use crate::agent_api::{TaskRegistry, TaskSnapshot};
use crate::agent_manager::AgentManager;
use crate::rpc_types::{AgentInfo, FileReference, ImageContent, SpawnRequest};
use crate::worktree::{MergeOutcome, WorktreeStatus};
use std::collections::VecDeque;
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Emitter, State};

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigurationInput {
    provider_id: String,
    /// When omitted, only the provider API key is saved (no models.json entry).
    model_id: Option<String>,
    /// Model id the edit started from. When it differs from `model_id` the
    /// original entry is removed, so renaming replaces instead of appending.
    previous_model_id: Option<String>,
    display_name: Option<String>,
    base_url: String,
    api: String,
    api_key: Option<String>,
    context_window: u64,
    max_tokens: u64,
    reasoning: bool,
    images: bool,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMemorySection {
    id: String,
    title: String,
    content: String,
    updated_at: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMemoryState {
    version: u8,
    enabled: bool,
    sections: Vec<UserMemorySection>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveUserMemoryInput {
    section_id: Option<String>,
    title: String,
    content: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoHistoryEntry {
    #[serde(rename = "type")]
    kind: String,
    from: Option<String>,
    to: Option<String>,
    changed_at: String,
}

/// One checkpoint on a todo's completion timeline — a git-commit-like record of
/// "what got done at this moment". Keep the shape in sync with `ProgressEntry`
/// in nova's `todo-store.ts`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEntry {
    id: String,
    at: String,
    content: String,
    source: String,
    // Omit unset fields instead of writing null — the UI treats missing as unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    percent: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    edited_at: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    topic: Option<String>,
    id: String,
    title: String,
    description: String,
    #[serde(default)]
    progress: Vec<ProgressEntry>,
    #[serde(default)]
    tags: Vec<String>,
    status: String,
    priority: String,
    project_path: Option<String>,
    due_at: Option<String>,
    source: String,
    agent_id: Option<String>,
    session_id: Option<String>,
    created_at: String,
    updated_at: String,
    completed_at: Option<String>,
    #[serde(default)]
    history: Vec<TodoHistoryEntry>,
    order: i64,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoState {
    version: u8,
    items: Vec<TodoItem>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTodoInput {
    topic: Option<String>,
    title: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    tags: Vec<String>,
    priority: Option<String>,
    project_path: Option<String>,
    due_at: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTodoInput {
    topic: Option<String>,
    id: String,
    title: Option<String>,
    description: Option<String>,
    tags: Option<Vec<String>>,
    status: Option<String>,
    priority: Option<String>,
    project_path: Option<String>,
    due_at: Option<String>,
    agent_id: Option<String>,
    session_id: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppendTodoProgressInput {
    id: String,
    content: String,
    percent: Option<i32>,
    source: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditTodoProgressInput {
    id: String,
    entry_id: String,
    content: String,
    percent: Option<i32>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteTodoProgressInput {
    id: String,
    entry_id: String,
}

static TODO_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());




pub(crate) fn nova_agent_dir() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("NOVA_CODING_AGENT_DIR")
        .or_else(|| std::env::var_os("CODING_AGENT_DIR"))
        .or_else(|| std::env::var_os("PI_CODING_AGENT_DIR"))
    {
        return Ok(PathBuf::from(path));
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .ok_or("Unable to locate the user home directory")?;
    Ok(PathBuf::from(home).join(".nova").join("agent"))
}

fn user_memory_path() -> Result<PathBuf, String> {
    Ok(nova_agent_dir()?.join("user-memory.json"))
}

fn todo_path() -> Result<PathBuf, String> {
    Ok(nova_agent_dir()?.join("todos.json"))
}

pub(crate) fn heartbeat_todos() -> Result<Vec<serde_json::Value>, String> {
    Ok(read_todo_state()?.items.into_iter()
        .filter(|item| matches!(item.status.as_str(), "pending" | "in_progress"))
        .map(|item| serde_json::json!({
            "id": item.id, "title": item.title.chars().take(120).collect::<String>(),
            "due": item.due_at, "priority": item.priority, "updated": item.updated_at
        })).collect())
}

fn read_todo_state() -> Result<TodoState, String> {
    let path = todo_path()?;
    if !path.exists() {
        return Ok(TodoState {
            version: 1,
            items: Vec::new(),
        });
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    // Hard-cut migration: older rows kept a single `completionNotes` string.
    // Wrap that as the first progress checkpoint so the notes survive; the
    // field is never written back. Mirrors `parseProgress` in todo-store.ts.
    let mut raw: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))?;
    if let Some(items) = raw.get_mut("items").and_then(serde_json::Value::as_array_mut) {
        for item in items.iter_mut() {
            let needs_legacy = item
                .get("progress")
                .and_then(serde_json::Value::as_array)
                .map(|entries| entries.is_empty())
                .unwrap_or(true)
                && item
                    .get("completionNotes")
                    .and_then(serde_json::Value::as_str)
                    .map(|notes| !notes.trim().is_empty())
                    .unwrap_or(false);
            if !needs_legacy {
                continue;
            }
            let notes = item
                .get("completionNotes")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            let at = item
                .get("updatedAt")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("1970-01-01T00:00:00Z")
                .to_string();
            item.as_object_mut().map(|object| {
                object.insert(
                    "progress".to_string(),
                    serde_json::json!([{
                        "id": format!("progress_{}", uuid::Uuid::new_v4()),
                        "at": at,
                        "content": notes,
                        "source": "user",
                    }]),
                );
            });
        }
    }
    let mut state: TodoState =
        serde_json::from_value(raw).map_err(|error| format!("Unable to parse {}: {error}", path.display()))?;
    state.version = 1;
    Ok(state)
}

fn write_todo_state(state: &TodoState) -> Result<(), String> {
    let path = todo_path()?;
    let directory = path.parent().ok_or("Unable to locate todo directory")?;
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("Unable to create {}: {error}", directory.display()))?;
    let value = serde_json::to_value(state).map_err(|error| error.to_string())?;
    write_private_json(&path, &value)
}

fn change_todo_status(todo: &mut TodoItem, status: &str, changed_at: &str) -> Result<(), String> {
    validate_todo_status(status)?;
    if status != todo.status {
        todo.history.push(TodoHistoryEntry {
            kind: "status_changed".to_string(),
            from: Some(todo.status.clone()),
            to: Some(status.to_string()),
            changed_at: changed_at.to_string(),
        });
        todo.status = status.to_string();
        todo.completed_at = if status == "completed" { Some(changed_at.to_string()) } else { None };
    }
    Ok(())
}

fn change_todo_due_at(todo: &mut TodoItem, due_at: Option<String>, changed_at: &str) -> Result<(), String> {
    let next_due_at = validate_todo_due_at(due_at)?;
    if next_due_at != todo.due_at {
        todo.history.push(TodoHistoryEntry {
            kind: "due_at_changed".to_string(),
            from: todo.due_at.clone(),
            to: next_due_at.clone(),
            changed_at: changed_at.to_string(),
        });
        todo.due_at = next_due_at;
    }
    Ok(())
}

fn normalize_todo_title(value: &str) -> Result<String, String> {
    let title = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        return Err("Todo title is required".to_string());
    }
    if title.chars().count() > 120 {
        return Err("Todo title must not exceed 120 characters".to_string());
    }
    Ok(title)
}

fn normalize_todo_description(value: &str) -> Result<String, String> {
    let description = value.trim().to_string();
    if description.chars().count() > 50_000 {
        return Err("Todo description must not exceed 50000 characters".to_string());
    }
    Ok(description)
}

/// Mirrors `normalizeTodoTags` in nova's `todo-store.ts`: trim, collapse inner
/// spaces, drop duplicates case-insensitively, cap the list at 5 tags of 24
/// characters. Keep both sides in sync or the two writers disagree.
fn normalize_todo_tags(tags: Vec<String>) -> Result<Vec<String>, String> {
    let mut normalized: Vec<String> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for raw in tags {
        let tag = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if tag.is_empty() {
            continue;
        }
        if tag.chars().count() > 24 {
            return Err("Todo tag must not exceed 24 characters".to_string());
        }
        let key = tag.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        normalized.push(tag);
    }
    if normalized.len() > 5 {
        return Err("A todo must not have more than 5 tags".to_string());
    }
    Ok(normalized)
}

fn validate_todo_status(value: &str) -> Result<(), String> {
    if matches!(value, "pending" | "in_progress" | "completed" | "abandoned") {
        Ok(())
    } else {
        Err(format!("Invalid todo status: {value}"))
    }
}

fn validate_todo_priority(value: &str) -> Result<(), String> {
    if matches!(value, "low" | "medium" | "high") {
        Ok(())
    } else {
        Err(format!("Invalid todo priority: {value}"))
    }
}

fn normalize_optional_todo_value(value: Option<String>) -> Option<String> {
    value.and_then(|item| {
        let trimmed = item.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn validate_todo_due_at(value: Option<String>) -> Result<Option<String>, String> {
    let value = normalize_optional_todo_value(value);
    if let Some(date) = value.as_deref() {
        if chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err()
            && chrono::DateTime::parse_from_rfc3339(date).is_err()
        {
            return Err("Todo due date must be YYYY-MM-DD or RFC 3339".to_string());
        }
    }
    Ok(value)
}

#[tauri::command]
pub async fn list_todos() -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    read_todo_state()
}

#[tauri::command]
pub async fn create_todo(input: CreateTodoInput) -> Result<TodoState, String> {
    create_todo_with_id(input, format!("todo_{}", uuid::Uuid::new_v4()), "user")
}

pub(crate) fn create_reflection_todo(
    day: chrono::NaiveDate,
    title: String,
    description: String,
) -> Result<Option<String>, String> {
    let id = format!("todo_nova_reflection_{day}");
    let result = create_todo_with_id(
        CreateTodoInput {
            topic: None,
            title,
            description,
            tags: Vec::new(),
            priority: None,
            project_path: None,
            due_at: None,
        },
        id.clone(),
        "agent",
    )?;
    Ok(result.items.into_iter().find(|todo| todo.id == id).map(|todo| todo.title))
}

fn create_todo_with_id(input: CreateTodoInput, id: String, source: &str) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let title = normalize_todo_title(&input.title)?;
    let description = normalize_todo_description(&input.description)?;
    let tags = normalize_todo_tags(input.tags)?;
    let priority = input.priority.unwrap_or_else(|| "medium".to_string());
    validate_todo_priority(&priority)?;
    let due_at = validate_todo_due_at(input.due_at)?;
    let project_path = normalize_optional_todo_value(input.project_path);
    let mut state = read_todo_state()?;
    if state.items.iter().any(|todo| todo.id == id || (
        source == "agent" && todo.status != "completed" && todo.title == title
    )) {
        return Ok(state);
    }
    let now = chrono::Utc::now().to_rfc3339();
    let next_order = state
        .items
        .iter()
        .map(|item| item.order)
        .max()
        .unwrap_or(-1)
        + 1;
    state.items.push(TodoItem {
        topic: normalize_todo_tags(input.topic.into_iter().collect())?
            .into_iter()
            .next(),
        id,
        title,
        description,
        progress: Vec::new(),
        tags,
        status: "pending".to_string(),
        priority,
        project_path,
        due_at,
        source: source.to_string(),
        agent_id: None,
        session_id: None,
        created_at: now.clone(),
        updated_at: now,
        completed_at: None,
        history: Vec::new(),
        order: next_order,
    });
    write_todo_state(&state)?;
    Ok(state)
}

#[tauri::command]
pub async fn update_todo(input: UpdateTodoInput) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let mut state = read_todo_state()?;
    let todo = state
        .items
        .iter_mut()
        .find(|todo| todo.id == input.id)
        .ok_or_else(|| format!("Todo not found: {}", input.id))?;
    if let Some(topic) = input.topic {
        todo.topic = normalize_todo_tags(vec![topic])?.into_iter().next();
    }
    if let Some(title) = input.title.as_deref() {
        todo.title = normalize_todo_title(title)?;
    }
    if let Some(description) = input.description.as_deref() {
        todo.description = normalize_todo_description(description)?;
    }
    if let Some(tags) = input.tags {
        todo.tags = normalize_todo_tags(tags)?;
    }
    if input.due_at.is_some() {
        change_todo_due_at(todo, input.due_at, &chrono::Utc::now().to_rfc3339())?;
    }
    if let Some(status) = input.status.as_deref() {
        change_todo_status(todo, status, &chrono::Utc::now().to_rfc3339())?;
    }
    if let Some(priority) = input.priority.as_deref() {
        validate_todo_priority(priority)?;
        todo.priority = priority.to_string();
    }
    if input.project_path.is_some() {
        todo.project_path = normalize_optional_todo_value(input.project_path);
    }
    if input.agent_id.is_some() {
        todo.agent_id = normalize_optional_todo_value(input.agent_id);
    }
    if input.session_id.is_some() {
        todo.session_id = normalize_optional_todo_value(input.session_id);
    }
    todo.updated_at = chrono::Utc::now().to_rfc3339();
    write_todo_state(&state)?;
    Ok(state)
}

#[tauri::command]
pub async fn delete_todo(id: String) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let mut state = read_todo_state()?;
    let before = state.items.len();
    state.items.retain(|todo| todo.id != id);
    if before == state.items.len() {
        return Err(format!("Todo not found: {id}"));
    }
    write_todo_state(&state)?;
    Ok(state)
}

fn normalize_progress_content(value: &str) -> Result<String, String> {
    let content = value.trim().to_string();
    if content.is_empty() {
        return Err("Progress content is required".to_string());
    }
    if content.chars().count() > 50_000 {
        return Err("Progress content must not exceed 50000 characters".to_string());
    }
    Ok(content)
}

fn normalize_progress_percent(value: Option<i32>) -> Result<Option<i32>, String> {
    match value {
        None => Ok(None),
        Some(percent) if (0..=100).contains(&percent) => Ok(Some(percent)),
        Some(_) => Err("Progress percent must be an integer between 0 and 100".to_string()),
    }
}

fn normalize_progress_source(value: Option<String>) -> String {
    match value.as_deref() {
        Some("agent") => "agent".to_string(),
        _ => "user".to_string(),
    }
}

/// Append one checkpoint to the completion timeline. Never rewrites earlier entries.
#[tauri::command]
pub async fn append_todo_progress(input: AppendTodoProgressInput) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let mut state = read_todo_state()?;
    let todo = state
        .items
        .iter_mut()
        .find(|todo| todo.id == input.id)
        .ok_or_else(|| format!("Todo not found: {}", input.id))?;
    append_progress_to_todo(todo, input)?;
    write_todo_state(&state)?;
    Ok(state)
}

fn append_progress_to_todo(todo: &mut TodoItem, input: AppendTodoProgressInput) -> Result<(), String> {
    let now = chrono::Utc::now().to_rfc3339();
    todo.progress.push(ProgressEntry {
        id: format!("progress_{}", uuid::Uuid::new_v4()),
        at: now.clone(),
        content: normalize_progress_content(&input.content)?,
        source: normalize_progress_source(input.source),
        percent: normalize_progress_percent(input.percent)?,
        edited_at: None,
    });
    if input.percent == Some(100) {
        change_todo_status(todo, "completed", &now)?;
    } else if todo.status == "pending" {
        change_todo_status(todo, "in_progress", &now)?;
    }
    todo.updated_at = now;
    Ok(())
}

#[tauri::command]
pub async fn edit_todo_progress(input: EditTodoProgressInput) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let mut state = read_todo_state()?;
    let todo = state
        .items
        .iter_mut()
        .find(|todo| todo.id == input.id)
        .ok_or_else(|| format!("Todo not found: {}", input.id))?;
    let entry = todo
        .progress
        .iter_mut()
        .find(|entry| entry.id == input.entry_id)
        .ok_or_else(|| format!("Progress entry not found: {}", input.entry_id))?;
    let now = chrono::Utc::now().to_rfc3339();
    entry.content = normalize_progress_content(&input.content)?;
    if input.percent.is_some() {
        entry.percent = normalize_progress_percent(input.percent)?;
    }
    entry.edited_at = Some(now.clone());
    if input.percent == Some(100) {
        change_todo_status(todo, "completed", &now)?;
    }
    todo.updated_at = now;
    write_todo_state(&state)?;
    Ok(state)
}

#[tauri::command]
pub async fn delete_todo_progress(input: DeleteTodoProgressInput) -> Result<TodoState, String> {
    let _guard = TODO_WRITE_LOCK
        .lock()
        .map_err(|_| "Todo storage lock is poisoned")?;
    let mut state = read_todo_state()?;
    let todo = state
        .items
        .iter_mut()
        .find(|todo| todo.id == input.id)
        .ok_or_else(|| format!("Todo not found: {}", input.id))?;
    let before = todo.progress.len();
    todo.progress.retain(|entry| entry.id != input.entry_id);
    if todo.progress.len() == before {
        return Err(format!("Progress entry not found: {}", input.entry_id));
    }
    todo.updated_at = chrono::Utc::now().to_rfc3339();
    write_todo_state(&state)?;
    Ok(state)
}

fn read_user_memory_state() -> Result<UserMemoryState, String> {
    let path = user_memory_path()?;
    if !path.exists() {
        return Ok(UserMemoryState {
            version: 3,
            enabled: true,
            sections: Vec::new(),
        });
    }
    let content = std::fs::read_to_string(&path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    let value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))?;
    if matches!(
        value.get("version").and_then(serde_json::Value::as_u64),
        Some(2 | 3)
    ) {
        let mut state: UserMemoryState =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        state.version = 3;
        return Ok(state);
    }
    let enabled = value
        .get("enabled")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let memories = value
        .get("memories")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let now = chrono::Utc::now().to_rfc3339();
    let join_category = |category: &str| {
        memories
            .iter()
            .filter(|item| {
                item.get("category").and_then(serde_json::Value::as_str) == Some(category)
            })
            .filter_map(|item| item.get("content").and_then(serde_json::Value::as_str))
            .collect::<Vec<_>>()
            .join("；")
    };
    let mut sections = Vec::new();
    let overview = join_category("identity");
    if !overview.is_empty() {
        sections.push(UserMemorySection {
            id: format!("section_{}", uuid::Uuid::new_v4()),
            title: "概览".into(),
            content: overview,
            updated_at: now.clone(),
        });
    }
    let preferences = join_category("preference");
    if !preferences.is_empty() {
        sections.push(UserMemorySection {
            id: format!("section_{}", uuid::Uuid::new_v4()),
            title: "协作偏好".into(),
            content: preferences,
            updated_at: now,
        });
    }
    Ok(UserMemoryState {
        version: 3,
        enabled,
        sections,
    })
}

fn write_user_memory_state(state: &UserMemoryState) -> Result<(), String> {
    let path = user_memory_path()?;
    let directory = path
        .parent()
        .ok_or("Unable to locate user-memory directory")?;
    std::fs::create_dir_all(directory)
        .map_err(|error| format!("Unable to create {}: {error}", directory.display()))?;
    let value = serde_json::to_value(state).map_err(|error| error.to_string())?;
    write_private_json(&path, &value)
}

fn is_sensitive_memory(content: &str) -> bool {
    let normalized = content.to_ascii_lowercase();
    [
        "api key",
        "api_key",
        "access token",
        "access_token",
        "password",
        "passwd",
        "private key",
        "secret",
    ]
    .iter()
    .any(|needle| normalized.contains(needle))
}

#[tauri::command]
pub async fn get_user_memory() -> Result<UserMemoryState, String> {
    read_user_memory_state()
}

#[tauri::command]
pub async fn save_user_memory(input: SaveUserMemoryInput) -> Result<UserMemoryState, String> {
    let title = input.title.trim();
    let content = input
        .content
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if title.is_empty() {
        return Err("Memory section title is required".to_string());
    }
    if content.is_empty() {
        return Err("Memory content is required".to_string());
    }
    if is_sensitive_memory(&content) {
        return Err("Sensitive information must not be saved to memory".to_string());
    }

    let mut state = read_user_memory_state()?;
    if !state.enabled {
        return Err("User memory is disabled".to_string());
    }
    let now = chrono::Utc::now().to_rfc3339();
    if let Some(section_id) = input.section_id.as_deref() {
        let memory = state
            .sections
            .iter_mut()
            .find(|memory| memory.id == section_id)
            .ok_or_else(|| format!("User memory section not found: {section_id}"))?;
        memory.title = title.to_string();
        memory.content = content;
        memory.updated_at = now;
    } else {
        state.sections.push(UserMemorySection {
            id: format!("section_{}", uuid::Uuid::new_v4()),
            title: title.to_string(),
            content,
            updated_at: now,
        });
    }
    write_user_memory_state(&state)?;
    Ok(state)
}

#[tauri::command]
pub async fn delete_user_memory(id: String) -> Result<UserMemoryState, String> {
    let mut state = read_user_memory_state()?;
    let before = state.sections.len();
    state.sections.retain(|memory| memory.id != id);
    if state.sections.len() == before {
        return Err("User memory section not found".to_string());
    }
    write_user_memory_state(&state)?;
    Ok(state)
}

#[tauri::command]
pub async fn set_user_memory_enabled(enabled: bool) -> Result<UserMemoryState, String> {
    let mut state = read_user_memory_state()?;
    state.enabled = enabled;
    write_user_memory_state(&state)?;
    Ok(state)
}

// ─── Fact memory (v2.1) ───
//
// The fact and suggestion stores belong to nova (`core/memory`). Studio only
// reads them for display and delegates every mutation to `nova memory ...`,
// so locking, atomic writes and archive semantics stay in one implementation.

/// Mirrors `MemoryFactsStats` in nova's `core/memory/memory-rpc.ts`, plus the
/// settings flag the UI needs to explain why facts are not being injected.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactMemoryStats {
    active: usize,
    archived: usize,
    pending_suggestions: usize,
    /// `memory.enabled` and `memory.facts.enabled` from the agent settings.
    facts_enabled: bool,
    /// `memory.facts.retrievalInterval`: user messages between retrieval calls.
    retrieval_interval: u32,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactMemoryState {
    /// Raw fact records as nova wrote them: the UI renders the payload without
    /// a second schema that would drift from `fact-schema.ts`.
    facts: Vec<serde_json::Value>,
    stats: FactMemoryStats,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactMemoryPatch {
    text: Option<String>,
    kind: Option<String>,
    importance: Option<i64>,
    applicability: Option<String>,
    topics: Option<Vec<String>>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateFactMemoryInput {
    id: String,
    action: String,
    /// Required for `edit`; ignored by pin/unpin/archive/delete.
    patch: Option<FactMemoryPatch>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveMemorySuggestionInput {
    id: String,
    action: String,
}

fn memory_file_path(name: &str) -> Result<PathBuf, String> {
    Ok(nova_agent_dir()?.join("memory").join(name))
}

/// Read one array out of a memory store file.
///
/// Missing files are an empty list and are never created here — the CLI owns
/// creation. A present but malformed file is an error, which the UI shows as an
/// error bar instead of silently pretending the store is empty.
fn read_memory_array(path: &Path, root_key: &str) -> Result<Vec<serde_json::Value>, String> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = std::fs::read_to_string(path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    let value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))?;
    match value.get(root_key) {
        None => Ok(Vec::new()),
        Some(serde_json::Value::Array(items)) => Ok(items.clone()),
        Some(_) => Err(format!(
            "{} must contain a {root_key} array",
            path.display()
        )),
    }
}

/// Read a string field from a raw memory record.
fn json_string_field<'a>(record: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    record.get(key).and_then(serde_json::Value::as_str)
}

/// Same rule as nova: archived or superseded facts are no longer active.
fn fact_is_active(fact: &serde_json::Value) -> bool {
    json_string_field(fact, "archivedAt").is_none()
        && json_string_field(fact, "supersededBy").is_none()
}

fn memory_time_value(value: Option<&str>) -> i64 {
    value
        .and_then(|iso| chrono::DateTime::parse_from_rfc3339(iso).ok())
        .map(|parsed| parsed.timestamp_millis())
        .unwrap_or(0)
}

/// Pinned first, then newest, then id — matches `nova memory list`.
fn compare_facts(left: &serde_json::Value, right: &serde_json::Value) -> std::cmp::Ordering {
    let left_pinned = left.get("pinned").and_then(serde_json::Value::as_bool) == Some(true);
    let right_pinned = right.get("pinned").and_then(serde_json::Value::as_bool) == Some(true);
    if left_pinned != right_pinned {
        return if left_pinned {
            std::cmp::Ordering::Less
        } else {
            std::cmp::Ordering::Greater
        };
    }
    let left_created = memory_time_value(json_string_field(left, "createdAt"));
    let right_created = memory_time_value(json_string_field(right, "createdAt"));
    right_created.cmp(&left_created).then_with(|| {
        json_string_field(left, "id")
            .unwrap_or("")
            .cmp(json_string_field(right, "id").unwrap_or(""))
    })
}

fn suggestion_is_pending(suggestion: &serde_json::Value) -> bool {
    json_string_field(suggestion, "status") == Some("pending")
}

/// Newest first, then id — matches `nova memory suggestions`.
fn compare_suggestions(left: &serde_json::Value, right: &serde_json::Value) -> std::cmp::Ordering {
    let left_created = memory_time_value(json_string_field(left, "createdAt"));
    let right_created = memory_time_value(json_string_field(right, "createdAt"));
    right_created.cmp(&left_created).then_with(|| {
        json_string_field(left, "id")
            .unwrap_or("")
            .cmp(json_string_field(right, "id").unwrap_or(""))
    })
}

fn pending_suggestions(mut suggestions: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    suggestions.retain(suggestion_is_pending);
    suggestions.sort_by(compare_suggestions);
    suggestions
}

/// Drop entries without an id: the UI keys cards by id and cannot act on them.
fn drop_unidentified(mut records: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    records.retain(|record| {
        json_string_field(record, "id")
            .map(|id| !id.trim().is_empty())
            .unwrap_or(false)
    });
    records
}

fn build_fact_memory_state(
    facts: Vec<serde_json::Value>,
    pending_suggestions: usize,
    facts_enabled: bool,
    retrieval_interval: u32,
) -> FactMemoryState {
    let mut facts = drop_unidentified(facts);
    let archived = facts.iter().filter(|fact| !fact_is_active(fact)).count();
    let stats = FactMemoryStats {
        active: facts.len() - archived,
        archived,
        pending_suggestions,
        facts_enabled,
        retrieval_interval,
    };
    facts.sort_by(compare_facts);
    FactMemoryState { facts, stats }
}

/// Nova's default when `memory.facts.retrievalInterval` is absent or invalid.
const DEFAULT_RETRIEVAL_INTERVAL: u32 = 1;
/// Upper bound nova clamps `memory.facts.retrievalInterval` to.
const MAX_RETRIEVAL_INTERVAL: u32 = 50;

/// Facts are off when either `memory.enabled` or `memory.facts.enabled` is
/// false. Only the agent-level settings.json is read (no project overrides);
/// a missing or malformed file means "enabled", like nova's defaults.
fn read_facts_enabled(agent_dir: &Path) -> bool {
    let settings_path = agent_dir.join("settings.json");
    let Ok(content) = std::fs::read_to_string(&settings_path) else {
        return true;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&content) else {
        return true;
    };
    let flag = |pointer: &str| {
        value
            .pointer(pointer)
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(true)
    };
    flag("/memory/enabled") && flag("/memory/facts/enabled")
}

/// `memory.facts.retrievalInterval` from the agent settings.json, mirroring
/// nova's resolver: positive numbers are floored and clamped to 1..=50, and a
/// missing, malformed or non-positive value falls back to the default of 1.
fn read_retrieval_interval(agent_dir: &Path) -> u32 {
    let settings_path = agent_dir.join("settings.json");
    let Ok(content) = std::fs::read_to_string(&settings_path) else {
        return DEFAULT_RETRIEVAL_INTERVAL;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&content) else {
        return DEFAULT_RETRIEVAL_INTERVAL;
    };
    let Some(raw) = value
        .pointer("/memory/facts/retrievalInterval")
        .and_then(serde_json::Value::as_f64)
        .filter(|number| number.is_finite() && *number > 0.0)
    else {
        return DEFAULT_RETRIEVAL_INTERVAL;
    };
    (raw.floor() as i64).clamp(1, MAX_RETRIEVAL_INTERVAL as i64) as u32
}

/// Merge the interval into an existing settings object, creating the
/// `memory.facts` objects on the way and refusing to overwrite a non-object
/// value. Kept pure so the merge rules are testable without touching disk.
fn apply_retrieval_interval(settings: &mut serde_json::Value, interval: u32) -> Result<(), String> {
    if !(1..=MAX_RETRIEVAL_INTERVAL).contains(&interval) {
        return Err(format!(
            "retrievalInterval must be between 1 and {MAX_RETRIEVAL_INTERVAL}"
        ));
    }
    let root = settings
        .as_object_mut()
        .ok_or("settings.json must contain a JSON object")?;
    let memory = root
        .entry("memory")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("settings.json memory must be an object")?;
    let facts = memory
        .entry("facts")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("settings.json memory.facts must be an object")?;
    facts.insert("retrievalInterval".into(), serde_json::json!(interval));
    Ok(())
}

/// Persist the interval into the agent-level settings.json, preserving every
/// other key. Written through `write_private_json` so the file keeps mode 0600
/// and is replaced atomically, like nova's own settings writes.
fn persist_retrieval_interval(agent_dir: &Path, interval: u32) -> Result<(), String> {
    if !(1..=MAX_RETRIEVAL_INTERVAL).contains(&interval) {
        return Err(format!(
            "retrievalInterval must be between 1 and {MAX_RETRIEVAL_INTERVAL}"
        ));
    }
    let settings_path = agent_dir.join("settings.json");
    let mut settings = if settings_path.exists() {
        let content = std::fs::read_to_string(&settings_path)
            .map_err(|error| format!("Unable to read {}: {error}", settings_path.display()))?;
        serde_json::from_str::<serde_json::Value>(&content)
            .map_err(|error| format!("Unable to parse {}: {error}", settings_path.display()))?
    } else {
        serde_json::json!({})
    };
    apply_retrieval_interval(&mut settings, interval)?;
    write_private_json(&settings_path, &settings)
}

/// Ids arrive from the frontend and become subprocess arguments, so accept only
/// the exact shape nova writes: `fact_<uuidv7>` / `sug_<uuidv7>`.
fn validate_memory_id(id: &str, prefix: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if !trimmed.starts_with(prefix) {
        return Err(format!("Invalid memory id: {id}"));
    }
    if trimmed.len() > 64 {
        return Err(format!("Invalid memory id: {id}"));
    }
    if !trimmed
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
        return Err(format!("Invalid memory id: {id}"));
    }
    Ok(trimmed.to_string())
}

/// `update_fact_memory` action → the `nova memory` subcommand that applies it.
fn memory_fact_cli_action(action: &str) -> Result<&'static str, String> {
    match action.trim() {
        "pin" => Ok("pin"),
        "unpin" => Ok("unpin"),
        "archive" => Ok("archive"),
        "delete" => Ok("delete"),
        "edit" => Ok("edit"),
        other => Err(format!("Unsupported fact action: {other}")),
    }
}

/// Same limits as nova's `fact-schema.ts`: a single sentence of at most 200
/// characters and up to three concept labels.
const MAX_FACT_TEXT_CHARS: usize = 200;
const MAX_FACT_TOPICS: usize = 3;
const FACT_KINDS: [&str; 6] = [
    "decision",
    "preference",
    "constraint",
    "project",
    "commitment",
    "event",
];
const FACT_APPLICABILITIES: [&str; 3] = ["universal", "transferable", "project"];

/// A value that starts with `-` would be read as a flag by nova's argument
/// parser, so such values never reach the CLI.
fn reject_option_like(value: &str, field: &str) -> Result<(), String> {
    if value.starts_with('-') {
        return Err(format!("{field} cannot start with '-'"));
    }
    Ok(())
}

/// Build `nova memory edit <id> [--text ...] [--kind ...] ...` from a patch.
///
/// Pure so the argument layout is unit-tested without spawning the CLI. Values
/// are validated here as a first line of defence: nova validates again and its
/// `Error: ...` line is what the UI shows.
fn build_fact_edit_args(id: &str, patch: &FactMemoryPatch) -> Result<Vec<String>, String> {
    let mut args = vec!["edit".to_string(), id.to_string()];
    let mut touched = false;

    if let Some(text) = patch.text.as_deref() {
        let text = text.trim();
        if text.is_empty() {
            return Err("Fact text cannot be empty".to_string());
        }
        if text.chars().count() > MAX_FACT_TEXT_CHARS {
            return Err(format!(
                "Fact text must be at most {MAX_FACT_TEXT_CHARS} characters"
            ));
        }
        reject_option_like(text, "Fact text")?;
        args.push("--text".to_string());
        args.push(text.to_string());
        touched = true;
    }

    if let Some(kind) = patch.kind.as_deref() {
        let kind = kind.trim();
        if !FACT_KINDS.contains(&kind) {
            return Err(format!("Unsupported fact kind: {kind}"));
        }
        args.push("--kind".to_string());
        args.push(kind.to_string());
        touched = true;
    }

    if let Some(importance) = patch.importance {
        if !(1..=5).contains(&importance) {
            return Err(format!("Importance must be between 1 and 5: {importance}"));
        }
        args.push("--importance".to_string());
        args.push(importance.to_string());
        touched = true;
    }

    if let Some(applicability) = patch.applicability.as_deref() {
        let applicability = applicability.trim();
        if !FACT_APPLICABILITIES.contains(&applicability) {
            return Err(format!("Unsupported applicability: {applicability}"));
        }
        args.push("--applicability".to_string());
        args.push(applicability.to_string());
        touched = true;
    }

    if let Some(topics) = patch.topics.as_deref() {
        if topics.len() > MAX_FACT_TOPICS {
            return Err(format!("At most {MAX_FACT_TOPICS} topics are allowed"));
        }
        let mut cleaned: Vec<String> = Vec::new();
        for topic in topics {
            let topic = topic.trim();
            if topic.is_empty() {
                continue;
            }
            if topic.contains(',') {
                return Err("A topic cannot contain a comma".to_string());
            }
            reject_option_like(topic, "A topic")?;
            if !cleaned.iter().any(|kept| kept == topic) {
                cleaned.push(topic.to_string());
            }
        }
        // An empty list clears the labels, so `--topics ""` is intentional.
        args.push("--topics".to_string());
        args.push(cleaned.join(","));
        touched = true;
    }

    if !touched {
        return Err(
            "No fields to update: provide at least one of text, kind, importance, applicability or topics"
                .to_string(),
        );
    }
    Ok(args)
}

/// Full `nova memory` argument vector for one fact mutation.
fn fact_memory_cli_args(
    action: &str,
    id: &str,
    patch: Option<&FactMemoryPatch>,
) -> Result<Vec<String>, String> {
    let action = memory_fact_cli_action(action)?;
    // Ids arrive from the frontend and become subprocess arguments, so validate
    // before they can be paired with a patch.
    let id = validate_memory_id(id, "fact_")?;
    if action != "edit" {
        return Ok(vec![action.to_string(), id]);
    }
    let patch = patch.ok_or_else(|| "Edit action requires a patch".to_string())?;
    build_fact_edit_args(&id, patch)
}

/// `resolve_memory_suggestion` action → `promote` (accept) or `reject`.
fn memory_suggestion_cli_action(action: &str) -> Result<&'static str, String> {
    match action.trim() {
        "accept" => Ok("promote"),
        "reject" => Ok("reject"),
        other => Err(format!("Unsupported suggestion action: {other}")),
    }
}

/// Read the fact store for one agent directory. Kept separate from the Tauri
/// command so the parsing/aggregation path is testable with a temp directory.
pub(crate) fn load_fact_memory(agent_dir: &Path) -> Result<FactMemoryState, String> {
    let facts = read_memory_array(&agent_dir.join("memory").join("facts.json"), "facts")?;
    // A broken suggestion store must not blank the facts page: count degrades to
    // zero, mirroring nova's `countPendingSuggestions`.
    let pending = match read_memory_array(
        &agent_dir.join("memory").join("suggestions.json"),
        "suggestions",
    ) {
        Ok(suggestions) => pending_suggestions(suggestions).len(),
        Err(error) => {
            log::warn!("Unable to read memory suggestions: {}", error);
            0
        }
    };
    Ok(build_fact_memory_state(
        facts,
        pending,
        read_facts_enabled(agent_dir),
        read_retrieval_interval(agent_dir),
    ))
}

#[tauri::command]
pub async fn get_fact_memory() -> Result<FactMemoryState, String> {
    load_fact_memory(&nova_agent_dir()?)
}

/// Set `memory.facts.retrievalInterval` for every new session. The agent reads
/// settings.json when it starts a session, so a running conversation keeps the
/// interval it started with.
#[tauri::command]
pub async fn set_memory_retrieval_interval(interval: u32) -> Result<(), String> {
    let agent_dir = nova_agent_dir()?;
    persist_retrieval_interval(&agent_dir, interval)
}

#[tauri::command]
pub async fn get_memory_suggestions() -> Result<Vec<serde_json::Value>, String> {
    let path = memory_file_path("suggestions.json")?;
    let suggestions = read_memory_array(&path, "suggestions")?;
    Ok(pending_suggestions(suggestions))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactSourceMessage {
    id: String,
    role: String,
    text: String,
    is_source: bool,
}

#[tauri::command]
pub async fn get_fact_memory_source(id: String) -> Result<Vec<FactSourceMessage>, String> {
    let id = validate_memory_id(&id, "fact_")?;
    let path = memory_file_path("facts.json")?;
    tauri::async_runtime::spawn_blocking(move || {
        let facts = read_memory_array(&path, "facts")?;
        let fact = facts
            .iter()
            .find(|fact| json_string_field(fact, "id") == Some(id.as_str()))
            .ok_or_else(|| "找不到这条事实记忆".to_string())?;
        read_fact_source(fact)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_fact_source(fact: &serde_json::Value) -> Result<Vec<FactSourceMessage>, String> {
    let source = &fact["source"];
    let path = json_string_field(source, "sessionFile")
        .filter(|path| Path::new(path).is_absolute() && Path::new(path).extension().is_some_and(|ext| ext == "jsonl"))
        .ok_or_else(|| "这条记忆没有可打开的来源会话".to_string())?;
    let session_id = json_string_field(source, "sessionId").filter(|id| !id.is_empty())
        .ok_or_else(|| "这条记忆缺少来源会话 ID".to_string())?;
    let ids: Vec<&str> = source["entryIds"].as_array().into_iter().flatten()
        .filter_map(serde_json::Value::as_str).collect();
    if ids.is_empty() {
        return Err("这条记忆没有记录来源消息 ID".into());
    }
    let file = std::fs::File::open(path).map_err(|_| "无法打开来源会话文件".to_string())?;
    let mut lines = std::io::BufReader::new(file).lines();
    let header: serde_json::Value = lines.next().and_then(Result::ok)
        .and_then(|line| serde_json::from_str(&line).ok()).ok_or_else(|| "来源会话头无效".to_string())?;
    if json_string_field(&header, "type") != Some("session") || json_string_field(&header, "id") != Some(session_id) {
        return Err("来源文件与会话 ID 不匹配".into());
    }
    let entries: Vec<serde_json::Value> = lines.map_while(Result::ok)
        .filter_map(|line| serde_json::from_str(&line).ok()).collect();
    let mut positions = std::collections::HashMap::new();
    let mut includes_source = vec![false; entries.len()];
    let mut leaf = None;
    for (index, entry) in entries.iter().enumerate() {
        let Some(entry_id) = json_string_field(entry, "id") else { continue };
        let parent = json_string_field(entry, "parentId").and_then(|id| positions.get(id).copied());
        let matches = ids.contains(&entry_id) && json_string_field(entry, "type") == Some("message");
        includes_source[index] = matches || parent.is_some_and(|parent: usize| includes_source[parent]);
        if includes_source[index] {
            leaf = Some(index);
        }
        positions.insert(entry_id, index);
    }
    let mut branch = Vec::new();
    while let Some(index) = leaf {
        let entry = &entries[index];
        leaf = json_string_field(entry, "parentId").and_then(|parent| positions.get(parent).copied()).filter(|parent| *parent < index);
        if json_string_field(entry, "type") != Some("message") {
            continue;
        }
        let message = &entry["message"];
        let role = match json_string_field(message, "role") {
            Some(role @ ("user" | "assistant")) => role,
            _ => continue,
        };
        let id = json_string_field(entry, "id").unwrap_or_default();
        let text = if let Some(text) = message["content"].as_str() {
            text.to_string()
        } else {
            message["content"].as_array().into_iter().flatten()
                .filter(|part| json_string_field(part, "type") == Some("text"))
                .filter_map(|part| json_string_field(part, "text"))
                .collect::<Vec<_>>().join("\n")
        };
        let is_source = ids.contains(&id);
        if is_source || !text.trim().is_empty() {
            branch.push(FactSourceMessage { id: id.to_string(), role: role.to_string(), text, is_source });
        }
    }
    branch.reverse();
    let anchor = branch.iter().position(|message| message.is_source)
        .ok_or_else(|| "来源消息已不存在或无法定位".to_string())?;
    Ok(branch.into_iter().enumerate().filter_map(|(index, message)| {
        (message.is_source || (index >= anchor.saturating_sub(2) && index <= anchor + 3)).then_some(message)
    }).collect())
}

#[tauri::command]
pub async fn update_fact_memory(
    state: State<'_, AgentManagerState>,
    input: UpdateFactMemoryInput,
) -> Result<(), String> {
    let args = fact_memory_cli_args(&input.action, &input.id, input.patch.as_ref())?;
    state.0.run_memory_cli(&args).await?;
    Ok(())
}

#[tauri::command]
pub async fn resolve_memory_suggestion(
    state: State<'_, AgentManagerState>,
    input: ResolveMemorySuggestionInput,
) -> Result<(), String> {
    let action = memory_suggestion_cli_action(&input.action)?;
    let id = validate_memory_id(&input.id, "sug_")?;
    state.0.run_memory_cli(&[action.to_string(), id]).await?;
    Ok(())
}

fn read_json_object(path: &Path, root_key: &str) -> Result<serde_json::Value, String> {
    if !path.exists() {
        return Ok(serde_json::json!({ root_key: {} }));
    }
    let content = std::fs::read_to_string(path)
        .map_err(|error| format!("Unable to read {}: {error}", path.display()))?;
    let value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("Unable to parse {}: {error}", path.display()))?;
    if !value
        .get(root_key)
        .is_some_and(serde_json::Value::is_object)
    {
        return Err(format!(
            "{} must contain a {root_key} object",
            path.display()
        ));
    }
    Ok(value)
}

pub(crate) fn write_private_json(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    let content = serde_json::to_string_pretty(value).map_err(|error| error.to_string())? + "\n";
    let temporary_path = path.with_extension("json.tmp");
    std::fs::write(&temporary_path, content)
        .map_err(|error| format!("Unable to write {}: {error}", temporary_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temporary_path, std::fs::Permissions::from_mode(0o600))
            .map_err(|error| format!("Unable to secure {}: {error}", temporary_path.display()))?;
    }
    std::fs::rename(&temporary_path, path)
        .map_err(|error| format!("Unable to replace {}: {error}", path.display()))
}

#[tauri::command]
pub async fn save_model_configuration(input: ModelConfigurationInput) -> Result<(), String> {
    let provider_id = input.provider_id.trim();
    let model_id = input
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let previous_model_id = input
        .previous_model_id
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty());
    let base_url = input.base_url.trim().trim_end_matches('/');
    let api_key = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if provider_id.is_empty() {
        return Err("Provider ID is required".to_string());
    }
    if model_id.is_some() && base_url.is_empty() {
        return Err("Base URL is required when saving a model".to_string());
    }
    if model_id.is_none() && api_key.is_none() {
        return Err("Nothing to save: provide a model or an API key".to_string());
    }
    if model_id.is_some() {
        if !base_url.starts_with("http://") && !base_url.starts_with("https://") {
            return Err("Base URL must start with http:// or https://".to_string());
        }
        const SUPPORTED_APIS: &[&str] = &[
            "openai-completions",
            "openai-responses",
            "anthropic-messages",
            "google-generative-ai",
        ];
        if !SUPPORTED_APIS.contains(&input.api.as_str()) {
            return Err("Unsupported API type".to_string());
        }
        if input.context_window == 0
            || input.max_tokens == 0
            || input.max_tokens > input.context_window
        {
            return Err("Token limits are invalid".to_string());
        }
    }

    let agent_dir = nova_agent_dir()?;
    std::fs::create_dir_all(&agent_dir)
        .map_err(|error| format!("Unable to create {}: {error}", agent_dir.display()))?;

    if let Some(model_id) = model_id {
        let models_path = agent_dir.join("models.json");
        let mut config = read_json_object(&models_path, "providers")?;
        let providers = config["providers"]
            .as_object_mut()
            .expect("validated providers object");
        let provider = providers
            .entry(provider_id.to_string())
            .or_insert_with(|| serde_json::json!({}));
        let provider_object = provider
            .as_object_mut()
            .ok_or_else(|| format!("Provider {provider_id} must be an object"))?;
        provider_object.insert("baseUrl".to_string(), serde_json::json!(base_url));
        provider_object.insert("api".to_string(), serde_json::json!(input.api));
        let models = provider_object
            .entry("models".to_string())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .ok_or_else(|| format!("Provider {provider_id} models must be an array"))?;
        // The user may have renamed the model in the edit form. Drop the entry
        // they started from, otherwise the id no longer matches and the upsert
        // below appends a duplicate.
        if let Some(previous) = previous_model_id {
            if previous != model_id {
                models.retain(|model| model.get("id").and_then(|id| id.as_str()) != Some(previous));
            }
        }
        let mut model = serde_json::json!({
            "id": model_id,
            "reasoning": input.reasoning,
            "input": if input.images { vec!["text", "image"] } else { vec!["text"] },
            "contextWindow": input.context_window,
            "maxTokens": input.max_tokens,
        });
        if let Some(name) = input
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
        {
            model["name"] = serde_json::json!(name);
        }
        if let Some(existing) = models
            .iter_mut()
            .find(|model| model.get("id").and_then(|id| id.as_str()) == Some(model_id))
        {
            *existing = model;
        } else {
            models.push(model);
        }
        write_private_json(&models_path, &config)?;
    }

    if let Some(api_key) = api_key {
        let auth_path = agent_dir.join("auth.json");
        let mut auth = if auth_path.exists() {
            let content = std::fs::read_to_string(&auth_path)
                .map_err(|error| format!("Unable to read {}: {error}", auth_path.display()))?;
            serde_json::from_str::<serde_json::Value>(&content)
                .map_err(|error| format!("Unable to parse {}: {error}", auth_path.display()))?
        } else {
            serde_json::json!({})
        };
        let auth_object = auth
            .as_object_mut()
            .ok_or("auth.json must contain an object")?;
        auth_object.insert(
            provider_id.to_string(),
            serde_json::json!({ "type": "api_key", "key": api_key }),
        );
        write_private_json(&auth_path, &auth)?;
    }
    Ok(())
}

/// Connection-level provider info for the settings form (api key echo, base URL,
/// protocol). Models are NOT duplicated here — the single model directory comes
/// from `get_model_catalog` so both the settings page and the picker read one
/// payload.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfiguration {
    provider_id: String,
    base_url: Option<String>,
    api: Option<String>,
    /// Plaintext API key. Masking / reveal happens in the frontend only.
    api_key: Option<String>,
    /// Where the key was found: "auth" (auth.json) or "models" (models.json).
    api_key_source: Option<String>,
}

fn read_auth_object(agent_dir: &Path) -> serde_json::Value {
    let auth_path = agent_dir.join("auth.json");
    std::fs::read_to_string(&auth_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}))
}

#[tauri::command]
pub async fn get_model_configurations() -> Result<Vec<ProviderConfiguration>, String> {
    let agent_dir = nova_agent_dir()?;
    let config = read_json_object(&agent_dir.join("models.json"), "providers")?;
    let auth = read_auth_object(&agent_dir);
    let Some(providers) = config["providers"].as_object() else {
        return Ok(Vec::new());
    };
    let mut configurations = Vec::new();
    for (provider_id, provider) in providers {
        let Some(provider_object) = provider.as_object() else {
            continue;
        };
        let auth_key = auth
            .get(provider_id)
            .and_then(|entry| entry.get("key"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        let (api_key, api_key_source) = if let Some(key) = auth_key {
            (Some(key), Some("auth".to_string()))
        } else {
            match provider_object
                .get("apiKey")
                .and_then(serde_json::Value::as_str)
            {
                Some(key) => (Some(key.to_string()), Some("models".to_string())),
                None => (None, None),
            }
        };
        configurations.push(ProviderConfiguration {
            provider_id: provider_id.clone(),
            base_url: provider_object
                .get("baseUrl")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            api: provider_object
                .get("api")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
            api_key,
            api_key_source,
        });
    }
    // Providers connected only through auth.json (no models.json entry) still
    // need to appear so the user can attach models to them.
    if let Some(auth_object) = auth.as_object() {
        for (provider_id, entry) in auth_object {
            if providers.contains_key(provider_id.as_str()) {
                continue;
            }
            configurations.push(ProviderConfiguration {
                provider_id: provider_id.clone(),
                base_url: None,
                api: None,
                api_key: entry
                    .get("key")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                api_key_source: Some("auth".to_string()),
            });
        }
    }
    configurations.sort_by(|left, right| left.provider_id.cmp(&right.provider_id));
    Ok(configurations)
}

fn remove_auth_entry(agent_dir: &Path, provider_id: &str) -> Result<bool, String> {
    let auth_path = agent_dir.join("auth.json");
    if !auth_path.exists() {
        return Ok(false);
    }
    let mut auth = read_auth_object(agent_dir);
    let Some(auth_object) = auth.as_object_mut() else {
        return Ok(false);
    };
    if auth_object.remove(provider_id).is_none() {
        return Ok(false);
    }
    write_private_json(&auth_path, &auth)?;
    Ok(true)
}

#[tauri::command]
pub async fn delete_model_configuration(
    provider_id: String,
    model_id: String,
) -> Result<(), String> {
    let agent_dir = nova_agent_dir()?;
    let models_path = agent_dir.join("models.json");
    let mut config = read_json_object(&models_path, "providers")?;
    let providers = config["providers"]
        .as_object_mut()
        .ok_or("models.json must contain a providers object")?;
    let provider = providers
        .get_mut(provider_id.as_str())
        .ok_or_else(|| format!("Provider {provider_id} is not a custom provider"))?;
    let provider_object = provider
        .as_object_mut()
        .ok_or_else(|| format!("Provider {provider_id} must be an object"))?;
    let models = provider_object
        .get_mut("models")
        .and_then(serde_json::Value::as_array_mut)
        .ok_or_else(|| format!("Provider {provider_id} has no models array"))?;
    let before = models.len();
    models.retain(|model| {
        model.get("id").and_then(serde_json::Value::as_str) != Some(model_id.as_str())
    });
    if models.len() == before {
        return Err(format!(
            "Model {model_id} not found for provider {provider_id}"
        ));
    }
    // Removing a model never removes the provider or its credentials: the
    // provider stays connected so the user can add models back.
    write_private_json(&models_path, &config)?;
    Ok(())
}

#[tauri::command]
pub async fn delete_provider_configuration(provider_id: String) -> Result<(), String> {
    let agent_dir = nova_agent_dir()?;
    let models_path = agent_dir.join("models.json");
    let mut config = read_json_object(&models_path, "providers")?;
    let providers = config["providers"]
        .as_object_mut()
        .ok_or("models.json must contain a providers object")?;
    let mut removed_provider = false;
    if providers.contains_key(provider_id.as_str()) {
        providers.remove(provider_id.as_str());
        write_private_json(&models_path, &config)?;
        removed_provider = true;
    }
    let removed_auth = remove_auth_entry(&agent_dir, &provider_id)?;
    if !removed_provider && !removed_auth {
        return Err(format!("Provider {provider_id} has no local configuration"));
    }
    Ok(())
}

const MAX_PROJECT_SCAN_ENTRIES: usize = 50_000;
const MAX_PROJECT_FILE_RESULTS: usize = 200;
const SKIPPED_PROJECT_DIRS: &[&str] = &[
    ".git",
    ".idea",
    ".next",
    ".turbo",
    ".vite",
    "build",
    "coverage",
    "dist",
    "node_modules",
    "target",
];

/// Managed state wrapper for AgentManager
pub struct AgentManagerState(pub Arc<AgentManager>);

/// Managed state wrapper for the shared delegated task registry
pub struct TaskRegistryState(pub TaskRegistry);

fn expand_home(path: &str) -> PathBuf {
    if path == "~" {
        return std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

fn collect_project_files(cwd: &str, query: &str, limit: usize) -> Result<Vec<String>, String> {
    let root = expand_home(cwd)
        .canonicalize()
        .map_err(|error| format!("Unable to open project directory: {error}"))?;
    if !root.is_dir() {
        return Err("Project path is not a directory".to_string());
    }

    let normalized_query = query.to_lowercase();
    let mut directories = VecDeque::from([root.clone()]);
    let mut matches = Vec::new();
    let mut scanned = 0usize;

    while let Some(directory) = directories.pop_front() {
        let entries = match std::fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            scanned += 1;
            if scanned > MAX_PROJECT_SCAN_ENTRIES {
                break;
            }
            let file_type = match entry.file_type() {
                Ok(file_type) => file_type,
                Err(_) => continue,
            };
            let path = entry.path();
            if file_type.is_dir() {
                let name = entry.file_name();
                if !SKIPPED_PROJECT_DIRS.iter().any(|skipped| name == *skipped) {
                    directories.push_back(path);
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            let Ok(relative) = path.strip_prefix(&root) else {
                continue;
            };
            let display = relative.to_string_lossy().replace('\\', "/");
            if normalized_query.is_empty() || display.to_lowercase().contains(&normalized_query) {
                matches.push(display);
            }
        }
        if scanned > MAX_PROJECT_SCAN_ENTRIES {
            break;
        }
    }

    matches.sort_by(|left, right| {
        let left_lower = left.to_lowercase();
        let right_lower = right.to_lowercase();
        let rank = |path: &str| {
            let file_name = Path::new(path)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or(path);
            if path.starts_with(&normalized_query) {
                0
            } else if file_name.starts_with(&normalized_query) {
                1
            } else {
                2
            }
        };
        rank(&left_lower)
            .cmp(&rank(&right_lower))
            .then_with(|| left_lower.cmp(&right_lower))
    });
    matches.truncate(limit.min(MAX_PROJECT_FILE_RESULTS));
    Ok(matches)
}

#[tauri::command]
pub async fn list_project_files(
    cwd: String,
    query: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        collect_project_files(
            &cwd,
            query.as_deref().unwrap_or_default(),
            limit.unwrap_or(80),
        )
    })
    .await
    .map_err(|error| format!("Project file scan failed: {error}"))?
}

#[tauri::command]
pub async fn ensure_personal_agent(
    state: State<'_, AgentManagerState>,
    cwd: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<Option<AgentInfo>, String> {
    state.0.ensure_personal_agent(cwd.map(|cwd| SpawnRequest {
        cwd,
        model,
        provider,
        worktree_enabled: false,
        parent_agent_id: None,
        args: None,
        depth: 0,
    })).await
}

#[tauri::command]
pub async fn personal_reflection_enabled(state: State<'_, AgentManagerState>) -> Result<bool, String> {
    state.0.reflection_enabled().await
}

#[tauri::command]
pub async fn set_personal_reflection(
    state: State<'_, AgentManagerState>,
    enabled: bool,
) -> Result<(), String> {
    state.0.set_reflection_enabled(enabled).await
}

#[tauri::command]
pub async fn set_personal_workspace(
    state: State<'_, AgentManagerState>,
    cwd: String,
) -> Result<AgentInfo, String> {
    state.0.set_personal_workspace(&cwd).await
}

#[tauri::command]
pub async fn spawn_agent(
    state: State<'_, AgentManagerState>,
    cwd: String,
    model: Option<String>,
    provider: Option<String>,
    worktree_enabled: Option<bool>,
) -> Result<AgentInfo, String> {
    log::info!(
        "[cmd] spawn_agent cwd={:?} model={:?} provider={:?} worktree={:?}",
        cwd,
        model,
        provider,
        worktree_enabled
    );
    let request = SpawnRequest {
        cwd,
        worktree_enabled: worktree_enabled.unwrap_or(false),
        parent_agent_id: None,
        model,
        provider,
        args: None,
        depth: 0,
    };
    let result = state.0.spawn(request).await;
    match &result {
        Ok(info) => log::info!(
            "[cmd] spawn_agent -> id={} status={:?}",
            info.id,
            info.status
        ),
        Err(e) => log::error!("[cmd] spawn_agent -> error: {}", e),
    }
    result
}

#[tauri::command]
pub async fn stop_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    log::info!("[cmd] stop_agent id={}", agent_id);
    state.0.stop(&agent_id).await
}

/// Whether a project directory can host worktree-isolated agents.
#[tauri::command]
pub async fn check_worktree_available(
    state: State<'_, AgentManagerState>,
    cwd: String,
) -> Result<bool, String> {
    Ok(state.0.worktree_available(&cwd).await)
}

/// Files the agent changed inside its worktree, measured against the base commit.
#[tauri::command]
pub async fn get_worktree_status(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<WorktreeStatus, String> {
    state.0.worktree_status(&agent_id).await
}

/// Unified diff of a single file in the agent's worktree, including uncommitted work.
#[tauri::command]
pub async fn get_worktree_diff(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    path: String,
) -> Result<String, String> {
    state.0.worktree_diff(&agent_id, &path).await
}

/// Squash-merge the agent's work into the project. Reports conflicts instead of forcing them.
#[tauri::command]
pub async fn accept_worktree(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<MergeOutcome, String> {
    log::info!("[cmd] accept_worktree id={}", agent_id);
    state.0.accept_worktree(&agent_id).await
}

/// Discard the agent's work and remove its worktree.
#[tauri::command]
pub async fn reject_worktree(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    log::info!("[cmd] reject_worktree id={}", agent_id);
    state.0.reject_worktree(&agent_id).await
}

#[tauri::command]
pub async fn list_agents(state: State<'_, AgentManagerState>) -> Result<Vec<AgentInfo>, String> {
    if let Err(error) = state.0.refresh_sessions().await {
        // Keep showing the last known snapshot if Nova is temporarily
        // unavailable. A later list call can reconcile it again.
        log::warn!("[cmd] unable to refresh Nova sessions: {}", error);
    }
    let list = state.0.list().await;
    state.0.request_all_messages().await;
    log::debug!("[cmd] list_agents -> {} agents", list.len());
    Ok(list)
}

#[tauri::command]
pub async fn get_agent_info(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<AgentInfo, String> {
    log::debug!("[cmd] get_agent_info id={}", agent_id);
    state.0.get_info(&agent_id).await
}

#[tauri::command]
pub async fn activate_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<AgentInfo, String> {
    log::info!("[cmd] activate_agent id={}", agent_id);
    state.0.activate(&agent_id).await
}

#[tauri::command]
pub async fn send_prompt(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    message: String,
    images: Option<Vec<ImageContent>>,
    file_references: Option<Vec<FileReference>>,
    background_agent_ids: Option<Vec<String>>,
) -> Result<(), String> {
    log::info!(
        "[cmd] send_prompt agent_id={} len={} images={:?}",
        agent_id,
        message.len(),
        images.is_some()
    );
    state
        .0
        .send_prompt(
            &agent_id,
            message,
            images,
            file_references,
            background_agent_ids,
        )
        .await
}

#[tauri::command]
pub async fn ask_temporary(
    state: State<'_, AgentManagerState>,
    app: tauri::AppHandle,
    agent_id: String,
    question: String,
    request_id: String,
) -> Result<String, String> {
    log::info!(
        "[cmd] ask_temporary parent={} len={} request={}",
        agent_id,
        question.len(),
        request_id
    );
    let emitter = move |payload: serde_json::Value| {
        if let Err(error) = app.emit("temporary-answer-chunk", &payload) {
            log::warn!("Failed to emit temporary answer chunk: {error}");
        }
    };
    state
        .0
        .temporary_ask(&agent_id, question, request_id, emitter)
        .await
}

#[tauri::command]
pub async fn abort_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    log::info!("[cmd] abort_agent id={}", agent_id);
    state.0.abort(&agent_id).await
}

#[tauri::command]
pub async fn steer_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    message: String,
) -> Result<(), String> {
    state.0.steer(&agent_id, message).await
}

#[tauri::command]
pub async fn cancel_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    reason: Option<String>,
) -> Result<(), String> {
    state.0.cancel(&agent_id, reason).await
}

#[tauri::command]
pub async fn force_stop_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    reason: Option<String>,
    timed_out: Option<bool>,
) -> Result<(), String> {
    state
        .0
        .force_stop(&agent_id, reason, timed_out.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn retry_agent(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    message: Option<String>,
) -> Result<(), String> {
    state.0.retry(&agent_id, message).await
}

#[tauri::command]
pub async fn retry_task(
    manager: State<'_, AgentManagerState>,
    registry: State<'_, TaskRegistryState>,
    task_id: String,
) -> Result<crate::agent_api::AgentTask, String> {
    crate::agent_api::retry_task_impl(manager.0.clone(), registry.0.clone(), &task_id).await
}

#[tauri::command]
pub async fn cancel_task(
    manager: State<'_, AgentManagerState>,
    registry: State<'_, TaskRegistryState>,
    task_id: String,
    reason: Option<String>,
) -> Result<crate::agent_api::AgentTask, String> {
    crate::agent_api::cancel_task_impl(manager.0.clone(), registry.0.clone(), &task_id, reason)
        .await
}

#[tauri::command]
pub async fn list_agent_tasks(state: State<'_, TaskRegistryState>) -> Result<TaskSnapshot, String> {
    Ok(state.0.snapshot().await)
}

#[tauri::command]
pub async fn new_session(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    state.0.new_session(&agent_id).await
}

#[tauri::command]
pub async fn personal_history_page(
    state: State<'_, AgentManagerState>,
    before: String, agent_id: Option<String>,
) -> Result<serde_json::Value, String> {
    state.0.personal_history_page(before, agent_id.as_deref().unwrap_or(crate::agent_manager::PERSONAL_AGENT_ID)).await
}

#[tauri::command]
pub async fn request_messages(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    state.0.request_messages(&agent_id).await
}

#[tauri::command]
pub async fn fork_session(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    entry_id: String,
) -> Result<(), String> {
    state.0.fork_session(&agent_id, entry_id).await
}

#[tauri::command]
pub async fn set_message_feedback(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    entry_id: String,
    rating: Option<String>,
) -> Result<(), String> {
    state.0.set_feedback(&agent_id, entry_id, rating).await
}

#[tauri::command]
pub async fn compact_session(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    instructions: Option<String>,
) -> Result<(), String> {
    state.0.compact(&agent_id, instructions).await
}

#[tauri::command]
pub async fn set_session_name(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    name: String,
) -> Result<(), String> {
    state.0.set_session_name(&agent_id, name).await
}

#[tauri::command]
pub async fn send_extension_ui_response(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    id: String,
    value: Option<String>,
    confirmed: Option<bool>,
    cancelled: Option<bool>,
) -> Result<(), String> {
    log::info!(
        "[cmd] send_extension_ui_response id={} value={:?} confirmed={:?} cancelled={:?}",
        id,
        value,
        confirmed,
        cancelled
    );
    state
        .0
        .send_extension_ui_response(&agent_id, id, value, confirmed, cancelled)
        .await
}

#[tauri::command]
pub async fn request_session_stats(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    state.0.request_session_stats(&agent_id).await
}

#[tauri::command]
pub async fn request_execution_traces(
    state: State<'_, AgentManagerState>,
    agent_id: String,
) -> Result<(), String> {
    state.0.request_execution_traces(&agent_id).await
}

#[tauri::command]
pub async fn request_context_snapshot(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    refresh: Option<bool>,
) -> Result<(), String> {
    state.0.request_context_snapshot(&agent_id, refresh.unwrap_or(false)).await
}

#[tauri::command]
pub async fn revert_file_change(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    path: String,
    patches: Vec<String>,
    created: Option<bool>,
) -> Result<(), String> {
    state
        .0
        .revert_file_change(&agent_id, path, patches, created)
        .await
}

#[tauri::command]
pub async fn get_model_catalog(
    state: State<'_, AgentManagerState>,
) -> Result<serde_json::Value, String> {
    state.0.get_model_catalog().await
}

#[tauri::command]
pub async fn set_model(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    provider: String,
    model_id: String,
) -> Result<(), String> {
    state.0.set_model(&agent_id, provider, model_id).await
}

#[tauri::command]
pub async fn set_tool_permission_mode(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    mode: String,
) -> Result<(), String> {
    state.0.set_tool_permission_mode(&agent_id, mode).await
}

#[tauri::command]
pub async fn respond_tool_permission(
    state: State<'_, AgentManagerState>,
    agent_id: String,
    tool_call_id: String,
    allowed: bool,
) -> Result<bool, String> {
    state
        .0
        .respond_tool_permission(&agent_id, tool_call_id, allowed)
        .await
}

/// Providers supported by nova's built-in `web_search` tool
/// (`packages/nova/src/core/search/config.ts`).
const SEARCH_PROVIDERS: [&str; 7] = [
    "so",
    "duckduckgo",
    "bing",
    "brave",
    "tavily",
    "deepseek",
    "searxng",
];
/// Nova's defaults when the `search` section is absent or invalid.
const DEFAULT_SEARCH_PROVIDER: &str = "so";
const DEFAULT_SEARCH_MAX_RESULTS: u32 = 5;
const DEFAULT_SEARCH_TIMEOUT_MS: u32 = 20_000;
/// Bounds nova clamps `search.maxResults` / `search.timeoutMs` to.
const MAX_SEARCH_RESULTS: u32 = 10;
const MIN_SEARCH_TIMEOUT_MS: u32 = 1_000;
const MAX_SEARCH_TIMEOUT_MS: u32 = 60_000;

/// The `search` section of the agent-level settings.json, resolved the same way
/// nova's `resolveWebSearchConfig` does. `deepseekAuthKeyAvailable` lets the
/// settings page show that the DeepSeek login already provides a search key.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSettingsState {
    pub provider: String,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub max_results: u32,
    pub timeout_ms: u32,
    /// True when auth.json holds a DeepSeek api_key credential.
    pub deepseek_auth_key_available: bool,
}

/// Payload of `saveSearchSettings` from the settings page.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSearchSettingsInput {
    pub provider: String,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub max_results: u32,
    pub timeout_ms: u32,
}

/// Trim + lowercase a provider id and resolve it to the canonical spelling.
/// Unknown ids are rejected so a typo cannot silently switch the provider.
fn normalize_search_provider(value: &str) -> Option<&'static str> {
    let provider = value.trim().to_ascii_lowercase();
    SEARCH_PROVIDERS
        .iter()
        .copied()
        .find(|candidate| *candidate == provider.as_str())
}

fn clamp_search_max_results(value: u32) -> u32 {
    value.clamp(1, MAX_SEARCH_RESULTS)
}

fn clamp_search_timeout_ms(value: u32) -> u32 {
    value.clamp(MIN_SEARCH_TIMEOUT_MS, MAX_SEARCH_TIMEOUT_MS)
}

/// Trimmed non-empty string from a settings entry; whitespace-only means unset.
fn trimmed_search_string(value: Option<&serde_json::Value>) -> Option<String> {
    value
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// One numeric entry of the `search` section: JSON numbers and numeric strings
/// (nova's resolver parses `"7"` too, so the page shows what nova would use),
/// floored and clamped by `clamp`; anything else keeps the default.
fn read_search_number(
    value: Option<&serde_json::Value>,
    default: u32,
    clamp: fn(u32) -> u32,
) -> u32 {
    let parsed = value.and_then(|value| match value {
        serde_json::Value::Number(number) => number.as_f64(),
        serde_json::Value::String(text) => text.trim().parse::<f64>().ok(),
        _ => None,
    });
    parsed
        .filter(|number| number.is_finite())
        // `as u32` saturates, so huge or negative numbers clamp safely.
        .map(|number| clamp(number.floor() as u32))
        .unwrap_or(default)
}

/// `search` from the agent-level settings.json. A missing or malformed file
/// means defaults, like nova's own fallback.
fn read_search_settings(agent_dir: &Path) -> SearchSettingsState {
    let settings_path = agent_dir.join("settings.json");
    let settings = std::fs::read_to_string(&settings_path)
        .ok()
        .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
        .unwrap_or_else(|| serde_json::json!({}));

    SearchSettingsState {
        provider: settings
            .pointer("/search/provider")
            .and_then(serde_json::Value::as_str)
            .and_then(normalize_search_provider)
            .unwrap_or(DEFAULT_SEARCH_PROVIDER)
            .to_string(),
        api_key: trimmed_search_string(settings.pointer("/search/apiKey")),
        base_url: trimmed_search_string(settings.pointer("/search/baseUrl")),
        max_results: read_search_number(
            settings.pointer("/search/maxResults"),
            DEFAULT_SEARCH_MAX_RESULTS,
            clamp_search_max_results,
        ),
        timeout_ms: read_search_number(
            settings.pointer("/search/timeoutMs"),
            DEFAULT_SEARCH_TIMEOUT_MS,
            clamp_search_timeout_ms,
        ),
        deepseek_auth_key_available: has_deepseek_auth_key(agent_dir),
    }
}

/// `deepseek` search reuses the API key `/login` stored in auth.json, so the
/// settings page needs to know whether that credential is already available.
fn has_deepseek_auth_key(agent_dir: &Path) -> bool {
    read_auth_object(agent_dir)
        .get("deepseek")
        .filter(|credential| {
            credential.get("type").and_then(serde_json::Value::as_str) == Some("api_key")
        })
        .and_then(|credential| credential.get("key"))
        .and_then(serde_json::Value::as_str)
        .is_some_and(|key| !key.trim().is_empty())
}

/// Merge the settings page payload into an existing settings object, creating
/// the `search` object on the way and refusing to overwrite a non-object value.
/// Kept pure so the merge rules are testable without touching disk; every
/// unrelated key (top level and inside `search`) is preserved.
fn apply_search_settings(
    settings: &mut serde_json::Value,
    input: &SaveSearchSettingsInput,
) -> Result<(), String> {
    let provider = normalize_search_provider(&input.provider)
        .ok_or_else(|| format!("Unsupported search provider: {}", input.provider.trim()))?;
    let root = settings
        .as_object_mut()
        .ok_or("settings.json must contain a JSON object")?;
    let search = root
        .entry("search")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
        .ok_or("settings.json search must be an object")?;

    search.insert(
        "provider".to_string(),
        serde_json::Value::String(provider.to_string()),
    );
    for (key, value) in [
        ("apiKey", input.api_key.as_deref()),
        ("baseUrl", input.base_url.as_deref()),
    ] {
        match value.map(str::trim).filter(|text| !text.is_empty()) {
            Some(text) => {
                search.insert(key.to_string(), serde_json::Value::String(text.to_string()));
            }
            None => {
                // Blank means "unset", so nova falls back to its env vars and
                // defaults instead of sending an empty credential.
                search.remove(key);
            }
        }
    }
    search.insert(
        "maxResults".to_string(),
        serde_json::json!(clamp_search_max_results(input.max_results)),
    );
    search.insert(
        "timeoutMs".to_string(),
        serde_json::json!(clamp_search_timeout_ms(input.timeout_ms)),
    );
    Ok(())
}

/// Persist the search settings into the agent-level settings.json, preserving
/// every other key, then re-read so the caller sees the effective values
/// (normalized provider, clamped numbers).
fn persist_search_settings(
    agent_dir: &Path,
    input: &SaveSearchSettingsInput,
) -> Result<SearchSettingsState, String> {
    let settings_path = agent_dir.join("settings.json");
    let mut settings = if settings_path.exists() {
        let content = std::fs::read_to_string(&settings_path)
            .map_err(|error| format!("Unable to read {}: {error}", settings_path.display()))?;
        serde_json::from_str::<serde_json::Value>(&content)
            .map_err(|error| format!("Unable to parse {}: {error}", settings_path.display()))?
    } else {
        serde_json::json!({})
    };
    apply_search_settings(&mut settings, input)?;
    std::fs::create_dir_all(agent_dir)
        .map_err(|error| format!("Unable to create {}: {error}", agent_dir.display()))?;
    write_private_json(&settings_path, &settings)?;
    Ok(read_search_settings(agent_dir))
}

#[tauri::command]
pub async fn get_search_settings() -> Result<SearchSettingsState, String> {
    let agent_dir = nova_agent_dir()?;
    Ok(read_search_settings(&agent_dir))
}

#[tauri::command]
pub async fn save_search_settings(
    input: SaveSearchSettingsInput,
) -> Result<SearchSettingsState, String> {
    let agent_dir = nova_agent_dir()?;
    persist_search_settings(&agent_dir, &input)
}

#[cfg(test)]
mod todo_tests {
    use super::*;

    #[test]
    fn progress_starts_pending_tasks_and_preserves_other_statuses() {
        for status in ["pending", "in_progress", "completed", "abandoned"] {
            let mut todo: TodoItem = serde_json::from_value(serde_json::json!({
                "id": "progress-test", "title": "Test", "description": "",
                "status": status, "priority": "medium", "source": "user",
                "createdAt": "2026-11-03T00:00:00Z", "updatedAt": "2026-11-03T00:00:00Z",
                "completedAt": if status == "completed" { Some("2026-11-03T00:00:00Z") } else { None },
                "order": 0
            })).unwrap();
            let original_completed_at = todo.completed_at.clone();
            for index in 0..2 {
                append_progress_to_todo(&mut todo, AppendTodoProgressInput {
                    id: "progress-test".to_string(), content: format!("Checkpoint {index}"),
                    percent: None, source: Some("user".to_string()),
                }).unwrap();
            }
            assert_eq!(todo.status, if status == "pending" { "in_progress" } else { status });
            assert_eq!(todo.completed_at, original_completed_at);
            assert_eq!(todo.progress.len(), 2);
            assert_eq!(todo.history.len(), if status == "pending" { 1 } else { 0 });
            if status == "pending" {
                assert_eq!(todo.history[0].kind, "status_changed");
                assert_eq!(todo.history[0].from.as_deref(), Some("pending"));
                assert_eq!(todo.history[0].to.as_deref(), Some("in_progress"));
                assert_eq!(todo.history[0].changed_at, todo.progress[0].at);
            }
            let before = serde_json::to_value(&todo).unwrap();
            assert!(append_progress_to_todo(&mut todo, AppendTodoProgressInput {
                id: "progress-test".to_string(), content: " ".to_string(), percent: None, source: None,
            }).is_err());
            assert_eq!(serde_json::to_value(&todo).unwrap(), before);
        }
    }

    #[test]
    fn normalizes_todo_title_and_description() {
        assert_eq!(
            normalize_todo_title("  ship   Nova  ").unwrap(),
            "ship Nova"
        );
        assert_eq!(
            normalize_todo_description("  first line\nsecond line  ").unwrap(),
            "first line\nsecond line"
        );
    }

    #[test]
    fn rejects_invalid_todo_values() {
        assert!(normalize_todo_title("   ").is_err());
        assert!(validate_todo_status("abandoned").is_ok());
        assert!(validate_todo_status("cancelled").is_err());
        assert!(validate_todo_priority("urgent").is_err());
        assert!(validate_todo_due_at(Some("tomorrow".to_string())).is_err());
    }

    #[test]
    fn accepts_supported_todo_dates() {
        assert_eq!(
            validate_todo_due_at(Some("2026-09-18".to_string())).unwrap(),
            Some("2026-09-18".to_string())
        );
        assert!(validate_todo_due_at(Some("2026-09-18T08:00:00Z".to_string())).is_ok());
        assert_eq!(validate_todo_due_at(Some("  ".to_string())).unwrap(), None);
    }

    /// The agent's `todo` tool writes this file from TypeScript
    /// (`packages/nova/src/core/todo-store.ts`). Both writers must agree on the
    /// exact shape, so this pins the payload the tool produces.
    #[test]
    fn reads_todos_written_by_the_agent_tool() {
        let content = r#"{
            "version": 1,
            "items": [
                {
                    "id": "todo_c66e90eb-31e8-4571-9d96-467e5fe21bd7",
                    "title": "整理 v1.7 发布说明",
                    "description": "",
                    "status": "pending",
                    "priority": "high",
                    "projectPath": "/Users/dongzj1102/Desktop/Pi-Agent/nova",
                    "dueAt": "2026-09-30",
                    "source": "agent",
                    "agentId": "agent-1234",
                    "sessionId": "agent-1234",
                    "createdAt": "2026-09-17T16:50:03.218Z",
                    "updatedAt": "2026-09-17T16:50:03.218Z",
                    "order": 0
                }
            ]
        }"#;

        let state: TodoState =
            serde_json::from_str(content).expect("agent-written todos must parse");

        assert_eq!(state.version, 1);
        assert_eq!(state.items.len(), 1);
        let todo = &state.items[0];
        assert_eq!(todo.title, "整理 v1.7 发布说明");
        assert_eq!(todo.status, "pending");
        assert_eq!(todo.priority, "high");
        assert_eq!(
            todo.project_path.as_deref(),
            Some("/Users/dongzj1102/Desktop/Pi-Agent/nova")
        );
        assert_eq!(todo.due_at.as_deref(), Some("2026-09-30"));
        assert_eq!(todo.source, "agent");
        assert_eq!(todo.agent_id.as_deref(), Some("agent-1234"));
        assert_eq!(todo.completed_at, None);
        assert!(todo.history.is_empty());
        assert_eq!(todo.order, 0);
    }

    /// The reverse direction: the UI writes the file the agent tool reads.
    #[test]
    fn writes_todos_the_agent_tool_can_read() {
        let state = TodoState {
            version: 1,
            items: vec![TodoItem {
                tags: vec![],
                topic: None,
                id: "todo_1".to_string(),
                title: "Ship the todo tool".to_string(),
                description: "Wire the agent tool to the 待办 page.".to_string(),
                progress: vec![ProgressEntry {
                    id: "progress_1".to_string(),
                    at: "2026-09-17T00:00:00Z".to_string(),
                    content: "已完成联调\n待补充文档".to_string(),
                    source: "user".to_string(),
                    percent: Some(60),
                    edited_at: None,
                }],
                status: "pending".to_string(),
                priority: "medium".to_string(),
                project_path: Some("/tmp/project".to_string()),
                due_at: None,
                source: "user".to_string(),
                agent_id: None,
                session_id: None,
                created_at: "2026-09-17T00:00:00Z".to_string(),
                updated_at: "2026-09-17T00:00:00Z".to_string(),
                completed_at: None,
                history: vec![TodoHistoryEntry {
                    kind: "due_at_changed".to_string(),
                    from: Some("2026-09-30".to_string()),
                    to: Some("2026-10-05".to_string()),
                    changed_at: "2026-09-29T00:00:00Z".to_string(),
                }],
                order: 4,
            }],
        };

        let value = serde_json::to_value(&state).unwrap();
        let item = &value["items"][0];

        // Field names the TypeScript store reads.
        assert_eq!(value["version"], 1);
        assert_eq!(item["projectPath"], "/tmp/project");
        assert_eq!(item["createdAt"], "2026-09-17T00:00:00Z");
        assert_eq!(item["updatedAt"], "2026-09-17T00:00:00Z");
        assert_eq!(item["order"], 4);
        assert_eq!(item["progress"][0]["content"], "已完成联调\n待补充文档");
        assert_eq!(item["progress"][0]["source"], "user");
        assert_eq!(item["progress"][0]["percent"], 60);
        assert!(item.get("completionNotes").is_none());
        let mut restored: TodoState = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(restored.items[0].progress[0].content, "已完成联调\n待补充文档");
        assert_eq!(restored.items[0].history[0].kind, "due_at_changed");
        assert_eq!(item["history"][0]["changedAt"], "2026-09-29T00:00:00Z");
        let todo = &mut restored.items[0];
        change_todo_due_at(todo, Some("2026-10-05".to_string()), "2026-09-30T00:00:00Z").unwrap();
        change_todo_due_at(todo, Some("2026-10-05".to_string()), "2026-09-30T00:00:01Z").unwrap();
        change_todo_status(todo, "completed", "2026-09-30T00:00:02Z").unwrap();
        change_todo_status(todo, "completed", "2026-09-30T00:00:03Z").unwrap();
        assert_eq!(todo.history.len(), 3);
        assert_eq!(todo.history[1].kind, "due_at_changed");
        assert_eq!(todo.history[1].from, None);
        assert_eq!(todo.history[2].kind, "status_changed");
        assert_eq!(todo.completed_at.as_deref(), Some("2026-09-30T00:00:02Z"));
        change_todo_status(todo, "abandoned", "2026-09-30T00:00:04Z").unwrap();
        assert_eq!(todo.status, "abandoned");
        assert!(todo.completed_at.is_none());
        assert_eq!(todo.history.last().unwrap().to.as_deref(), Some("abandoned"));
        assert!(item.get("dueAt").is_some());
        assert!(item.get("completedAt").is_some());
    }
}

#[cfg(test)]
mod memory_tests {
    use super::*;

    #[test]
    fn fact_source_locates_the_user_message_on_its_original_branch() {
        let directory = std::env::temp_dir().join(format!("nova-fact-source-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("session.jsonl");
        let entries = [
            serde_json::json!({"type":"session","id":"session-a"}),
            serde_json::json!({"type":"message","id":"root","parentId":null,"message":{"role":"assistant","content":"Before"}}),
            serde_json::json!({"type":"message","id":"source","parentId":"root","message":{"role":"user","content":[{"type":"text","text":"Use two spaces."}]}}),
            serde_json::json!({"type":"message","id":"reply","parentId":"source","message":{"role":"assistant","content":"Got it."}}),
            serde_json::json!({"type":"message","id":"other","parentId":"root","message":{"role":"user","content":"Another branch."}}),
        ];
        std::fs::write(&path, entries.map(|entry| entry.to_string()).join("\n")).unwrap();
        let fact = serde_json::json!({"source":{"sessionFile":path,"sessionId":"session-a","entryIds":["source"]}});
        let result = read_fact_source(&fact);
        std::fs::remove_dir_all(&directory).unwrap();
        let result = result.unwrap();
        assert_eq!(result.iter().map(|message| message.id.as_str()).collect::<Vec<_>>(), ["root", "source", "reply"]);
        assert!(result[1].is_source);
        assert_eq!(result[1].role, "user");
        assert_eq!(result[1].text, "Use two spaces.");
    }

    /// Shape written by nova's `FactStore` (`core/memory/fact-store.ts`).
    /// Project + transferable + universal facts, one pinned, one archived and
    /// one superseded, so the active/archived split and ordering are pinned.
    const FACTS_FIXTURE: &str = r#"{
        "version": 1,
        "facts": [
            {
                "id": "fact_0192f0c4-1111-7222-8333-444455556661",
                "text": "项目用 npm workspaces 管理依赖",
                "kind": "project",
                "applicability": "project",
                "projects": ["/Users/dongzj1102/Desktop/Pi-Agent/nova"],
                "topics": ["npm"],
                "importance": 4,
                "confidence": 0.9,
                "createdAt": "2026-10-18T08:00:00Z",
                "updatedAt": "2026-10-18T08:00:00Z",
                "retrievalCount": 7,
                "pinned": false,
                "reviewState": "kept",
                "source": {
                    "sessionFile": "/Users/dongzj1102/.nova/agent/sessions/nova/2026-10-18.jsonl",
                    "sessionId": "0192f0c4",
                    "entryIds": ["entry-1"],
                    "extractedAt": "2026-10-18T08:00:00Z",
                    "model": "explicit"
                }
            },
            {
                "id": "fact_0192f0c4-1111-7222-8333-444455556662",
                "text": "用户偏好中文回复",
                "kind": "preference",
                "applicability": "universal",
                "topics": ["language"],
                "importance": 5,
                "confidence": 0.8,
                "createdAt": "2026-10-17T08:00:00Z",
                "updatedAt": "2026-10-17T08:00:00Z",
                "retrievalCount": 3,
                "pinned": true,
                "reviewState": "unreviewed",
                "source": {
                    "sessionFile": "/Users/dongzj1102/.nova/agent/sessions/nova/2026-10-17.jsonl",
                    "sessionId": "0192f0c5",
                    "entryIds": [],
                    "extractedAt": "2026-10-17T08:00:00Z",
                    "model": "explicit"
                }
            },
            {
                "id": "fact_0192f0c4-1111-7222-8333-444455556663",
                "text": "旧的决定已被替代",
                "kind": "decision",
                "applicability": "universal",
                "topics": [],
                "importance": 3,
                "confidence": 0.5,
                "createdAt": "2026-10-16T08:00:00Z",
                "updatedAt": "2026-10-19T08:00:00Z",
                "retrievalCount": 0,
                "pinned": false,
                "supersededBy": "fact_0192f0c4-1111-7222-8333-444455556662",
                "reviewState": "kept",
                "source": {
                    "sessionFile": "/Users/dongzj1102/.nova/agent/sessions/nova/2026-10-16.jsonl",
                    "sessionId": "0192f0c6",
                    "entryIds": [],
                    "extractedAt": "2026-10-16T08:00:00Z",
                    "model": "explicit"
                }
            },
            {
                "id": "fact_0192f0c4-1111-7222-8333-444455556664",
                "text": "手工归档的事实",
                "kind": "event",
                "applicability": "project",
                "projects": ["/Users/dongzj1102/Desktop/Pi-Agent/nova-studio"],
                "topics": [],
                "importance": 1,
                "confidence": 0.5,
                "createdAt": "2026-10-15T08:00:00Z",
                "updatedAt": "2026-10-15T08:00:00Z",
                "retrievalCount": 1,
                "pinned": false,
                "archivedAt": "2026-10-19T09:00:00Z",
                "archiveReason": "manual",
                "reviewState": "kept",
                "source": {
                    "sessionFile": "/Users/dongzj1102/.nova/agent/sessions/nova/2026-10-15.jsonl",
                    "sessionId": "0192f0c7",
                    "entryIds": [],
                    "extractedAt": "2026-10-15T08:00:00Z",
                    "model": "explicit"
                }
            }
        ]
    }"#;

    const SUGGESTIONS_FIXTURE: &str = r#"{
        "version": 1,
        "suggestions": [
            {
                "id": "sug_0192f0c4-1111-7222-8333-444455556671",
                "factIds": ["fact_0192f0c4-1111-7222-8333-444455556662"],
                "action": "create",
                "title": "协作偏好",
                "proposedContent": "用户偏好中文回复，代码注释也用中文。",
                "reason": "多条事实指向同一稳定偏好。",
                "createdAt": "2026-10-18T08:00:00Z",
                "status": "pending"
            },
            {
                "id": "sug_0192f0c4-1111-7222-8333-444455556672",
                "factIds": ["fact_0192f0c4-1111-7222-8333-444455556661"],
                "action": "append",
                "targetSectionId": "section_1",
                "title": "工程约定",
                "proposedContent": "依赖统一用 npm workspaces 管理。",
                "createdAt": "2026-10-17T08:00:00Z",
                "status": "pending"
            },
            {
                "id": "sug_0192f0c4-1111-7222-8333-444455556673",
                "factIds": ["fact_0192f0c4-1111-7222-8333-444455556663"],
                "action": "update",
                "targetSectionId": "section_1",
                "title": "过期的建议",
                "proposedContent": "不该出现在待确认列表里。",
                "createdAt": "2026-10-19T08:00:00Z",
                "status": "accepted"
            }
        ]
    }"#;

    #[test]
    fn parses_fact_memory_written_by_nova() {
        let facts: Vec<serde_json::Value> =
            serde_json::from_str::<serde_json::Value>(FACTS_FIXTURE)
                .unwrap()
                .get("facts")
                .and_then(serde_json::Value::as_array)
                .cloned()
                .unwrap();

        let state = build_fact_memory_state(facts, 2, true, 1);

        assert_eq!(state.stats.active, 2);
        assert_eq!(state.stats.archived, 2);
        assert_eq!(state.stats.pending_suggestions, 2);
        assert!(state.stats.facts_enabled);
        assert_eq!(state.facts.len(), 4);
        // Pinned first, then newest unpinned.
        assert_eq!(
            json_string_field(&state.facts[0], "id"),
            Some("fact_0192f0c4-1111-7222-8333-444455556662")
        );
        assert_eq!(
            json_string_field(&state.facts[1], "id"),
            Some("fact_0192f0c4-1111-7222-8333-444455556661")
        );
        // The payload keeps the fields the UI renders.
        assert_eq!(
            json_string_field(&state.facts[1], "applicability"),
            Some("project")
        );
        assert_eq!(json_string_field(&state.facts[1], "kind"), Some("project"));
        assert_eq!(
            state.facts[1]
                .get("importance")
                .and_then(serde_json::Value::as_u64),
            Some(4)
        );
        assert_eq!(
            state.facts[1]
                .get("retrievalCount")
                .and_then(serde_json::Value::as_u64),
            Some(7)
        );
        assert_eq!(
            state.facts[1]
                .get("projects")
                .and_then(serde_json::Value::as_array)
                .map(|items| items.len()),
            Some(1)
        );
        assert_eq!(
            state.facts[0]
                .pointer("/source/sessionFile")
                .and_then(serde_json::Value::as_str),
            Some("/Users/dongzj1102/.nova/agent/sessions/nova/2026-10-17.jsonl")
        );
    }

    #[test]
    fn drops_records_without_an_id() {
        let records = serde_json::json!([
            { "id": "fact_ok", "text": "kept" },
            { "id": "  ", "text": "blank id" },
            { "text": "no id at all" }
        ]);
        let facts = records.as_array().cloned().unwrap();
        let state = build_fact_memory_state(facts, 0, true, 1);
        assert_eq!(state.facts.len(), 1);
        assert_eq!(json_string_field(&state.facts[0], "id"), Some("fact_ok"));
        assert_eq!(state.stats.active, 1);
    }

    /// A missing store is an empty list and must not be created by reading it.
    #[test]
    fn missing_memory_files_read_as_empty_lists() {
        let directory = std::env::temp_dir().join(format!(
            "nova-studio-memory-test-{}-{}",
            std::process::id(),
            line!()
        ));
        let path = directory.join("facts.json");

        let facts = read_memory_array(&path, "facts").unwrap();

        assert!(facts.is_empty());
        assert!(!path.exists());
        assert!(!directory.exists());
    }

    #[test]
    fn only_pending_suggestions_are_listed() {
        let value: serde_json::Value = serde_json::from_str(SUGGESTIONS_FIXTURE).unwrap();
        let suggestions = value
            .get("suggestions")
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap();

        let pending = pending_suggestions(suggestions);

        assert_eq!(pending.len(), 2);
        // Newest first.
        assert_eq!(
            json_string_field(&pending[0], "id"),
            Some("sug_0192f0c4-1111-7222-8333-444455556671")
        );
        assert_eq!(json_string_field(&pending[0], "action"), Some("create"));
        assert_eq!(
            json_string_field(&pending[0], "proposedContent"),
            Some("用户偏好中文回复，代码注释也用中文。")
        );
        assert_eq!(
            json_string_field(&pending[0], "reason"),
            Some("多条事实指向同一稳定偏好。")
        );
        assert_eq!(
            pending[0]
                .get("factIds")
                .and_then(serde_json::Value::as_array)
                .map(|ids| ids.len()),
            Some(1)
        );
        assert_eq!(
            json_string_field(&pending[1], "id"),
            Some("sug_0192f0c4-1111-7222-8333-444455556672")
        );
        assert!(pending
            .iter()
            .all(|suggestion| json_string_field(suggestion, "status") == Some("pending")));
    }

    #[test]
    fn rejects_unknown_actions_and_foreign_ids() {
        assert_eq!(memory_fact_cli_action("pin").unwrap(), "pin");
        assert_eq!(memory_fact_cli_action(" archive ").unwrap(), "archive");
        assert!(memory_fact_cli_action("explode").is_err());
        assert!(memory_fact_cli_action("promote").is_err());

        assert_eq!(memory_suggestion_cli_action("accept").unwrap(), "promote");
        assert_eq!(memory_suggestion_cli_action("reject").unwrap(), "reject");
        assert!(memory_suggestion_cli_action("promote").is_err());

        assert_eq!(
            validate_memory_id("fact_0192f0c4-1111-7222-8333-444455556662", "fact_").unwrap(),
            "fact_0192f0c4-1111-7222-8333-444455556662"
        );
        // Unknown / malformed ids never reach the CLI as arguments.
        assert!(validate_memory_id("fact_nope; rm -rf /", "fact_").is_err());
        assert!(validate_memory_id("--all", "fact_").is_err());
        assert!(validate_memory_id("sug_0192f0c4", "fact_").is_err());
        assert!(validate_memory_id("", "fact_").is_err());
        assert!(validate_memory_id("sug_0192f0c4", "sug_").is_ok());
    }

    /// Every patch field becomes its own flag, in the order nova documents:
    /// `nova memory edit <id> [--text] [--kind] [--importance] [...]`.
    #[test]
    fn builds_edit_args_for_every_patch_field() {
        let patch = FactMemoryPatch {
            text: Some("  依赖统一用 npm workspaces  ".to_string()),
            kind: Some("decision".to_string()),
            importance: Some(4),
            applicability: Some("project".to_string()),
            topics: Some(vec!["依赖".to_string(), " monorepo ".to_string()]),
        };

        let args = build_fact_edit_args("fact_0192f0c4", &patch).unwrap();

        assert_eq!(
            args,
            vec![
                "edit",
                "fact_0192f0c4",
                "--text",
                "依赖统一用 npm workspaces",
                "--kind",
                "decision",
                "--importance",
                "4",
                "--applicability",
                "project",
                "--topics",
                "依赖,monorepo",
            ]
        );
    }

    /// Only changed fields travel to the CLI; an empty list clears the topics.
    #[test]
    fn builds_edit_args_for_a_partial_patch() {
        let patch = FactMemoryPatch {
            text: None,
            kind: None,
            importance: None,
            applicability: None,
            topics: Some(Vec::new()),
        };

        assert_eq!(
            build_fact_edit_args("fact_0192f0c4", &patch).unwrap(),
            vec!["edit", "fact_0192f0c4", "--topics", ""]
        );
        // Blank / duplicate entries are dropped so the CSV stays canonical.
        let topics = FactMemoryPatch {
            topics: Some(vec!["a".to_string(), " ".to_string(), "a".to_string()]),
            ..patch
        };
        assert_eq!(
            build_fact_edit_args("fact_0192f0c4", &topics).unwrap(),
            vec!["edit", "fact_0192f0c4", "--topics", "a"]
        );
    }

    #[test]
    fn edit_requires_a_patch_and_at_least_one_field() {
        let error = fact_memory_cli_args("edit", "fact_0192f0c4", None).unwrap_err();
        assert!(error.contains("requires a patch"));

        let empty = FactMemoryPatch {
            text: None,
            kind: None,
            importance: None,
            applicability: None,
            topics: None,
        };
        let error = fact_memory_cli_args("edit", "fact_0192f0c4", Some(&empty)).unwrap_err();
        assert!(error.contains("No fields to update"));

        // pin/archive still build the two-argument form and ignore a patch.
        assert_eq!(
            fact_memory_cli_args("archive", "fact_0192f0c4", None).unwrap(),
            vec!["archive", "fact_0192f0c4"]
        );
        assert_eq!(
            fact_memory_cli_args(" pin ", "fact_0192f0c4", Some(&empty)).unwrap(),
            vec!["pin", "fact_0192f0c4"]
        );
        // Ids are validated even when a patch is present.
        assert!(fact_memory_cli_args("edit", "--all", Some(&empty)).is_err());
    }

    #[test]
    fn edit_patch_values_are_validated_before_reaching_the_cli() {
        let base = FactMemoryPatch {
            text: None,
            kind: None,
            importance: None,
            applicability: None,
            topics: None,
        };
        let long = "字".repeat(MAX_FACT_TEXT_CHARS + 1);
        let cases = [
            FactMemoryPatch {
                text: Some("   ".to_string()),
                ..base.clone()
            },
            FactMemoryPatch {
                text: Some("--json".to_string()),
                ..base.clone()
            },
            FactMemoryPatch {
                text: Some(long),
                ..base.clone()
            },
            FactMemoryPatch {
                kind: Some("gossip".to_string()),
                ..base.clone()
            },
            FactMemoryPatch {
                importance: Some(0),
                ..base.clone()
            },
            FactMemoryPatch {
                importance: Some(6),
                ..base.clone()
            },
            FactMemoryPatch {
                applicability: Some("global".to_string()),
                ..base.clone()
            },
            FactMemoryPatch {
                topics: Some(vec![
                    "a".to_string(),
                    "b".to_string(),
                    "c".to_string(),
                    "d".to_string(),
                ]),
                ..base.clone()
            },
            FactMemoryPatch {
                topics: Some(vec!["a,b".to_string()]),
                ..base.clone()
            },
        ];
        for patch in cases {
            assert!(
                build_fact_edit_args("fact_0192f0c4", &patch).is_err(),
                "expected a validation error for {patch:?}"
            );
        }

        // Exactly 200 characters is still accepted.
        let patch = FactMemoryPatch {
            text: Some("字".repeat(MAX_FACT_TEXT_CHARS)),
            ..base
        };
        assert!(build_fact_edit_args("fact_0192f0c4", &patch).is_ok());
    }

    /// The payload `updateFactMemory` sends from tauri-bridge.ts must deserialize
    /// as-is, including a legacy pin call without a patch.
    #[test]
    fn update_fact_memory_input_accepts_the_frontend_payload() {
        let edit: UpdateFactMemoryInput = serde_json::from_value(serde_json::json!({
            "id": "fact_0192f0c4",
            "action": "edit",
            "patch": {
                "text": "依赖统一用 npm workspaces",
                "kind": "decision",
                "importance": 4,
                "applicability": "project",
                "topics": ["依赖", "构建"]
            }
        }))
        .unwrap();
        assert_eq!(
            fact_memory_cli_args(&edit.action, &edit.id, edit.patch.as_ref()).unwrap(),
            vec![
                "edit",
                "fact_0192f0c4",
                "--text",
                "依赖统一用 npm workspaces",
                "--kind",
                "decision",
                "--importance",
                "4",
                "--applicability",
                "project",
                "--topics",
                "依赖,构建",
            ]
        );

        let pin: UpdateFactMemoryInput = serde_json::from_value(serde_json::json!({
            "id": "fact_0192f0c4",
            "action": "pin"
        }))
        .unwrap();
        assert_eq!(
            fact_memory_cli_args(&pin.action, &pin.id, pin.patch.as_ref()).unwrap(),
            vec!["pin", "fact_0192f0c4"]
        );
    }

    /// End-to-end read path over a preseeded agent directory: the same layout
    /// `NOVA_CODING_AGENT_DIR` points at in production.
    #[test]
    fn loads_fact_memory_from_a_preseeded_agent_directory() {
        let agent_dir = std::env::temp_dir().join(format!(
            "nova-studio-memory-store-{}-{}",
            std::process::id(),
            line!()
        ));
        let memory_dir = agent_dir.join("memory");
        std::fs::create_dir_all(&memory_dir).unwrap();
        std::fs::write(memory_dir.join("facts.json"), FACTS_FIXTURE).unwrap();
        std::fs::write(memory_dir.join("suggestions.json"), SUGGESTIONS_FIXTURE).unwrap();
        std::fs::write(
            agent_dir.join("settings.json"),
            r#"{"memory":{"enabled":true,"facts":{"enabled":false}}}"#,
        )
        .unwrap();
        let before_facts = std::fs::read(memory_dir.join("facts.json")).unwrap();

        let state = load_fact_memory(&agent_dir).unwrap();

        assert_eq!(state.stats.active, 2);
        assert_eq!(state.stats.archived, 2);
        assert_eq!(state.stats.pending_suggestions, 2);
        assert!(!state.stats.facts_enabled);
        // Reading never rewrites or creates store files.
        assert_eq!(
            std::fs::read(memory_dir.join("facts.json")).unwrap(),
            before_facts
        );
        assert!(memory_dir.join("suggestions.json").exists());

        std::fs::remove_dir_all(&agent_dir).unwrap();
    }

    /// No store yet: empty lists and no files created, pending count zero even
    /// though suggestions.json is absent.
    #[test]
    fn empty_agent_directory_has_no_facts_and_creates_nothing() {
        let agent_dir = std::env::temp_dir().join(format!(
            "nova-studio-memory-empty-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&agent_dir).unwrap();

        let state = load_fact_memory(&agent_dir).unwrap();

        assert!(state.facts.is_empty());
        assert_eq!(
            state.stats,
            FactMemoryStats {
                active: 0,
                archived: 0,
                pending_suggestions: 0,
                facts_enabled: true,
                retrieval_interval: 1,
            }
        );
        assert!(!agent_dir.join("memory").exists());

        std::fs::remove_dir_all(&agent_dir).unwrap();
    }

    #[test]
    fn broken_fact_file_is_an_error_not_an_empty_list() {
        let agent_dir = std::env::temp_dir().join(format!(
            "nova-studio-memory-broken-{}-{}",
            std::process::id(),
            line!()
        ));
        let memory_dir = agent_dir.join("memory");
        std::fs::create_dir_all(&memory_dir).unwrap();
        std::fs::write(memory_dir.join("facts.json"), "not json").unwrap();

        let error = load_fact_memory(&agent_dir).expect_err("malformed facts must surface");
        assert!(error.contains("Unable to parse"));

        // A broken suggestion store only degrades the pending count.
        std::fs::write(memory_dir.join("facts.json"), FACTS_FIXTURE).unwrap();
        std::fs::write(memory_dir.join("suggestions.json"), "{").unwrap();
        let state = load_fact_memory(&agent_dir).unwrap();
        assert_eq!(state.stats.pending_suggestions, 0);
        assert_eq!(state.stats.active, 2);

        std::fs::remove_dir_all(&agent_dir).unwrap();
    }

    /// Facts are disabled when either flag is false; a broken settings file
    /// means "enabled" so a corrupt config cannot hide the page.
    #[test]
    fn reads_facts_enabled_from_agent_settings() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-memory-settings-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("settings.json");

        assert!(read_facts_enabled(&base), "missing settings means enabled");

        std::fs::write(&path, r#"{"memory":{"facts":{"enabled":false}}}"#).unwrap();
        assert!(!read_facts_enabled(&base));

        std::fs::write(&path, r#"{"memory":{"enabled":false}}"#).unwrap();
        assert!(!read_facts_enabled(&base));

        std::fs::write(&path, r#"{"memory":{"facts":{"enabled":true}}}"#).unwrap();
        assert!(read_facts_enabled(&base));

        std::fs::write(&path, "not json").unwrap();
        assert!(read_facts_enabled(&base));

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// The interval mirrors nova's resolver: missing or malformed means 1,
    /// fractional values are floored, and everything is clamped to 1..=50.
    #[test]
    fn reads_retrieval_interval_from_agent_settings() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-memory-interval-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("settings.json");

        assert_eq!(read_retrieval_interval(&base), 1, "missing settings");

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":3}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 3);

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":2.7}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 2);

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":0}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 1);

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":-4}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 1);

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":500}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 50);

        std::fs::write(&path, r#"{"memory":{"facts":{"retrievalInterval":"3"}}}"#).unwrap();
        assert_eq!(read_retrieval_interval(&base), 1, "strings are ignored");

        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read_retrieval_interval(&base), 1);

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Writing preserves unrelated keys, creates missing objects, and rejects
    /// a non-object `memory` section instead of dropping the user's settings.
    #[test]
    fn applies_retrieval_interval_to_settings_object() {
        let mut settings = serde_json::json!({
            "defaultModel": "provider/model",
            "memory": { "enabled": true, "facts": { "enabled": true, "maxPromptFacts": 9 } }
        });
        apply_retrieval_interval(&mut settings, 4).unwrap();
        assert_eq!(
            settings.pointer("/memory/facts/retrievalInterval").unwrap(),
            4
        );
        assert_eq!(settings.pointer("/memory/facts/maxPromptFacts").unwrap(), 9);
        assert_eq!(settings.pointer("/memory/enabled").unwrap(), true);
        assert_eq!(settings.pointer("/defaultModel").unwrap(), "provider/model");

        let mut empty = serde_json::json!({});
        apply_retrieval_interval(&mut empty, 1).unwrap();
        assert_eq!(empty.pointer("/memory/facts/retrievalInterval").unwrap(), 1);

        let mut broken = serde_json::json!({ "memory": "oops" });
        assert!(apply_retrieval_interval(&mut broken, 2).is_err());

        let mut out_of_range = serde_json::json!({});
        assert!(apply_retrieval_interval(&mut out_of_range, 0).is_err());
        assert!(apply_retrieval_interval(&mut out_of_range, 51).is_err());
    }

    #[test]
    fn persists_retrieval_interval_and_round_trips_through_the_reader() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-memory-interval-write-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(
            base.join("settings.json"),
            r#"{"memory":{"facts":{"enabled":true}}}"#,
        )
        .unwrap();

        persist_retrieval_interval(&base, 5).unwrap();

        assert_eq!(read_retrieval_interval(&base), 5);
        let content = std::fs::read_to_string(base.join("settings.json")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(value.pointer("/memory/facts/enabled").unwrap(), true);
        assert!(!base.join("settings.json.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(base.join("settings.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        assert!(persist_retrieval_interval(&base, 0).is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// The 网络搜索 page must render nova's defaults before anything is saved,
    /// and degrade to them when settings.json is malformed.
    #[test]
    fn search_settings_default_to_nova_values_when_file_is_missing() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-search-defaults-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();

        let state = read_search_settings(&base);
        assert_eq!(state.provider, DEFAULT_SEARCH_PROVIDER);
        assert_eq!(state.api_key, None);
        assert_eq!(state.base_url, None);
        assert_eq!(state.max_results, DEFAULT_SEARCH_MAX_RESULTS);
        assert_eq!(state.timeout_ms, DEFAULT_SEARCH_TIMEOUT_MS);
        assert!(!state.deepseek_auth_key_available);

        std::fs::write(base.join("settings.json"), "not json").unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.provider, DEFAULT_SEARCH_PROVIDER);
        assert_eq!(state.max_results, DEFAULT_SEARCH_MAX_RESULTS);
        assert_eq!(state.timeout_ms, DEFAULT_SEARCH_TIMEOUT_MS);

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Read path mirrors nova's resolver: trimmed/lowercased providers, unknown
    /// providers fall back to `so`, numbers are floored and clamped, strings are
    /// ignored, and blank credentials read as unset.
    #[test]
    fn reads_search_settings_from_agent_settings() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-search-read-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("settings.json");

        std::fs::write(
            &path,
            r#"{"defaultModel":"provider/model","search":{"provider":"  Brave ","apiKey":"  sk-brave  ","baseUrl":" https://api.example.com ","maxResults":42,"timeoutMs":999,"customFlag":true}}"#,
        )
        .unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.provider, "brave");
        assert_eq!(state.api_key.as_deref(), Some("sk-brave"));
        assert_eq!(state.base_url.as_deref(), Some("https://api.example.com"));
        assert_eq!(state.max_results, MAX_SEARCH_RESULTS);
        assert_eq!(state.timeout_ms, MIN_SEARCH_TIMEOUT_MS);

        // Unknown providers fall back to the default; fractions are floored.
        std::fs::write(
            &path,
            r#"{"search":{"provider":"google","maxResults":3.9,"timeoutMs":2500.8}}"#,
        )
        .unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.provider, DEFAULT_SEARCH_PROVIDER);
        assert_eq!(state.max_results, 3);
        assert_eq!(state.timeout_ms, 2_500);

        // Numeric strings are accepted (nova parses them too); booleans and
        // other types fall back to the defaults.
        std::fs::write(&path, r#"{"search":{"maxResults":"7","timeoutMs":true}}"#).unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.max_results, 7);
        assert_eq!(state.timeout_ms, DEFAULT_SEARCH_TIMEOUT_MS);

        std::fs::write(
            &path,
            r#"{"search":{"maxResults":" 3 ","timeoutMs":"2500"}}"#,
        )
        .unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.max_results, 3);
        assert_eq!(state.timeout_ms, 2_500);

        // Zero / negative values clamp up, huge values clamp down.
        std::fs::write(&path, r#"{"search":{"maxResults":0,"timeoutMs":-500}}"#).unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.max_results, 1);
        assert_eq!(state.timeout_ms, MIN_SEARCH_TIMEOUT_MS);

        std::fs::write(&path, r#"{"search":{"maxResults":1e9,"timeoutMs":1e9}}"#).unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.max_results, MAX_SEARCH_RESULTS);
        assert_eq!(state.timeout_ms, MAX_SEARCH_TIMEOUT_MS);

        // Whitespace-only credentials read as unset.
        std::fs::write(&path, r#"{"search":{"apiKey":"   ","baseUrl":""}}"#).unwrap();
        let state = read_search_settings(&base);
        assert_eq!(state.api_key, None);
        assert_eq!(state.base_url, None);

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// `deepseek` search reuses the `/login` credential, so the page needs to
    /// know whether auth.json already holds an `api_key` (oauth does not count).
    #[test]
    fn search_settings_detect_deepseek_api_key_credential() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-search-auth-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        let auth_path = base.join("auth.json");

        assert!(
            !read_search_settings(&base).deepseek_auth_key_available,
            "missing auth.json"
        );

        std::fs::write(
            &auth_path,
            r#"{"deepseek":{"type":"api_key","key":"sk-deepseek"}}"#,
        )
        .unwrap();
        assert!(read_search_settings(&base).deepseek_auth_key_available);

        // OAuth tokens are not an API key.
        std::fs::write(&auth_path, r#"{"deepseek":{"type":"oauth","key":"token"}}"#).unwrap();
        assert!(!read_search_settings(&base).deepseek_auth_key_available);

        // Empty / whitespace keys are not usable.
        std::fs::write(&auth_path, r#"{"deepseek":{"type":"api_key","key":"  "}}"#).unwrap();
        assert!(!read_search_settings(&base).deepseek_auth_key_available);

        // Other providers do not leak into the DeepSeek check.
        std::fs::write(
            &auth_path,
            r#"{"brave":{"type":"api_key","key":"sk-brave"}}"#,
        )
        .unwrap();
        assert!(!read_search_settings(&base).deepseek_auth_key_available);

        // Malformed auth.json reads as absent.
        std::fs::write(&auth_path, "not json").unwrap();
        assert!(!read_search_settings(&base).deepseek_auth_key_available);

        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Saving merges into the page's own section: unrelated settings and unknown
    /// keys inside `search` survive, blank credentials are removed, numbers are
    /// clamped, and a broken `search` section is an error rather than data loss.
    #[test]
    fn applies_search_settings_to_settings_object() {
        let mut settings = serde_json::json!({
            "defaultModel": "provider/model",
            "search": { "provider": "bing", "apiKey": "old-key", "customFlag": true },
            "memory": { "enabled": true }
        });
        let input = SaveSearchSettingsInput {
            provider: "  DEEPSEEK ".to_string(),
            api_key: Some("  sk-deepseek  ".to_string()),
            base_url: Some("   ".to_string()),
            max_results: 25,
            timeout_ms: 10,
        };
        apply_search_settings(&mut settings, &input).unwrap();
        assert_eq!(settings.pointer("/search/provider").unwrap(), "deepseek");
        assert_eq!(settings.pointer("/search/apiKey").unwrap(), "sk-deepseek");
        assert!(
            settings.pointer("/search/baseUrl").is_none(),
            "blank baseUrl must be removed"
        );
        assert_eq!(settings.pointer("/search/maxResults").unwrap(), 10);
        assert_eq!(settings.pointer("/search/timeoutMs").unwrap(), 1_000);
        assert_eq!(settings.pointer("/search/customFlag").unwrap(), true);
        assert_eq!(settings.pointer("/defaultModel").unwrap(), "provider/model");
        assert_eq!(settings.pointer("/memory/enabled").unwrap(), true);

        // Omitting the credentials removes them from the section.
        let cleared = SaveSearchSettingsInput {
            provider: "so".to_string(),
            api_key: None,
            base_url: None,
            max_results: 0,
            timeout_ms: 120_000,
        };
        apply_search_settings(&mut settings, &cleared).unwrap();
        assert_eq!(settings.pointer("/search/provider").unwrap(), "so");
        assert!(settings.pointer("/search/apiKey").is_none());
        assert!(settings.pointer("/search/baseUrl").is_none());
        assert_eq!(settings.pointer("/search/maxResults").unwrap(), 1);
        assert_eq!(settings.pointer("/search/timeoutMs").unwrap(), 60_000);

        // A settings.json without a `search` section gets one created.
        let mut bare = serde_json::json!({ "theme": "dark" });
        apply_search_settings(&mut bare, &cleared).unwrap();
        assert_eq!(bare.pointer("/search/provider").unwrap(), "so");
        assert_eq!(bare.pointer("/theme").unwrap(), "dark");

        // A non-object `search` section is refused instead of overwritten.
        let mut broken = serde_json::json!({ "search": "oops" });
        let error = apply_search_settings(&mut broken, &cleared).unwrap_err();
        assert!(error.contains("search"));

        // Unknown providers are rejected and leave the object untouched.
        let mut untouched = serde_json::json!({ "search": { "provider": "so" } });
        let unknown = SaveSearchSettingsInput {
            provider: "google".to_string(),
            ..cleared
        };
        let error = apply_search_settings(&mut untouched, &unknown).unwrap_err();
        assert!(error.contains("Unsupported search provider"));
        assert_eq!(untouched.pointer("/search/provider").unwrap(), "so");
    }

    /// Persist round-trips through the reader while preserving unrelated keys,
    /// removes cleared credentials, leaves no `.tmp` behind and keeps 0600.
    #[test]
    fn persists_search_settings_and_round_trips_through_the_reader() {
        let base = std::env::temp_dir().join(format!(
            "nova-studio-search-write-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(
            base.join("settings.json"),
            r#"{"defaultModel":"provider/model","search":{"keep":1},"memory":{"enabled":true}}"#,
        )
        .unwrap();

        let input = SaveSearchSettingsInput {
            provider: "  Tavily ".to_string(),
            api_key: Some("  tvly-1  ".to_string()),
            base_url: Some("  https://searx.example  ".to_string()),
            max_results: 7,
            timeout_ms: 12_000,
        };
        let state = persist_search_settings(&base, &input).unwrap();
        assert_eq!(state.provider, "tavily");
        assert_eq!(state.api_key.as_deref(), Some("tvly-1"));
        assert_eq!(state.base_url.as_deref(), Some("https://searx.example"));
        assert_eq!(state.max_results, 7);
        assert_eq!(state.timeout_ms, 12_000);

        let content = std::fs::read_to_string(base.join("settings.json")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(value.pointer("/defaultModel").unwrap(), "provider/model");
        assert_eq!(value.pointer("/memory/enabled").unwrap(), true);
        assert_eq!(value.pointer("/search/keep").unwrap(), 1);
        assert_eq!(value.pointer("/search/apiKey").unwrap(), "tvly-1");
        assert!(!base.join("settings.json.tmp").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(base.join("settings.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // Clearing a credential removes the key from disk.
        let cleared = SaveSearchSettingsInput {
            provider: "so".to_string(),
            api_key: None,
            base_url: None,
            max_results: 5,
            timeout_ms: 20_000,
        };
        let state = persist_search_settings(&base, &cleared).unwrap();
        assert_eq!(state.api_key, None);
        assert_eq!(state.base_url, None);
        let content = std::fs::read_to_string(base.join("settings.json")).unwrap();
        let value: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert!(value.pointer("/search/apiKey").is_none());
        assert!(value.pointer("/search/baseUrl").is_none());
        assert_eq!(value.pointer("/search/keep").unwrap(), 1);

        // Rejecting an unknown provider leaves the file byte-for-byte intact.
        let before = std::fs::read_to_string(base.join("settings.json")).unwrap();
        let unknown = SaveSearchSettingsInput {
            provider: "google".to_string(),
            ..cleared
        };
        assert!(persist_search_settings(&base, &unknown).is_err());
        assert_eq!(
            std::fs::read_to_string(base.join("settings.json")).unwrap(),
            before
        );

        std::fs::remove_dir_all(&base).unwrap();
    }
}
