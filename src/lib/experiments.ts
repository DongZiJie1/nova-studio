import { invoke } from "@tauri-apps/api/core";

const legacyKey = "nova.model-experiments.v1";
let migration: Promise<void> | undefined;

export function initializeExperiments(): Promise<void> {
  migration ??= (async () => {
    const current = await invoke<string | null>("read_experiments");
    const legacy = localStorage.getItem(legacyKey);
    if (current !== null || legacy === null) return;
    if (!Array.isArray(JSON.parse(legacy))) throw new Error("实验数据格式无效");
    await saveExperiments(null, legacy);
  })().catch((error) => {
    migration = undefined;
    throw error;
  });
  return migration;
}

export async function readExperiments(): Promise<string | null> {
  await initializeExperiments();
  return invoke<string | null>("read_experiments");
}

export function saveExperiments(expected: string | null, content: string): Promise<boolean> {
  return invoke<boolean>("save_experiments", { expected, content });
}
