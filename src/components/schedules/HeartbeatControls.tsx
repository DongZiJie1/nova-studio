import { useEffect, useState } from "react";
import { getHeartbeat, saveHeartbeat, type HeartbeatSettings } from "../../lib/tauri-bridge";

export function HeartbeatControls() {
  const [settings, setSettings] = useState<HeartbeatSettings | null>(null);
  const [repository, setRepository] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void getHeartbeat().then((value) => {
      setSettings(value);
      setRepository(value.repository);
    }).catch((cause) => setError(String(cause)));
  }, []);

  async function update(next: HeartbeatSettings) {
    setSaving(true);
    setError("");
    try {
      await saveHeartbeat(next);
      setSettings(next);
      setRepository(next.repository);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="heartbeat-controls">
        <button type="button" role="switch" aria-checked={!!settings?.enabled} disabled={!settings || saving}
          onClick={() => settings && void update({ ...settings, enabled: !settings.enabled })}>
          主动联系 · {settings?.enabled ? "已开启" : "已关闭"}
        </button>
        {settings?.enabled && (
          <form onSubmit={(event) => {
            event.preventDefault();
            void update({ ...settings, repository: repository.trim() });
          }}>
            <input aria-label="GitHub 公开仓库" placeholder="GitHub 仓库（可选）owner/repo"
              value={repository} disabled={saving} onChange={(event) => setRepository(event.target.value)} />
            <button disabled={saving || repository === settings.repository}>保存订阅</button>
          </form>
        )}
      </div>
      <p>开启后，Nova 会将待办与对话跟进加入消息中心。此开关不影响 Bot 和定时任务。</p>
      {settings?.enabled && <p>填写后将访问 GitHub 公开版本信息，首次只记录版本。清空并保存即可取消。</p>}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
