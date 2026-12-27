use serde_json::Value;
use std::{
    fs::{self, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

fn catalog_path(window: &tauri::WebviewWindow) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("仅主窗口可访问模型实验".into());
    }
    Ok(crate::commands::nova_agent_dir()?.join("experiments.json"))
}

fn read_catalog(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub fn read_experiments(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    read_catalog(&catalog_path(&window)?)
}

#[tauri::command]
pub fn save_experiments(
    window: tauri::WebviewWindow,
    expected: Option<String>,
    content: String,
) -> Result<bool, String> {
    let projects: Value = serde_json::from_str(&content).map_err(|error| error.to_string())?;
    if !projects.is_array() {
        return Err("实验数据格式无效".into());
    }
    let path = catalog_path(&window)?;
    let dir = path.parent().unwrap();
    fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    // Nova CLI uses the same lock and atomically replaces the catalog.
    let lock = dir.join("experiments.lock");
    fs::create_dir(&lock).map_err(|error| error.to_string())?;
    let temp = dir.join(format!(".experiments-{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        if read_catalog(&path)? != expected {
            return Ok(false);
        }
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|error| error.to_string())?;
        file.write_all(content.as_bytes())
            .map_err(|error| error.to_string())?;
        drop(file);
        fs::rename(&temp, path).map_err(|error| error.to_string())?;
        Ok(true)
    })();
    let _ = fs::remove_file(temp);
    let _ = fs::remove_dir(lock);
    result
}
