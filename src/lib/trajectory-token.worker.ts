import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

self.onmessage = ({ data }: MessageEvent<{ id: number; text: string }>) => {
  const count = countTokens(data.text, { disallowedSpecial: new Set() });
  self.postMessage({ id: data.id, count });
};
