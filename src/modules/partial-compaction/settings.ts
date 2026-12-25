import { readFileSync } from "node:fs";

export interface Settings {
  thresholdTokens: number;
  trigger: "prompt" | "turn_end";
  hysteresisTokens: number;
  keepRecentTokens: number;
  keepLastToolCall: boolean;
  timeoutMs: number;
}

const defaults: Settings = {
  thresholdTokens: 200_000,
  trigger: "prompt",
  hysteresisTokens: 100_000,
  keepRecentTokens: 50_000,
  keepLastToolCall: true,
  timeoutMs: 300_000,
};

export function readSettings(path: string): Settings {
  let overrides;
  try {
    overrides = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
    if (error instanceof SyntaxError) throw new Error(`Invalid JSON in ${path}`);
    throw error;
  }
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error(`Invalid ${path}: expected a JSON object`);
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown setting ${key} in ${path}`);
    if (key === "trigger") {
      if (value !== "prompt" && value !== "turn_end") throw new Error(`Expected prompt or turn_end for ${key} in ${path}`);
    } else if (key === "keepLastToolCall") {
      if (typeof value !== "boolean") throw new Error(`Expected a boolean for ${key} in ${path}`);
    } else {
      // Node schedules delays above the signed 32-bit limit at 1 ms.
      if (key === "timeoutMs" && typeof value === "number" && value > 2_147_483_647) {
        throw new Error(`Expected timeoutMs <= 2147483647 in ${path}`);
      }
      const minimum = key === "hysteresisTokens" ? 0 : 1;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`Expected an integer >= ${minimum} for ${key} in ${path}`);
      }
    }
  }
  return { ...defaults, ...overrides };
}
