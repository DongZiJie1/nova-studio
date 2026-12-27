use super::AgentManager;
use crate::commands::AgentManagerState;
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

pub(super) type Renewal = tokio::sync::OnceCell<Result<(), String>>;
pub(super) const EXPIRED: &str = "微信读书授权已过期，请重新扫码";
struct Worker {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
}
impl Worker {
    async fn read(&mut self, seconds: u64) -> Result<Value, String> {
        let line = timeout(Duration::from_secs(seconds), self.lines.next_line())
            .await
            .map_err(|_| "微信读书响应超时")?
            .map_err(|_| "读取服务响应失败")?
            .ok_or("微信读书服务已退出")?;
        let result: Value = serde_json::from_str(&line).map_err(|_| "微信读书响应无效")?;
        if let Some(message) = result["error"].as_str() {
            return Err(message.to_owned());
        }
        Ok(result)
    }
    async fn finish(mut self, seconds: u64) -> Result<Value, String> {
        let result = self.read(seconds).await?;
        let status = timeout(Duration::from_secs(5), self.child.wait())
            .await
            .map_err(|_| "阅读服务退出超时")?
            .map_err(|_| "阅读服务异常")?;
        if !status.success() {
            return Err("阅读服务异常".into());
        }
        Ok(result)
    }
}
#[derive(Default)]
pub(super) struct Login {
    task: Option<tokio::task::JoinHandle<Result<Value, String>>>,
    error: Option<String>,
    pub(super) expired: bool,
}
fn executable() -> Result<PathBuf, String> {
    let dir = std::env::current_exe().map_err(|_| "找不到 Studio")?;
    let mut file = dir.with_file_name(format!("nova-werss{}", std::env::consts::EXE_SUFFIX));
    if cfg!(debug_assertions) {
        file = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries")
            .join(format!(
                "nova-werss-{}{}",
                env!("NOVA_TARGET"),
                std::env::consts::EXE_SUFFIX
            ));
    }
    if !file.is_file() {
        return Err("未找到阅读服务，请运行 npm run build:werss".into());
    }
    Ok(file)
}
impl AgentManager {
    fn session_path(&self) -> PathBuf {
        self.state_path
            .with_file_name("werss")
            .join("weread.session")
    }
    pub(super) fn weread_authorized_after(&self, last: i64) -> bool {
        std::fs::metadata(self.session_path())
            .and_then(|m| m.modified())
            .ok()
            .is_some_and(|t| chrono::DateTime::<chrono::Utc>::from(t).timestamp() > last)
    }
    pub(super) fn weread_connected(&self) -> bool {
        self.session_path().is_file()
    }
    async fn worker(&self, input: Value) -> Result<Worker, String> {
        let dir = self.state_path.with_file_name("werss");
        std::fs::create_dir_all(&dir).map_err(|_| "无法创建服务目录")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "无法保护授权目录")?;
        }
        let mut cmd = Command::new(executable()?);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        let mut child = cmd
            .current_dir(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| "无法启动微信读书服务")?;
        child
            .stdin
            .take()
            .ok_or("无法打开服务输入")?
            .write_all(format!("{input}\n").as_bytes())
            .await
            .map_err(|_| "发送请求失败")?;
        let lines = BufReader::new(child.stdout.take().ok_or("无法打开服务输出")?).lines();
        Ok(Worker { child, lines })
    }
    pub(super) async fn resolve_article(
        &self,
        name: &str,
        article: &str,
        known: Option<String>,
    ) -> Option<String> {
        let input = json!({"action":"resolve","name":name,"article":article,"known":known});
        let result = self.worker(input).await.ok()?.finish(35).await.ok()?;
        result["link"].as_str().map(str::to_owned)
    }
    async fn weread_fetch(&self, biz: &str) -> Result<Value, String> {
        self.worker(json!({"action":"latest","biz":biz}))
            .await?
            .finish(60)
            .await
    }
    pub(super) async fn weread_latest(
        &self,
        biz: &str,
        renewal: &Renewal,
    ) -> Result<Value, String> {
        if let Some(Err(e)) = renewal.get() {
            return Err(e.clone());
        }
        let result = self.weread_fetch(biz).await?;
        if result["expired"] != true {
            self.login.lock().await.expired = false;
            return Ok(result);
        }
        renewal
            .get_or_init(|| async {
                let mut login = self.login.lock().await;
                if login.task.as_ref().is_some_and(|task| !task.is_finished()) {
                    return Err("请先完成微信读书扫码".into());
                }
                let renewed = self
                    .worker(json!({"action":"renew"}))
                    .await?
                    .finish(55)
                    .await?;
                login.expired = renewed["renewed"] != true;
                if login.expired {
                    Err(EXPIRED.into())
                } else {
                    Ok(())
                }
            })
            .await
            .clone()?;
        let retry = self.weread_fetch(biz).await?;
        if retry["expired"] == true {
            self.login.lock().await.expired = true;
            return Err(EXPIRED.into());
        }
        Ok(retry)
    }
}
#[tauri::command]
pub(crate) async fn weread_auth(
    state: tauri::State<'_, AgentManagerState>,
    action: String,
) -> Result<Value, String> {
    let m = &state.0;
    let mut login = m.login.lock().await;
    if login.task.as_ref().is_some_and(|t| t.is_finished()) {
        let task = login.task.take().unwrap();
        let result = task.await.map_err(|_| "扫码服务中断")?;
        match result {
            Ok(v) if v["connected"] == true => {
                login.expired = false;
                login.error = None;
            }
            Ok(_) => login.error = Some(EXPIRED.into()),
            Err(e) => login.error = Some(e),
        }
    }
    match action.as_str() {
        "status" => {}
        "login" | "logout" | "cancel" => {
            if let Some(task) = login.task.take() {
                task.abort();
                let _ = task.await;
            }
            login.error = None;
            if action == "logout" {
                login.expired = false;
                let _guard = m.wx_lock.try_lock().map_err(|_| "同步中，请稍后再断开")?;
                if m.weread_connected() {
                    std::fs::remove_file(m.session_path()).map_err(|_| "清除本地授权失败")?;
                }
            } else if action == "login" {
                let mut worker = m.worker(json!({"action":"login"})).await?;
                let first = worker.read(30).await?;
                let qr = first["qr"].as_str().ok_or("未获取登录二维码")?;
                login.task = Some(tokio::spawn(worker.finish(210)));
                return Ok(json!({"qr":qr,"pending":true,"connected":m.weread_connected()}));
            }
        }
        _ => return Err("未知授权操作".into()),
    }
    Ok(
        json!({"pending":login.task.is_some(),"connected":m.weread_connected(),"error":login.error,"expired":login.expired}),
    )
}
