import { emptyEmailFields } from "@shared/intelligence";
import { businessText } from "@shared/operationalPresentation";
import type { OperationalRequest, RequestInput } from "@shared/operations";
import {
  LOCATION_SEARCH_LIMIT,
  type LocationReference,
  type LocationSearchResult,
} from "@shared/ports";

export const OPERATIONS_CHANGED = "gfl-operations-changed";
export const setRecordVisibility = (entityType: import('@shared/operations').VisibilityEntityType, ids: string[], hidden: boolean) =>
  api('operations/visibility','POST',{entityType,ids,hidden});
export function notifyOperationsChanged() {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(OPERATIONS_CHANGED));
}
let csrfToken = "";
export const sessionFetch: typeof fetch = async (input, init) => {
  const headers = new Headers(init?.headers);
  if (csrfToken && init?.method && init.method.toUpperCase() !== "GET")
    headers.set("X-CSRF-Token", csrfToken);
  const response = await globalThis.fetch(input, {
    ...init,
    headers,
    credentials: "same-origin",
  });
  if (response.status === 401 && typeof window !== "undefined")
    window.dispatchEvent(new Event("gfl-session-expired"));
  return response;
};

/** Bounded, local reference lookup; never a carrier search. */
export async function searchLocationReferences(
  query: string,
  signal: AbortSignal,
): Promise<LocationSearchResult> {
  const response = await sessionFetch(
    `/api/reference/locations?q=${encodeURIComponent(query)}`,
    {
      signal,
    },
  );
  if (!response.ok) throw new Error("Location reference unavailable");
  const data = await response.json();
  if (
    data?.source !== "GFL_CUSTOMS_REFERENCE" ||
    !Array.isArray(data.items) ||
    data.items.length > LOCATION_SEARCH_LIMIT ||
    typeof data.hasMore !== "boolean" ||
    !data.items.every(
      (r: Partial<LocationReference> | null) =>
        typeof r?.code === "string" && typeof r?.displayName === "string",
    )
  )
    throw new Error("Invalid location reference response");
  return data;
}

export class OperationError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Parsed error body (e.g. a T&T refresh failure still returns its evidence). */
    public data?: unknown,
  ) {
    super(message);
  }
}
/** Login is safe to re-attempt only after a server-confirmed CSRF rejection.
 * Fetch a fresh session first: Vite/HMR or another tab may have replaced the
 * in-memory token while the browser still retains its session cookie.
 */
async function refreshLoginCsrf(): Promise<void> {
  const session = await api<{ csrfToken?: string }>("auth/session");
  if (typeof session.csrfToken !== "string" || !session.csrfToken)
    throw new OperationError(
      "Không thể khởi tạo phiên đăng nhập. Vui lòng tải lại trang.",
      502,
    );
}

export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const login = path === "auth/login" && method.toUpperCase() === "POST";
  if (login) await refreshLoginCsrf();

  const send = () =>
    fetch(`/api/${path}`, {
      method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(method !== "GET" ? { "X-CSRF-Token": csrfToken } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => {
      throw new OperationError(
        "Chưa kết nối được máy chủ. Vui lòng kiểm tra kết nối và thử lại.",
        0,
      );
    });

  let response = await send();
  // A CSRF rejection happens before credential validation. Refresh once and
  // retry login only; never replay commercial or other authenticated writes.
  if (login && response.status === 403) {
    const rejected = await response
      .clone()
      .json()
      .catch(() => null);
    if (rejected?.code === "CSRF") {
      await refreshLoginCsrf();
      response = await send();
    }
  }
  const data =
    response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("auth/"))
      window.dispatchEvent(new Event("gfl-session-expired"));
    throw new OperationError(
      response.status >= 500
        ? "Dịch vụ tạm thời chưa sẵn sàng. Vui lòng thử lại sau."
        : businessText(
            data?.error,
            "Không thể hoàn tất thao tác. Vui lòng kiểm tra thông tin và thử lại.",
          ),
      response.status,
      data,
    );
  }
  if (response.status !== 204 && data === null)
    throw new OperationError("Phản hồi chưa đầy đủ. Vui lòng thử lại.", 502);
  if (data?.csrfToken) csrfToken = data.csrfToken;
  if (method !== "GET" && path.startsWith("operations/"))
    notifyOperationsChanged();
  return data as T;
}
export function requestPayload(r: OperationalRequest): RequestInput {
  return {
    customerId: r.customerId,
    contactId: r.contactId,
    subject: r.subject,
    emailBody: r.emailBody,
    attachmentIds:r.attachmentIds || [],
    status: r.status,
    extracted: r.extracted,
    confirmations: r.confirmations,
  };
}

