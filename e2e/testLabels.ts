import { randomUUID } from "node:crypto";

/** Human-readable purpose + viewport + random run token; never a carrier reference. */
export function testLabel(purpose: string, project: string) {
  return `TEST · ${purpose} · ${project} · ${randomUUID().slice(0, 8).toUpperCase()}`;
}
