import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function readPreferences(path: string): Record<string, boolean> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  const invalid = new Error(`Invalid ${path}: expected a JSON object of module IDs and booleans.`);
  let values;
  try {
    values = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      Object.values(values).some((value) => typeof value !== "boolean")) throw invalid;
  return values;
}

export function savePreference(path: string, id: string, enabled: boolean) {
  // Merge just this switch, keeping settings saved by other Pi sessions.
  const values = { ...readPreferences(path), [id]: enabled };
  saveJson(path, values);
}

export function saveJson(path: string, values: object) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(values, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