/** The monitoring PUT is strict: identity fields (recordId, scheduleId) are never sent back. */
export function monitorBaselineForUpdate(baseline: Record<string, unknown>): Record<string, unknown> {
  const { recordId: _recordId, scheduleId: _scheduleId, ...rest } = baseline;
  return rest;
}

/** The ACTIVE monitor for a saved itinerary: by id when given, else by schedule across searches (same itinerary). */
export function findActiveMonitor<T extends { id: string; state: string; baseline: Record<string, any> }>(
  monitors: T[],
  target: { scheduleId: string; monitorId?: string },
): T | undefined {
  return monitors.find(
    (m) => m.state === "ACTIVE" && (target.monitorId ? m.id === target.monitorId : m.baseline?.scheduleId === target.scheduleId),
  );
}

/** Explicit AI analysis; cancellable and does not broadcast a persisted-operation change. */
export async function analyzeEmailRequirements(
  emailBody: string,
  method: "auto" | "deterministic",
  signal: AbortSignal,
  sources?: {attachmentIds:string[];rfqId?:string},
) {
  const response = await sessionFetch("/api/operations/email/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ emailBody, method, ...sources }),
    signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok)
    throw new OperationError(
      response.status === 400
        ? result?.error || "Kiểm tra nội dung email."
        : "Chưa phân tích được email. Vui lòng thử lại.",
      response.status,
    );
  // A proxy's HTTP 200 HTML/partial object is not a completed analysis.
  const extracted = result?.extracted;
  const analysis = extracted?.analysis;
  if (
    !extracted ||
    !analysis ||
    analysis.version !== 1 ||
    (analysis.fallback !== undefined && typeof analysis.fallback !== 'boolean') ||
    !["gemini", "openai", "anthropic", "deterministic"].includes(
      analysis.provider,
    ) ||
    !Object.keys(emptyEmailFields()).every(
      (key) => typeof extracted[key] === "string",
    ) ||
    !Object.entries(extracted).every(
      ([key, value]) => key === "analysis" || typeof value === "string",
    ) ||
    !Array.isArray(result.highlights) ||
    !Array.isArray(analysis.evidence) ||
    !analysis.evidence.every(
      (e: any) =>
        typeof e?.field === "string" &&
        typeof e.value === "string" &&
        typeof e.quote === "string" &&
        ["EXPLICIT", "INFERRED", "UNCERTAIN"].includes(e.certainty),
    ) ||
    !Array.isArray(analysis.warnings) ||
    !analysis.warnings.every((w: unknown) => typeof w === "string")
  )
    throw new OperationError(
      "Phản hồi phân tích chưa đầy đủ. Vui lòng thử lại.",
      502,
    );
  return result as {
    extracted: import("@shared/types").ExtractedEmailFields;
    highlights: import("@shared/types").EmailHighlightSpan[];
  };
}

export async function uploadAiFile(file:File):Promise<import('@shared/conversations').AiAttachment> {
  const response=await sessionFetch('/api/ai/attachments',{
    method:'POST',headers:{'Content-Type':'application/octet-stream','X-File-Type':file.type,'X-File-Name':encodeURIComponent(file.name)},body:file,
  });
  const data=await response.json().catch(()=>null);
  if(!response.ok)throw new OperationError(businessText(data?.error,'Chưa tải được tệp. Vui lòng thử lại.'),response.status);
  return data;
}
