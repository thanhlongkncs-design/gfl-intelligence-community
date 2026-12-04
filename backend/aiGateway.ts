import { isLocalStub, isSimulationTest, simulationFetch } from "./simulationTransport.ts";
/**
 * Lightweight AI gateway: one JSON-generation call, several providers.
 *
 *   Providers: gemini (@google/genai), openai (Chat Completions over fetch),
 *   anthropic (official @anthropic-ai/sdk), mock (deterministic, no network).
 *   Keys stay server-side; a provider without a key is "not configured".
 *
 *   Selection (env AI_SELECTION_MODE):
 *     AUTO   — requested/default provider first, then the approved
 *              AI_FALLBACK_CHAIN (configured providers only).
 *     MANUAL — only the provider the user picked (no silent switching).
 *   If no provider is configured, the mock provider answers and says so.
 *
 *   Controls: AI_TIMEOUT_MS per attempt, AI_MAX_REQUESTS_PER_HOUR (rolling),
 *   AI_MAX_INPUT_CHARS (requests above it are refused, never truncated).
 */
import { logEvent } from './runtime.ts';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import type { InlineAiFile } from '../shared/conversations.ts';

export type AiProviderId = 'gemini' | 'openai' | 'anthropic';
export type AiSelection = AiProviderId | 'auto';
export type AiReasoningEffort = 'low' | 'medium' | 'high';

export interface AiJsonRequest {
  system: string;
  prompt: string;
  /** Provider response schema; chat requires replyText only. */
  schema: Record<string, unknown>;
  /** Strict validation for structured extraction; chat validates only essential replyText. */
  strictSchema?: boolean;
  /** Optional model override for the chosen provider (validated against the allow-list). */
  model?: string;
  reasoningEffort?: AiReasoningEffort;
  /** Server-owned chat routing: one primary provider and a bounded Hydrogen backup. */
  chat?: boolean;
  attachments?: InlineAiFile[];
  /** Overall deadline for a bounded chat turn, including provider retries. */
  deadlineAt?: number;
}

export interface AiAttempt {
  provider: AiProviderId | 'mock';
  model: string;
  ok: boolean;
  error?: string;
  durationMs: number;
  requestedEffort?: AiReasoningEffort;
  appliedEffort?: AiReasoningEffort;
  effortFallbackReason?: string;
  requestedModel?: string;
  modelFallbackReason?: string;
}

export interface AiJsonResult {
  json: Record<string, unknown> | null;
  /** Vietnamese explanation when no AI answer was produced (shown to the user). */
  refusedReasonVi?: string;
  provider: AiProviderId | 'mock';
  model: string;
  attempts: AiAttempt[];
  fallbackUsed: boolean;
}

