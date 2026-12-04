/**
 * Port code normalization, validation and evidence classification shared by the
 * UI (PortPicker, RFQ status, Planner) and the backend (RFQ confirmation,
 * shipment / monitoring schemas).
 *
 * `PORT_DIRECTORY` is a small demo convenience list, not an official UN/LOCODE
 * directory. A code outside it is accepted only when it is *syntactically*
 * well-formed and is then labelled "unverified": formatting alone never proves
 * the location exists, is a seaport, or is served by a carrier. Name, country,
 * timezone and terminals of an unverified code are unknown and never inferred.
 * Provider evidence (a LIVE carrier answer for the searched route) is the only
 * signal that upgrades or downgrades that state.
 */
import type { CarrierExecutionResult } from "./carrierCore.ts";
import { PORT_DIRECTORY, PORT_MAP } from "./oceanDomain.ts";
import type { PortRef, ScheduleOption } from "./types.ts";

/**
 * UN/LOCODE syntax: ISO 3166-1 alpha-2 country part (2 letters) + 3-character
 * location part of letters A–Z and digits 2–9 (0 and 1 are not used, to avoid
 * confusion with O and I). Matches the Schedules adapter's pre-flight rule.
 */
export const UNLOCODE_PATTERN = /^[A-Z]{2}[A-Z2-9]{3}$/;

/** Upper bound for raw input before normalization (e.g. "de ham", "DE-HAM"). */
export const PORT_INPUT_MAX_LENGTH = 16;

/**
 * Trims, upper-cases and removes the single space/hyphen separators people use
 * when writing UN/LOCODEs ("DE HAM", "de-ham" → "DEHAM"). Anything else is left
 * in place so validation can reject it; nothing is guessed.
 */
export function normalizeUnlocode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.normalize("NFKC").trim().toUpperCase();
  const compact = trimmed.replace(/^([A-Z]{2})[\s-]([A-Z0-9]{3})$/, "$1$2");
  return compact.slice(0, PORT_INPUT_MAX_LENGTH * 2);
}

export function isWellFormedUnlocode(code: unknown): boolean {
  return typeof code === "string" && UNLOCODE_PATTERN.test(code);
}

/** Why a value is not a usable code, in Vietnamese, or `undefined` when valid/empty. */
export function describeUnlocodeProblem(raw: unknown): string | undefined {
  const code = normalizeUnlocode(raw);
  if (!code) return undefined;
  if (code.length !== 5)
    return `Mã UN/LOCODE phải gồm đúng 5 ký tự (đang có ${code.length}).`;
  if (!/^[A-Z]{2}/.test(code))
    return "Hai ký tự đầu phải là mã quốc gia (chữ cái A–Z).";
  if (!/^[A-Z]{2}[A-Z2-9]{3}$/.test(code))
    return "Ba ký tự cuối chỉ gồm chữ A–Z hoặc số 2–9.";
  return undefined;
}

export type PortCodeKind =
  /** No code entered. */
  | "EMPTY"
  /** Not a well-formed UN/LOCODE; must be rejected. */
  | "INVALID"
  /** Present in the demo directory (name/timezone/terminals from that list). */
  | "KNOWN_DIRECTORY"
  /** Well-formed but not in the directory; metadata unknown, existence unproven. */
  | "UNVERIFIED";

export interface PortCodeClassification {
  kind: PortCodeKind;
  /** Normalized code (empty when nothing was entered). */
  code: string;
  /** Directory entry; only for KNOWN_DIRECTORY. */
  port?: PortRef;
  problem?: string;
}

export function classifyPortCode(raw: unknown): PortCodeClassification {
  const code = normalizeUnlocode(raw);
  if (!code) return { kind: "EMPTY", code: "" };
  if (!isWellFormedUnlocode(code))
    return { kind: "INVALID", code, problem: describeUnlocodeProblem(code) };
  const port = PORT_MAP[code];
  return port
    ? { kind: "KNOWN_DIRECTORY", code, port }
    : { kind: "UNVERIFIED", code };
}

