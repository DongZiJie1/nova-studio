use tauri::ipc::{InvokeBody, Request, Response};

fn is_image(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
}

#[tauri::command]
pub fn save_todo_image(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("图片数据无效".into());
    };
    if bytes.len() > 10 * 1024 * 1024 || !is_image(bytes) {
        return Err("仅支持 10 MB 以内的 PNG、JPEG、GIF 和 WebP 图片".into());
    }
    let dir = crate::commands::nova_agent_dir()?.join("todo-images");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    std::fs::write(dir.join(&id), bytes).map_err(|e| e.to_string())?;
    Ok(id)
}

#[tauri::command]
pub async fn read_todo_image(id: String) -> Result<Response, String> {
    let id = uuid::Uuid::parse_str(&id).map_err(|e| e.to_string())?;
    let path = crate::commands::nova_agent_dir()?
        .join("todo-images")
        .join(id.to_string());
    std::fs::read(path)
        .map(Response::new)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn accepts_supported_image_headers_only() {
        for header in [
            b"GIF89a".as_slice(),
            b"GIF87a",
            b"RIFF1234WEBP",
            b"\xff\xd8\xff",
            b"\x89PNG\r\n\x1a\n",
        ] {
            assert!(super::is_image(header));
        }
        assert!(!super::is_image(b"RIFF1234WAVE"));
        assert!(!super::is_image(b"<svg>"));
    }
}