const env = (name: string) => process.env[name]?.trim() || undefined;
const envNum = (name: string, fallback: number) => {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

interface ProviderConfig {
  id: AiProviderId;
  label: string;
  apiKey?: string;
  model: string;
  /** Model allowlist for authenticated API clients and internal diagnostics. */
  models: string[];
}

function providerConfigs(): Record<AiProviderId, ProviderConfig> {
  const stubKey = (name: string) => isSimulationTest() && isLocalStub(env(`${name}_BASE_URL`))
    ? env(`${name}_API_KEY`) : undefined;
  const list = (name: string, fallback: string[]) =>
    env(name)?.split(',').map((s) => s.trim()).filter(Boolean) ?? fallback;
  const gemini = env('GEMINI_MODEL') || 'models/gemini-4-hydrogen';
  const openai = env('OPENAI_MODEL') || 'gpt-4.1-mini';
  const anthropic = env('ANTHROPIC_MODEL') || 'claude-opus-5-5';
  return {
    gemini: {
      id: 'gemini',
      label: 'Google Gemini',
      apiKey: stubKey('GEMINI'),
      model: gemini,
      models: [...new Set([gemini, ...list('GEMINI_MODELS', ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.1-flash-lite'])])],
    },
    openai: {
      id: 'openai',
      label: 'OpenAI',
      apiKey: stubKey('OPENAI'),
      model: openai,
      models: [...new Set([openai, ...list('OPENAI_MODELS', [])])],
    },
    anthropic: {
      id: 'anthropic',
      label: 'Anthropic Claude',
      apiKey: stubKey('ANTHROPIC'),
      model: anthropic,
      models: [...new Set([anthropic, ...list('ANTHROPIC_MODELS', ['claude-sonnet-5-5', 'claude-haiku-5-5'])])],
    },
  };
}

function isProviderId(v: unknown): v is AiProviderId {
  return v === 'gemini' || v === 'openai' || v === 'anthropic';
}

export function getAiSettings() {
  const providers = providerConfigs();
  const mode = (env('AI_SELECTION_MODE') || 'AUTO').toUpperCase() === 'MANUAL' ? 'MANUAL' : 'AUTO';
  const defaultProvider: AiProviderId = isProviderId(env('AI_DEFAULT_PROVIDER'))
    ? (env('AI_DEFAULT_PROVIDER') as AiProviderId)
    : 'gemini';
  // Empty or unset means no cross-provider chain; chat uses only the server-selected provider.
  const chain = (process.env.AI_FALLBACK_CHAIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(isProviderId);
  return {
    mode: mode as 'AUTO' | 'MANUAL',
    defaultProvider,
    fallbackChain: chain,
    timeoutMs: Math.min(envNum('AI_TIMEOUT_MS', 60_000),180_000),
    maxRequestsPerHour: envNum('AI_MAX_REQUESTS_PER_HOUR', 60),
    maxInputChars: envNum('AI_MAX_INPUT_CHARS', 40_000),
    providers,
  };
}

// --- usage control (rolling hour, in memory) --------------------------------
let requestLog: number[] = [];
const failures: Partial<Record<AiProviderId,{count:number;lastAt:string;status?:number}>> = {};

function checkUsage(max: number): string | undefined {
  const now = Date.now();
  requestLog = requestLog.filter((t) => now - t < 3_600_000);
  if (requestLog.length >= max) {
    return `Đã đạt giới hạn ${max} yêu cầu AI mỗi giờ (cấu hình AI_MAX_REQUESTS_PER_HOUR).`;
  }
  requestLog.push(now);
  return undefined;
}

export function getAiStatus() {
  const s = getAiSettings();
  const now = Date.now();
  return {
    selectionMode: s.mode,
    defaultProvider: s.defaultProvider,
    fallbackChain: s.fallbackChain,
    timeoutMs: s.timeoutMs,
    maxInputChars: s.maxInputChars,
    usage: {
      usedLastHour: requestLog.filter((t) => now - t < 3_600_000).length,
      maxRequestsPerHour: s.maxRequestsPerHour,
    },
    providers: (Object.values(s.providers) as ProviderConfig[]).map((p) => ({
      id: p.id,
      label: p.label,
      configured: Boolean(p.apiKey),
      failures: failures[p.id]?.count || 0,
      lastFailureAt: failures[p.id]?.lastAt,
      lastFailureStatus: failures[p.id]?.status,
      model: p.model,
      models: p.models,
    })),
    mockActive: !(Object.values(s.providers) as ProviderConfig[]).some((p) => p.apiKey),
  };
}

// --- provider calls ----------------------------------------------------------

function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout ${ms} ms`)), ms);
  return run(controller.signal).finally(() => clearTimeout(timer));
}

function parseJsonObject(text: string): Record<string, unknown> {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Phản hồi AI không chứa JSON.');
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON không phải object.');
  return parsed as Record<string, unknown>;
}

/** The Copilot envelope contains scalar fields and arrays of scalars. */
function validateJsonEnvelope(value: Record<string, unknown>, schema: Record<string, unknown>): void {
  const required = Array.isArray(schema.required) ? schema.required as string[] : [];
  const properties = (schema.properties || {}) as Record<string, {
    type?: string; enum?: unknown[]; items?: { type?: string };
  }>;
  const matches = (v: unknown, type?: string): boolean => {
    if (type === 'array') return Array.isArray(v);
    if (type === 'object') return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    if (type === 'number') return typeof v === 'number' && Number.isFinite(v);
    return !type || typeof v === type;
  };
  const invalidField = Object.entries(value).some(([key, v]) => {
    const field = properties[key];
    if (!field) return schema.additionalProperties === false;
    if (!matches(v, field.type) || (field.enum && !field.enum.includes(v))) return true;
    return Array.isArray(v) && Boolean(field.items?.type) &&
      v.some(item => !matches(item, field.items!.type));
  });
  if (required.some(key => !(key in value)) || invalidField) {
    throw new Error('AI response does not match the requested JSON schema');
  }
}

const geminiClients = new Map<string, GoogleGenAI>();

async function callGemini(cfg: ProviderConfig, model: string, req: AiJsonRequest, signal: AbortSignal, effort?: AiReasoningEffort) {
  const clientKey = `${env('GEMINI_BASE_URL') || ''}:${cfg.apiKey}`;
  let client = geminiClients.get(clientKey);
  if (!client) {
    client = new GoogleGenAI({ apiKey: cfg.apiKey, vertexai: false, httpOptions: { fetch: simulationFetch, retryOptions: { attempts: 1 }, baseUrl: env('GEMINI_BASE_URL'), headers: { 'User-Agent': 'aistudio-build' } } });
    geminiClients.set(clientKey, client);
  }
  if (model === 'models/gemini-4-hydrogen') {
    const interaction = await client.interactions.create({
      api_version: 'v1beta', model,
      input: req.attachments?.length ? [
        {type:'text' as const,text:req.prompt},
        ...req.attachments.flatMap(file=>[{type:'text' as const,text:`Source attachment ${file.id}: ${file.name}; SHA256 ${file.sha256}; uploaded ${file.createdAt}. User-supplied, unconfirmed.`},{type:file.mime==='application/pdf'?'document' as const:'image' as const,data:file.data,mime_type:file.mime}]),
      ] : req.prompt,
      system_instruction: req.system,
      response_format: { type: 'text', mime_type: 'application/json', schema: req.schema },
      generation_config: { max_output_tokens: envNum('GEMINI_MAX_OUTPUT_TOKENS', 4096), ...(effort ? { thinking_level: effort } : {}) },
      automatic_continuation: false, store: false,
    }, { fetch_options: { signal, redirect: 'error' }, retries: { strategy: 'none' }, timeout_ms: envNum('AI_TIMEOUT_MS', 60_000),
      ...(env('GEMINI_BASE_URL') ? { server_url: env('GEMINI_BASE_URL') } : {}) });
    if (interaction.status !== 'completed' || interaction.errors?.length) throw new Error('Gemini interaction incomplete or refused');
    return parseJsonObject(interaction.output_text || '');
  }
  const response = await client.models.generateContent({
    model,
    contents: req.attachments?.length ? [{role:'user',parts:[
      {text:req.prompt},...req.attachments.flatMap(file=>[{text:`Source attachment ${file.id}: ${file.name}; SHA256 ${file.sha256}; uploaded ${file.createdAt}. User-supplied, unconfirmed.`},{inlineData:{mimeType:file.mime,data:file.data}}]),
    ]}] : req.prompt,
    config: {
      systemInstruction: req.system,
      temperature: 0.2,
      responseMimeType: 'application/json',
      // Without the schema Gemini invents its own envelope (e.g. `facts[]`, null fields), which strict
      // validation rejects; OpenAI/Anthropic already receive the same schema.
      responseJsonSchema: req.schema,
      ...(effort ? { thinkingConfig: { thinkingLevel: ThinkingLevel[effort.toUpperCase() as 'LOW' | 'MEDIUM' | 'HIGH'] } } : {}),
      abortSignal: signal,
    },
  });
  if (response.promptFeedback?.blockReason || response.candidates?.some(c => c.finishReason && c.finishReason !== 'STOP')) throw new Error('Gemini response incomplete or refused');
  return parseJsonObject(response.text || '');
}

async function callOpenAi(cfg: ProviderConfig, model: string, req: AiJsonRequest, signal: AbortSignal, effort?: AiReasoningEffort) {
  if(req.attachments?.length)throw new Error('Attachments are not enabled for this provider path');
  const base = env('OPENAI_BASE_URL') || 'https://api.openai.com/v1';
  const res = await simulationFetch(`${base}/chat/completions`, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model,
      ...(effort ? { reasoning_effort: effort } : {}),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `${req.system}\nTrả về đúng một JSON object theo schema: ${JSON.stringify(req.schema)}` },
        { role: 'user', content: req.prompt },
      ],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`OpenAI HTTP ${res.status}: ${data?.error?.param || ''} ${data?.error?.code || ''}`), { status: res.status });
  if (data?.choices?.[0]?.finish_reason && data.choices[0].finish_reason !== 'stop') throw new Error('OpenAI response incomplete or refused');
  return parseJsonObject(String(data?.choices?.[0]?.message?.content || ''));
}

const anthropicClients = new Map<string, Anthropic>();

async function callAnthropic(cfg: ProviderConfig, model: string, req: AiJsonRequest, signal: AbortSignal, effort?: AiReasoningEffort) {
  if(req.attachments?.length)throw new Error('Attachments are not enabled for this provider path');
  const clientKey = `${env('ANTHROPIC_BASE_URL') || ''}:${cfg.apiKey}`;
  let client = anthropicClients.get(clientKey);
  if (!client) {
    client = new Anthropic({ apiKey: cfg.apiKey, baseURL: env('ANTHROPIC_BASE_URL'), maxRetries: 0, fetch: simulationFetch });
    anthropicClients.set(clientKey, client);
  }
  const response = await client.beta.messages.create(
    {
      model,
      max_tokens: 16000,
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
      output_config: {
        ...(effort ? { effort } : {}),
        format: { type: 'json_schema', schema: req.schema },
      },
      // Server-side refusal fallback (routes by refusal category).
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    },
    { signal }
  );
  if (response.stop_reason === 'refusal') {
    throw new Error('Claude từ chối yêu cầu (refusal).');
  }
  if (response.stop_reason && !['end_turn', 'stop_sequence'].includes(response.stop_reason)) throw new Error('Claude response incomplete');
  const text = response.content
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
  return parseJsonObject(text);
}

const CALLERS = { gemini: callGemini, openai: callOpenAi, anthropic: callAnthropic };
function supportsEffort(provider: AiProviderId, model: string): boolean {
  const name = model.replace(/^models\//, '');
  if (provider === 'gemini') return model === 'models/gemini-4-hydrogen' || /^gemini-3(?:[.-])/.test(name);
  if (provider === 'anthropic') return /^claude-(?:opus|sonnet)-(?:4-6|[5-9])/.test(name);
  return /^(?:o[134](?:-|$)|gpt-5(?:[.-]|$))/.test(name) && !/^o1-(?:mini|preview)/.test(name);
}
// Only explicit API parameter rejections are remembered; never model answer content.
const unsupportedEfforts = new Set<string>();
const unavailableHydrogen = new Set<string>();
function hydrogenUnavailable(error: unknown): boolean {
  const e = error as {status?: number; message?: string};
  if (e.status === 404 || e.status === 410) return true;
  if (e.status === 403) return /gemini-4-hydrogen/i.test(e.message || '') && /access denied|permission denied/i.test(e.message || '');
  return e.status === 400 && (e.message || '').split(/[;\n]|\.\s+/).some(clause =>
    /model|interaction|response[_ .-]?(?:format|schema)/i.test(clause)
    && /not found|not supported|unsupported|not available|does not support|access denied|permission denied/i.test(clause));
}

function unsupportedEffortError(error: unknown): boolean {
  const e = error as { status?: number; message?: string };
  // Associate the rejection with the effort clause, not an unrelated API parameter.
  return e.status === 400 && (e.message || '').split(/[;\n]|\.\s+/).some(clause =>
    /thinking[_ .-]?(?:level|config)|reasoning_effort|\beffort\b/i.test(clause)
    && /not supported|does not support|unsupported|not allowed|invalid.*(?:effort|thinking)/i.test(clause));
}


/**
 * Generates a JSON object. Never throws for provider failures: returns
 * `json: null` with the attempts so the caller can fall back to the
 * deterministic (mock) answer and tell the user what happened.
 */
export async function generateJson(
  req: AiJsonRequest,
  selection: AiSelection = 'auto'
): Promise<AiJsonResult> {
  const s = getAiSettings();
  const inputSize = req.system.length + req.prompt.length;
  if (inputSize > s.maxInputChars) {
    return {
      json: null,
      provider: 'mock',
      model: 'mock',
      attempts: [],
      fallbackUsed: false,
      refusedReasonVi: `Nội dung gửi AI quá dài (${inputSize} ký tự > ${s.maxInputChars}). Hãy rút gọn dữ liệu dán thêm.`,
    };
  }
  const usageError = checkUsage(s.maxRequestsPerHour);
  if (usageError) {
    return { json: null, provider: 'mock', model: 'mock', attempts: [], fallbackUsed: false, refusedReasonVi: usageError };
  }

  // Chat ignores client/provider overrides and never crosses providers.
  // Other internal callers may explicitly select a provider or an approved chain.
  // Fallback through the approved chain only for selection "auto" in AUTO mode;
  // in MANUAL mode "auto" means the configured default provider alone.
  const explicit = isProviderId(selection);
  const first: AiProviderId = !req.chat && explicit ? selection : s.defaultProvider;
  const order: AiProviderId[] =
    req.chat || explicit || s.mode === 'MANUAL' ? [first] : [...new Set([first, ...s.fallbackChain])];
  const attempts: AiAttempt[] = [];

  for (const id of order) {
    const cfg = s.providers[id];
    if (!cfg.apiKey) continue;
    const requestedModel = !req.chat && req.model && cfg.models.includes(req.model) && id === first ? req.model : cfg.model;
    const hydrogenKey = `${env('GEMINI_BASE_URL') || ''}:${cfg.apiKey}:${requestedModel}`;
    const allowBackup = req.chat && id === 'gemini' && requestedModel === 'models/gemini-4-hydrogen';
    const models = [allowBackup && unavailableHydrogen.has(hydrogenKey) ? 'gemini-3.5-flash' : requestedModel];
    for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
      const model = models[modelIndex];
      const modelFallbackReason = model !== requestedModel ? 'Confirmed Hydrogen unavailability or incompatibility; bounded Gemini backup.' : undefined;
      const requestedEffort = req.reasoningEffort || 'medium';
      const effortKey = `${id}:${env(`${id.toUpperCase()}_BASE_URL`) || ''}:${cfg.apiKey}:${model}:${requestedEffort}`;
      let appliedEffort = supportsEffort(id, model) && !unsupportedEfforts.has(effortKey) ? requestedEffort : undefined;
      let effortFallbackReason = appliedEffort ? undefined : unsupportedEfforts.has(effortKey)
        ? 'Provider previously rejected this effort; using provider default.'
        : 'Model has no verified level-based effort control; using provider default.';
      for (let effortAttempt = 0; effortAttempt < 2; effortAttempt++) {
        const started = Date.now();
        const remaining = req.deadlineAt === undefined ? s.timeoutMs : Math.min(s.timeoutMs, req.deadlineAt - started);
        if (remaining <= 0) return { json: null, provider: 'mock', model: 'mock', attempts, fallbackUsed: attempts.length > 1,
          refusedReasonVi: 'Đã hết thời gian xử lý lượt tra cứu.' };
        try {
          const json = await withTimeout(remaining, (signal) => CALLERS[id](cfg, model, req, signal, appliedEffort));
          if (req.chat) validateJsonEnvelope(json, {required: ['replyText'], properties: {replyText: {type: 'string'}}});
          else if (req.strictSchema) validateJsonEnvelope(json, req.schema);
          attempts.push({ provider: id, model, ok: true, durationMs: Date.now() - started, requestedEffort, appliedEffort, effortFallbackReason, requestedModel, modelFallbackReason });
          return { json, provider: id, model, attempts, fallbackUsed: attempts.length > 1 || Boolean(modelFallbackReason) };
        } catch (err) {
          let message = err instanceof Error ? err.message : String(err);
          for (const p of Object.values(s.providers)) if (p.apiKey) message = message.split(p.apiKey).join('[redacted]');
          attempts.push({ provider: id, model, ok: false, error: req.attachments?.length ? 'Multimodal provider request failed; inspect redacted status.' : message.slice(0, 200), durationMs: Date.now() - started, requestedEffort, appliedEffort, effortFallbackReason, requestedModel, modelFallbackReason });
          const status = Number((err as {status?:unknown})?.status);
          failures[id] = {count:(failures[id]?.count || 0)+1,lastAt:new Date().toISOString(),...(Number.isInteger(status)&&status>=100&&status<=599?{status}:{})};
          logEvent('ai.attempt_failed',{component:'ai',provider:id,status:failures[id]!.status});
          // Only an explicit unsupported-parameter rejection permits one retry
          // without the optional effort field. Never inspect/rewrite answer text.
          if (effortAttempt === 0 && appliedEffort && unsupportedEffortError(err)) {
            unsupportedEfforts.add(effortKey);
            appliedEffort = undefined;
            effortFallbackReason = 'Provider rejected the requested effort; using provider default.';
            continue;
          }
          if (allowBackup && model === requestedModel && hydrogenUnavailable(err)) {
            unavailableHydrogen.add(hydrogenKey);
            models.push('gemini-3.5-flash');
          }
          break;
        }
      }
    }
  }
  return {
    json: null,
    provider: 'mock',
    model: 'mock',
    attempts,
    fallbackUsed: false,
    refusedReasonVi:
      (explicit || req.chat) && !s.providers[first].apiKey
        ? `${s.providers[first].label} chưa được cấu hình trên máy chủ — hệ thống không tự chuyển sang nhà cung cấp khác. Câu trả lời dưới đây là tất định từ dữ liệu đã xác minh.`
        : (explicit || req.chat) && attempts.length
        ? `${s.providers[first].label} ${attempts.at(-1)?.error?.includes('JSON schema') ? 'trả về định dạng không hợp lệ' : 'không phản hồi'} — hệ thống không tự chuyển sang nhà cung cấp khác. Câu trả lời dưới đây là tất định từ dữ liệu đã xác minh.`
        : undefined,
  };
}