/** A code the workflow can use (directory or syntax-valid unverified). */
export function isUsablePortCode(raw: unknown): boolean {
  const kind = classifyPortCode(raw).kind;
  return kind === "KNOWN_DIRECTORY" || kind === "UNVERIFIED";
}

/** Human label for a code: directory name, otherwise the code itself (never an invented name). */
export function portDisplayName(raw: unknown): string {
  const c = classifyPortCode(raw);
  if (c.kind === "KNOWN_DIRECTORY" && c.port) return c.port.name;
  return c.code;
}

/** `PortRef` for a code; unknown metadata stays empty rather than guessed. */
export function portRefForCode(raw: unknown, providerName?: string): PortRef {
  const c = classifyPortCode(raw);
  if (c.kind === "KNOWN_DIRECTORY" && c.port) return c.port;
  return {
    unlocode: c.code,
    name: providerName?.trim() || c.code,
    country: "",
    timezone: "",
    terminals: [],
  };
}

/** Route-level problem: identical origin and destination is not a shipment. */
export function describeRouteProblem(
  polRaw: unknown,
  podRaw: unknown,
): string | undefined {
  const pol = normalizeUnlocode(polRaw);
  const pod = normalizeUnlocode(podRaw);
  if (pol && pod && pol === pod)
    return "Cảng đi và cảng đến không được trùng nhau.";
  return undefined;
}

export type RouteValidation =
  | { ok: true; polCode: string; podCode: string }
  | { ok: false; problem: string };

/**
 * Complete route check for anything sent to a carrier or persisted as route
 * evidence: both codes present, well-formed and different. Returns the
 * normalized codes so callers forward exactly what was validated.
 */
export function validateRoute(polRaw: unknown, podRaw: unknown): RouteValidation {
  const polCode = normalizeUnlocode(polRaw);
  const podCode = normalizeUnlocode(podRaw);
  if (!polCode || !podCode)
    return { ok: false, problem: "Cần chọn cả cảng đi và cảng đến." };
  for (const [label, code] of [
    ["Cảng đi", polCode],
    ["Cảng đến", podCode],
  ] as const)
    if (!isWellFormedUnlocode(code))
      return {
        ok: false,
        problem: `${label} "${code.slice(0, PORT_INPUT_MAX_LENGTH)}" không hợp lệ: ${
          describeUnlocodeProblem(code) || "cần mã UN/LOCODE 5 ký tự."
        }`,
      };
  const same = describeRouteProblem(polCode, podCode);
  return same ? { ok: false, problem: same } : { ok: true, polCode, podCode };
}

export function foldPortSearch(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .trim();
}

/**
 * Searches the demo directory by code, name or country (diacritic-insensitive).
 * Exact code matches rank first, then code prefix, then name prefix, then contains.
 */
export function searchPortDirectory(
  query: string,
  directory: PortRef[] = PORT_DIRECTORY,
): PortRef[] {
  const q = foldPortSearch(query.slice(0, PORT_INPUT_MAX_LENGTH * 4));
  if (!q) return [...directory];
  const qCode = normalizeUnlocode(query).toLowerCase();
  const scored: Array<{ p: PortRef; score: number; i: number }> = [];
  directory.forEach((p, i) => {
    const code = p.unlocode.toLowerCase();
    const name = foldPortSearch(p.name);
    const country = foldPortSearch(p.country);
    let score = -1;
    if (code === qCode) score = 0;
    else if (code.startsWith(q)) score = 1;
    else if (name.startsWith(q)) score = 2;
    else if (name.includes(q)) score = 3;
    else if (country.startsWith(q)) score = 4;
    if (score >= 0) scored.push({ p, score, i });
  });
  return scored.sort((a, b) => a.score - b.score || a.i - b.i).map((s) => s.p);
}

