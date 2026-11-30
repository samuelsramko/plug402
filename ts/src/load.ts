import { parsePolicy, type Policy } from "./policy.js";

/** Reads and validates a policy JSON file (Node.js only). */
export async function loadPolicy(path: string): Promise<Policy> {
  const fs = await import("node:fs/promises");
  return parsePolicy(await fs.readFile(path, "utf8"));
}
