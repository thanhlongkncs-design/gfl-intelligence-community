import type { AiProposal } from "./aiProposals.ts";
import type { OperationalCopilotRefs } from "./operations.ts";
export const FILE_LIMITS = {
  bytes: 5 * 1024 * 1024,
  count: 4,
  turnBytes: 12 * 1024 * 1024,
  pages: 12,
  pixels: 16_000_000,
} as const;
export const FILE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
] as const;
export interface AiAttachment {
  id: string;
  name: string;
  mime: (typeof FILE_TYPES)[number];
  sha256: string;
  size: number;
  pages?: number;
  createdAt: string;
  expiresAt: string | null;
}
export interface InlineAiFile extends AiAttachment {
  data: string;
  extractedText?: string;
  extractedAt?: string;
}
export interface ChatDraft {
  text: string;
  attachmentIds: string[];
  customInput: string;
  recovery?: Pick<ChatDraft, "text" | "attachmentIds" | "customInput">;
}
export interface ChatThread {
  id: string;
  title: string;
  context: OperationalCopilotRefs;
  archived: boolean;
  draft: ChatDraft;
  draftVersion: number;
  createdAt: string;
  updatedAt: string;
}
export interface ChatMessage {
  id: string;
  sequence: number;
  turnId: string;
  sender: "user" | "assistant";
  text: string;
  attachmentIds: string[];
  status: "pending" | "complete" | "failed";
  attempt: number;
  createdAt: string;
  response?: Record<string, any>;
  /** A staff-confirmed GFL AI action proposed in this answer (migration 023). */
  proposal?: AiProposal;
}
export const emptyChatDraft = (): ChatDraft => ({
  text: "",
  attachmentIds: [],
  customInput: "",
});
/** Historical excerpts are attributed data, never a summary generated as new facts. */
export function budgetConversation(
  recent: ChatMessage[],
  older: ChatMessage[],
  matches: ChatMessage[],
) {
  let remaining = 10_000;
  const last = [...recent]
    .reverse()
    .map((m) => {
      const max = Math.min(remaining, 6000),
        text = m.text.slice(0, Math.max(0, max));
      remaining -= text.length;
      return { ...m, text };
    })
    .reverse()
    .filter((m) => m.text);
  const seen = new Set(last.map((m) => m.id));
  const excerpts = [...matches, ...older]
    .filter((m) => !seen.has(m.id) && Boolean(seen.add(m.id)))
    .slice(0, 12)
    .map((m) => ({ ...m, text: m.text.slice(0, 450) }));
  return [...excerpts, ...last].map((m) => ({
    sender: m.sender,
    messageId: m.id,
    text: `[${m.createdAt}; ${m.status}; ${m.attachmentIds.length ? "attachment sources: " + m.attachmentIds.join(", ") : "text"}]\n${m.text}`,
  }));
}
