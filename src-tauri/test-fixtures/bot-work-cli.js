// Deterministic RPC fixture. Each invocation runs in a private test directory.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
const root = process.env.NOVA_CODING_AGENT_DIR;
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  const { agentId, type, id } = command;
  const send = (event) => console.log(JSON.stringify({ ...event, agentId }));
  appendFileSync(join(root, "rpc.jsonl"), line + "\n");
  const data = {};
  if (type === "agent_create") {
    const sessionFile = command.sessionPath || join(root, agentId + ".jsonl");
    appendFileSync(sessionFile, "");
    Object.assign(data, { sessionFile, sessionId: command.sessionId,
      persistentAgentId: command.persistentAgentId, personalTimeline: agentId === "agent-nova-personal" });
  }
  if (type === "get_state") data.isStreaming = false;
  if (type === "append_custom_message") data.appended = true;
  send({ type: "response", success: true, id, command: type, data });
  if (type === "prompt") {
    const batch = command.message.includes("Curator") ? JSON.parse(command.message.split("\n").at(-1)) : null;
    const group = command.message.startsWith("公众号事件分组");
    const reader = command.message.startsWith("你是公众号阅读员");
    const input = group || reader ? JSON.parse(command.message.split("\n").at(-1)) : null;
    const title = reader ? input.articles[0].title : "";
    const prior = reader ? input.recent.findIndex(item => item.facts.includes("事件主文")) : -1;
    const change = title === "重复报道" && prior >= 0 ? "duplicate"
      : title === "新增实测" ? "evidence" : title === "反例" ? "conflict" : "new";
    const text = group
      ? JSON.stringify(input.some(a => a.title === "事件主文") ? [[1,0]] : input.map(a => [a.id]))
      : reader
      ? JSON.stringify({score:title === "低分文章" ? 2 : 5,reason:"有实验依据",summary:"测试文章发现",change,prior:prior < 0 ? null : prior})
      : batch ? JSON.stringify({
      messages: [{ ids: batch.items.map((i) => i.id), text: "Nova 整合后的消息" }],
      discard: [], defer: [],
    }) : agentId.startsWith("temporary-")
      ? JSON.stringify({ decision: "notify", text: "Nova 筛选后的消息" })
      : "格式 <run_summary> 与 </run_summary>\n<run_summary><finding>新发现 https://example.org/release</finding><scores>4,2,5</scores>已检查</run_summary>";
    send({ type: "message_start", message: {role: "assistant"} });
    send({ type: "message_end", message: {role: "assistant", content: [{type: "text", text}]} });
    send({ type: "agent_settled" });
  }
}