/** Customs reference data is a search label, never PortRef metadata or carrier evidence. */
export interface LocationReference {
  readonly code: string;
  readonly displayName: string;
}
export const LOCATION_SEARCH_LIMIT = 20;
export const LOCATION_SEARCH_MIN = 2;
export const LOCATION_SEARCH_MAX = 64;
export interface LocationSearchResult {
  source: "GFL_CUSTOMS_REFERENCE";
  items: LocationReference[];
  hasMore: boolean;
}

export type PortProviderEvidenceKind =
  /** A LIVE carrier returned schedules starting/ending at this code. */
  | "PROVIDER_CONFIRMED"
  /** A LIVE carrier rejected this specific location parameter. */
  | "PROVIDER_REJECTED";

export interface PortProviderEvidence {
  kind: PortProviderEvidenceKind;
  carrierName: string;
  detail: string;
}

/** True when a carrier error explicitly names this request parameter. */
function errorNamesParameter(
  err: { property?: string; jsonPath?: string },
  param: string,
): boolean {
  if (err.property === param) return true;
  // JSONPath segment ("$.placeOfDelivery", "$['placeOfDelivery']", "$.placeOfDelivery.locode");
  // never a substring of another name.
  return new RegExp(`(^|[.$\\['"])${param}(['"\\].]|$)`).test(err.jsonPath || "");
}

/**
 * Derives per-port provider evidence from the Schedules diagnostics of the
 * search that was actually run. Evidence applies only while the current route
 * equals the searched route in full, and only LIVE answers count:
 * - confirmed: a LIVE SUCCESS whose own carrier returned a LIVE schedule for
 *   exactly this POL → POD (one matching endpoint is not enough);
 * - rejected: a LIVE 4xx validation error from that carrier that explicitly
 *   names this port's parameter (placeOfReceipt / placeOfDelivery).
 * MOCK/DEMO data, EMPTY answers, outages, unattributed errors and conflicting
 * answers (one carrier confirms, another rejects) are not evidence.
 */
export function derivePortProviderEvidence(
  role: "POL" | "POD",
  currentRoute: { polCode: string; podCode: string },
  searchedRoute: { polCode: string; podCode: string } | null | undefined,
  diagnostics: CarrierExecutionResult<ScheduleOption>[] | undefined,
): PortProviderEvidence | undefined {
  if (!searchedRoute || !diagnostics?.length) return undefined;
  const route = validateRoute(currentRoute.polCode, currentRoute.podCode);
  if (
    !route.ok ||
    route.polCode !== searchedRoute.polCode ||
    route.podCode !== searchedRoute.podCode
  )
    return undefined;
  const code = role === "POL" ? route.polCode : route.podCode;
  const param = role === "POL" ? "placeOfReceipt" : "placeOfDelivery";
  const live = diagnostics.filter((d) => d.sourceMode === "LIVE");
  const rejected = live.find((d) => {
    const err = d.error;
    return (
      d.status === "ERROR" &&
      !!err &&
      err.carrierCode === d.carrierCode &&
      err.category === "VALIDATION_ERROR" &&
      err.httpStatus !== undefined &&
      err.httpStatus >= 400 &&
      err.httpStatus < 500 &&
      errorNamesParameter(err, param)
    );
  });
  const confirmed = live.find(
    (d) =>
      d.status === "SUCCESS" &&
      d.items.some(
        (s) =>
          s.sourceMode === "LIVE" &&
          s.carrierCode === d.carrierCode &&
          s.pol?.unlocode === route.polCode &&
          s.pod?.unlocode === route.podCode,
      ),
  );
  if (rejected && confirmed) return undefined;
  if (rejected)
    return {
      kind: "PROVIDER_REJECTED",
      carrierName: rejected.carrierName,
      detail: `${rejected.carrierName} từ chối mã ${code} (${rejected.error!.code}).`,
    };
  if (confirmed)
    return {
      kind: "PROVIDER_CONFIRMED",
      carrierName: confirmed.carrierName,
      detail: `${confirmed.carrierName} (LIVE) đã trả lịch tàu ${route.polCode} → ${route.podCode}.`,
    };
  return undefined;
}
