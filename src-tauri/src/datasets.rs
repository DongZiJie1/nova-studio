use base64::Engine;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

fn grant(window: &tauri::WebviewWindow, root: &str) -> Result<PathBuf, String> {
    if window.label() != "main" {
        return Err("仅主窗口可访问数据集".into());
    }
    let dir = window
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("dataset-grants");
    Ok(dir.join(format!("{:x}", Sha256::digest(root.as_bytes()))))
}

#[tauri::command]
pub async fn pick_dataset(
    window: tauri::WebviewWindow,
    directory: bool,
    multiple: bool,
) -> Result<Vec<String>, String> {
    if window.label() != "main" {
        return Err("仅主窗口可选择数据集".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let picker = window.dialog().file().set_parent(&window);
        let chosen = match (directory, multiple) {
            (true, true) => picker.blocking_pick_folders(),
            (false, true) => picker.blocking_pick_files(),
            (true, false) => picker.blocking_pick_folder().map(|p| vec![p]),
            (false, false) => picker.blocking_pick_file().map(|p| vec![p]),
        };
        chosen
            .unwrap_or_default()
            .into_iter()
            .map(|path| {
                let path = path
                    .into_path()
                    .map_err(|e| e.to_string())?
                    .canonicalize()
                    .map_err(|e| e.to_string())?;
                let root = path.to_str().ok_or("路径编码不支持")?.to_owned();
                let file = grant(&window, &root)?;
                fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
                fs::write(file, if directory { "dir" } else { "file" })
                    .map_err(|e| e.to_string())?;
                Ok(root)
            })
            .collect::<Result<Vec<_>, String>>()
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn preview_dataset(
    window: tauri::WebviewWindow,
    root: String,
    parts: Vec<String>,
) -> Result<Value, String> {
    let file = grant(&window, &root)?;
    tauri::async_runtime::spawn_blocking(move || {
        let kind =
            fs::read_to_string(file).map_err(|_| "请在编辑版本中选择本地文件或文件夹以授权预览")?;
        let root = Path::new(&root);
        if root.canonicalize().ok().as_deref() != Some(root) || root.is_dir() != (kind == "dir") {
            return Err("数据集已移动或不可用，请重新选择".to_string());
        }
        preview(root, &parts).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn preview(root: &Path, parts: &[String]) -> std::io::Result<Value> {
    let mut path = root.to_owned();
    for name in parts {
        if !matches!(
            Path::new(name).components().collect::<Vec<_>>().as_slice(),
            [std::path::Component::Normal(_)]
        ) {
            return Err(std::io::ErrorKind::InvalidInput.into());
        }
        path.push(name);
        if path.symlink_metadata()?.is_symlink() {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
    }
    if !path.canonicalize()?.starts_with(root) {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let meta = path.metadata()?;
    if meta.is_dir() {
        let mut entries = Vec::new();
        for item in fs::read_dir(path)? {
            let item = item?;
            let kind = item.file_type()?;
            if !kind.is_dir() && !kind.is_file() {
                continue;
            }
            if let Ok(name) = item.file_name().into_string() {
                entries.push(json!({"name":name,"directory":kind.is_dir()}))
            }
        }
        return Ok(json!({"entries":entries}));
    }
    if !meta.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let size = meta.len();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let image = matches!(
        ext.as_str(),
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp"
    );
    let limit = if image { 8 * 1024 * 1024 } else { 256 * 1024 };
    if image && size > limit {
        return Ok(json!({"size":size,"notice":"图片超过 8 MiB，暂不预览"}));
    }
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut bytes = Vec::new();
    reader.by_ref().take(limit).read_to_end(&mut bytes)?;
    if image {
        let mime = if ext == "jpg" { "jpeg" } else { &ext };
        return Ok(
            json!({"size":size,"image":format!("data:image/{mime};base64,{}",base64::engine::general_purpose::STANDARD.encode(bytes))}),
        );
    }
    if bytes.contains(&0) {
        return Ok(json!({"size":size,"notice":"二进制文件暂不支持内容预览"}));
    }
    let mut lines = None;
    if matches!(ext.as_str(), "jsonl" | "ndjson" | "txt" | "csv" | "tsv")
        && size <= 64 * 1024 * 1024
    {
        let mut count = bytes.iter().filter(|&&b| b == 10).count();
        let mut last = bytes.last().copied();
        loop {
            let buf = reader.fill_buf()?;
            if buf.is_empty() {
                break;
            }
            count += buf.iter().filter(|&&b| b == 10).count();
            last = buf.last().copied();
            let n = buf.len();
            reader.consume(n);
        }
        lines = Some(count + usize::from(last.is_some() && last != Some(10)));
    }
    Ok(
        json!({"size":size,"lines":lines,"text":String::from_utf8_lossy(&bytes),"truncated":size>limit}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_nested_data_and_rejects_escape() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("train")).unwrap();
        let file = root.join("train/a.jsonl");
        fs::write(&file, "abc\n".repeat(70000) + "最后一行").unwrap();
        assert_eq!(preview(&root, &[]).unwrap()["entries"][0]["name"], "train");
        let data = preview(&root, &["train".into(), "a.jsonl".into()]).unwrap();
        assert_eq!(data["lines"], 70001);
        assert_eq!(data["truncated"], true);
        assert!(preview(&root, &["..".into()]).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.parent().unwrap(), root.join("link")).unwrap();
            assert!(preview(&root, &["link".into()]).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }
}
