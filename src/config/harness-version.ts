import { readFileSync } from "node:fs";

/** The version in package.json, read once at start; "unknown" when it cannot be read. */
export function readHarnessVersion(): string {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" && version !== "" ? version : "unknown";
  } catch {
    return "unknown";
  }
}
