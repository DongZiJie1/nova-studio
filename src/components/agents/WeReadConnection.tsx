import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type Auth = { pending: boolean; connected: boolean; qr?: string; error?: string };

export function WeReadConnection({ onConnected, expired }: { onConnected: () => void; expired?: boolean }) {
  const [auth, setAuth] = useState<Auth>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  async function change(action: string) {
    setBusy(true);
    setFailure("");
    try {
      setAuth(await invoke<Auth>("weread_auth", { action }));
    } catch (e) {
      setFailure(String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void change("status"); }, []);
  useEffect(() => {
    if (!auth?.pending || busy) return;
    let stopped = false;
    const timer = window.setInterval(async () => {
      try {
        const result = await invoke<Auth>("weread_auth", { action: "status" });
        if (stopped || result.pending) return;
        stopped = true;
        setAuth(result);
        if (result.connected && !result.error) onConnected();
      } catch (e) {
        if (!stopped) setFailure(String(e));
      }
    }, 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [auth, busy, onConnected]);

  return <section className="reader-connection">
    <header>
      <strong>微信读书</strong>
      <small data-connected={auth?.connected && !auth.pending && !expired}>{busy ? "处理中…" : auth?.pending ? "等待扫码确认" : auth?.connected && expired ? "授权已过期，请重新扫码" : auth?.connected ? "本机已保存授权" : "未连接"}</small>
    <div className="builtin-actions">
      <button className={auth?.connected ? "" : "primary"} disabled={busy} onClick={() => change("login")}>{auth?.pending ? "刷新二维码" : auth?.connected ? "重新扫码" : "扫码连接"}</button>
      {auth?.pending && <button disabled={busy} onClick={() => change("cancel")}>取消扫码</button>}
      {auth?.connected && <button disabled={busy} onClick={() => change("logout")}>断开授权</button>}
    </div>
    </header>
    {auth?.pending && <p>请用微信读书扫码并在手机上确认。授权仅保存在本机。</p>}
    {auth?.pending && auth.qr && <img src={"data:image/png;base64," + auth.qr} alt="微信读书登录二维码" width={196} height={196} />}
    {(failure || auth?.error) && <p role="alert">{failure || auth?.error}</p>}
  </section>;
}
