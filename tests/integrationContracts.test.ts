/** Real loopback HTTP contracts: synthetic credentials, fixtures, no provider activation. */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import fs from "node:fs";
import { HapagLloydSchedulesHttpClient, normalizeHapagPointToPointResponse, normalizeHapagVesselScheduleResponse } from '../backend/carriers/hapagLloydScheduleAdapter.ts';
import { buildMockDcsaPointToPointFixtures, buildMockDcsaVesselScheduleFixtures } from './fixtures/schedules.ts';
import { HapagLloydPricesHttpClient, buildAndValidateHapagOfferRequest, normalizeHapagOfferResponse } from '../backend/carriers/hapagLloydPricesAdapter.ts';
import { buildMockHapagOfferResponseFixture } from './fixtures/prices.ts';
import { HapagLloydCarrierAdapter } from './fixtures/carriers.ts';
import { CarrierRegistry, RateService, getNormalizedDemoRateOffers } from './fixtures/carriers.ts';
import { getOfferValidity } from "../shared/shipmentInsights.ts";
import { generateJson } from "../backend/aiGateway.ts";

async function stub(
  handler: (req: IncomingMessage, res: ServerResponse, body: any) => void,
) {
  const requests: Array<{
    url: string;
    headers: IncomingMessage["headers"];
    body: any;
    method: string;
  }> = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({
      url: req.url!,
      headers: req.headers,
      body,
      method: req.method!,
    });
    handler(req, res, body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    base: `http://127.0.0.1:${(server.address() as any).port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}
const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

test("B4 loopback DCSA contract: headers, cursor continuation, partial/schema errors and failures", async (t) => {
  let mode = "good";
  const fixtures = buildMockDcsaPointToPointFixtures();
  const http = await stub((req, res) => {
    if (mode === "slow") return; // timeout must abort the actual HTTP request
    if (mode === "broken") {
      res.end("{");
      return;
    }
    if (mode === "wrong") {
      json(res, {});
      return;
    }
    if (mode === "401" || mode === "403" || mode === "429") {
      json(
        res,
        { status: Number(mode), title: "synthetic refusal" },
        Number(mode),
      );
      return;
    }
    res.setHeader("API-Version", "1");
    if (!req.url!.includes("cursor="))
      res.setHeader("Next-Page-Cursor", "opaque/next+cursor=");
    json(
      res,
      req.url!.startsWith("/vessel-schedules")
        ? buildMockDcsaVesselScheduleFixtures()
        : mode === "partial"
          ? [fixtures[0], {}]
          : fixtures.slice(0, 1),
    );
  });
  t.after(http.close);
  const config = {
    baseUrl: http.base,
    clientId: "synthetic-id",
    clientSecret: "synthetic-secret",
    timeoutMs: 1000,
  };
  const client = new HapagLloydSchedulesHttpClient(config);
  const query = { placeOfReceipt: "VNHPH", placeOfDelivery: "DEHAM", limit: 1 };
  const first = await client.fetchPointToPointRoutes(query);
  assert.ok(first.ok);
  assert.equal(first.apiVersionHeader, "1");
  assert.equal(first.nextPageCursor, "opaque/next+cursor=");
  const second = await client.fetchPointToPointRoutes({
    ...query,
    cursor: first.nextPageCursor,
  });
  assert.ok(second.ok);
  assert.equal(second.nextPageCursor, undefined);
  assert.equal(
    new URL(http.requests[1].url, http.base).searchParams.get("cursor"),
    first.nextPageCursor,
  );
  assert.equal(http.requests[0].method, "GET");
  assert.equal(http.requests[0].headers["x-ibm-client-id"], config.clientId);
  assert.equal(
    http.requests[0].headers["x-ibm-client-secret"],
    config.clientSecret,
  );
  assert.equal(http.requests[0].headers["api-version"], "1");
  const vessel = await client.fetchVesselSchedules({
    carrierServiceCode: "FE3",
  });
  assert.ok(vessel.ok);
  assert.ok(
    normalizeHapagVesselScheduleResponse(vessel.data, "MOCK").vesselSchedules
      .length,
  );
  mode = "partial";
  const partial = await client.fetchPointToPointRoutes(query);
  assert.ok(partial.ok);
  const normalized = normalizeHapagPointToPointResponse(partial.data, "MOCK");
  assert.ok(normalized.schedules.length);
  assert.ok(normalized.warnings.length || normalized.errors.length);
  for (mode of ["401", "403", "429", "broken", "wrong", "slow"]) {
    const failed = await client.fetchPointToPointRoutes(query);
    assert.equal(failed.ok, false, mode);
    if (!failed.ok)
      assert.equal(
        failed.error.category,
        mode === "401" || mode === "403"
          ? "AUTH_ERROR"
          : mode === "429"
            ? "RATE_LIMIT"
            : mode === "slow"
              ? "TIMEOUT"
              : "API_ERROR",
      );
  }
  const before = http.requests.length;
  assert.equal(
    (
      await new HapagLloydSchedulesHttpClient({
        baseUrl: http.base,
      }).fetchPointToPointRoutes(query)
    ).ok,
    false,
  );
  assert.equal(http.requests.length, before);
});

test("B4 loopback Prices contract: request/normalization, expiry and uncertain writes never retry", async (t) => {
  let mode = "good";
  const mapped = buildAndValidateHapagOfferRequest({
    placeOfReceipt: "VNHPH",
    placeOfDelivery: "DEHAM",
    equipmentType: "40HC",
    quantity: 1,
    cargoGrossWeight: 9000,
    receiptTypeAtOrigin: "CY",
    deliveryTypeAtDestination: "CY",
    earliestDepartureDate: "2026-11-20",
    productIdentifiers: ["QUICK_QUOTES"],
    customerIdentifier: "synthetic@gfl.test",
  });
  assert.ok(mapped.valid);
  const offers = buildMockHapagOfferResponseFixture(mapped.payload);
  const quotation = {
    quotationNumber: "Q-SYNTHETIC-ACK",
    validFrom: "2026-11-06",
    validTo: "2027-01-01",
  };
  let acknowledgement:
    { status: number; headers: Record<string, string> } | undefined;
  const http = await stub((req, res) => {
    if (acknowledgement && req.url === "/quotations") {
      for (const [key, value] of Object.entries(acknowledgement.headers))
        res.setHeader(key, value);
      json(res, quotation, acknowledgement.status);
      return;
    }
    if (mode === "slow") return;
    if (mode === "drop") {
      res.destroy();
      return;
    }
    if (mode === "broken") {
      res.end("{");
      return;
    }
    if (["401", "403", "429", "503"].includes(mode)) {
      json(
        res,
        { status: Number(mode), title: "synthetic failure" },
        Number(mode),
      );
      return;
    }
    const response =
      mode === "expired"
        ? {
            ...offers,
            offers: offers.offers.map((o) => ({
              ...o,
              offerValidTo: "2000-01-01T00:00:00Z",
            })),
          }
        : offers;
    json(res, mode === "partial" ? {} : mode === "array" ? [] : response, 201);
  });
  t.after(http.close);
  const client = new HapagLloydPricesHttpClient({
    baseUrl: http.base,
    clientId: "test-id",
    clientSecret: "test-secret",
    timeoutMs: 1000,
  });
  const result = await client.postPrices(mapped.payload);
  assert.ok(result.ok);
  assert.ok(normalizeHapagOfferResponse(result.data, "MOCK").offers.length);
  assert.equal(http.requests[0].url, "/prices");
  assert.equal(http.requests[0].method, "POST");
  assert.equal(http.requests[0].headers["x-ibm-client-id"], "test-id");
  assert.deepEqual(http.requests[0].body, mapped.payload);
  mode = "expired";
  const expired = await client.postPrices(mapped.payload);
  assert.ok(expired.ok);
  const expiredOffers = normalizeHapagOfferResponse(
    expired.data,
    "LIVE",
  ).offers;
  assert.ok(expiredOffers.length);
  assert.equal(getOfferValidity(expiredOffers[0]).state, "EXPIRED");
  mode = "partial";
  const partial = await client.postPrices(mapped.payload);
  assert.ok(partial.ok);
  assert.equal(
    normalizeHapagOfferResponse(partial.data, "MOCK").offers.length,
    0,
  );
  for (mode of ["401", "403", "429", "broken", "array", "slow"])
    assert.equal((await client.postPrices(mapped.payload)).ok, false, mode);
  const write = {
    offerId: "synthetic-offer",
    customerIdentifier: "synthetic@gfl.test",
  };
  for (mode of ["slow", "drop", "503", "broken", "partial", "array"]) {
    const before = http.requests.length;
    const uncertain = await client.postQuotations(write);
    assert.equal(uncertain.ok, false, mode);
    if (!uncertain.ok) {
      assert.equal(uncertain.error.outcomeUnknown, true, mode);
      assert.match(uncertain.error.messageVi, /trước khi/);
    }
    assert.equal(
      http.requests.length,
      before + 1,
      "external write is never retried automatically",
    );
  }
  mode = "401";
  const unauthorized = await client.postQuotations(write);
  assert.equal(unauthorized.ok, false);
  if (!unauthorized.ok)
    assert.notEqual(unauthorized.error.outcomeUnknown, true);
  // Spec v2.1.4 says 201 + Location + Expires, but the real API answered 200 with
  // only `expires` (tests/fixtures/synthetic-carrier/quotation.json). A valid body on
  // any 2xx is a created quotation; the headers are optional. Rejecting it would
  // invite a retry that creates a duplicate quotation and e-mailed PDF.
  const validHeaders = {
    Location: "/quotations/Q-SYNTHETIC-ACK",
    Expires: "2027-01-01T00:00:00Z",
  };
  const acknowledgements: Array<{
    name: string;
    status: number;
    headers: Record<string, string>;
    confirmed: boolean;
  }> = [
    {
      name: "HTTP 200 with valid body and headers",
      status: 200,
      headers: validHeaders,
      confirmed: true,
    },
    {
      name: "HTTP 201 without headers",
      status: 201,
      headers: {},
      confirmed: true,
    },
    {
      name: "HTTP 201 missing Expires",
      status: 201,
      headers: { Location: validHeaders.Location },
      confirmed: true,
    },
    {
      name: "HTTP 201 missing Location",
      status: 201,
      headers: { Expires: validHeaders.Expires },
      confirmed: true,
    },
    {
      name: "HTTP 201 empty headers",
      status: 201,
      headers: { Location: " ", Expires: "" },
      confirmed: true,
    },
    {
      name: "HTTP 201 complete acknowledgement",
      status: 201,
      headers: validHeaders,
      confirmed: true,
    },
  ];
  for (const scenario of acknowledgements) {
    acknowledgement = scenario;
    const before = http.requests.length;
    const response = await client.postQuotations(write);
    assert.equal(response.ok, scenario.confirmed, scenario.name);
    if (!response.ok) {
      assert.equal(response.error.outcomeUnknown, true);
      assert.match(response.error.messageVi, /trước khi/);
    } else {
      assert.ok(response.status >= 200 && response.status < 300);
      assert.equal(response.data.quotationNumber, quotation.quotationNumber);
    }
    assert.equal(
      http.requests.length,
      before + 1,
      scenario.name + ": one dispatch",
    );
  }
  // Only this isolated fixture adapter exercises the guarded path, and its
  // transport is pinned to loopback. No application/provider flags are changed.
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: "LIVE",
    pricesBaseUrl: http.base,
    pricesClientId: "synthetic-id",
    pricesClientSecret: "synthetic-secret",
    // LIVE identity is configured on the backend, not supplied by the caller.
    defaultCustomerIdentifier: "synthetic@gfl.test",
    enableLiveQuotations: true,
    timeoutMs: 1000,
    fetchImpl: (input, init) => {
      assert.ok(String(input).startsWith(http.base + "/"));
      return fetch(input, init);
    },
  });
  const offer = getNormalizedDemoRateOffers().find(
    (o) => o.productType === "QUICK_QUOTES",
  )!;
  adapter.registerVerifiedOffer({
    ...offer,
    id: write.offerId,
    carrierOfferRequestReference: write.offerId,
    sourceMode: "LIVE",
    offerValidTo: new Date(Date.now() + 86400000).toISOString(),
  });
  const registry = new CarrierRegistry();
  registry.register(adapter);
  const service = new RateService(registry);
  const request = {
    ...write,
    customerIdentifier: "fixture-contact-12@example.test",
    carrierCode: "HLCU" as const,
    userConfirmed: true,
  };
  // The server's confirm step carries the review the staff member confirmed.
  const reviewedRequest = {
    ...request,
    reviewedPreview: (await service.prepareQuotationFromOffer({ ...request, userConfirmed: false })).items[0],
  };
  // Establish successful verification first, then prove that bad acknowledgements clear it.
  for (const scenario of [acknowledgements.at(-1)!, ...acknowledgements]) {
    acknowledgement = scenario;
    const before = http.requests.length;
    const response = await service.createQuotationFromOffer(reviewedRequest);
    assert.equal(
      response.status,
      scenario.confirmed ? "SUCCESS" : "ERROR",
      scenario.name,
    );
    if (scenario.confirmed) {
      assert.equal(
        response.items[0].quotationNumber,
        quotation.quotationNumber,
      );
      assert.equal(response.error, undefined);
      assert.equal(
        http.requests.at(-1)?.body?.customerIdentifier,
        "synthetic@gfl.test",
        "guarded LIVE quotations must use the configured carrier account",
      );
    } else {
      assert.deepEqual(response.items, []);
      assert.equal(response.error?.outcomeUnknown, true);
      assert.match(response.error!.messageVi, /trước khi/);
    }
    assert.equal(
      adapter.getQuotationVerification().state,
      scenario.confirmed ? "VERIFIED" : "UNVERIFIED",
    );
    assert.equal(
      adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
      false,
      "a Quotation acknowledgement never verifies POST /prices",
    );
    assert.equal(
      http.requests.length,
      before + 1,
      scenario.name + ": service does not retry or cache writes",
    );
  }
  acknowledgement = undefined;
  for (mode of [
    "slow",
    "drop",
    "503",
    "broken",
    "partial",
    "array",
    "401",
    "403",
    "429",
  ]) {
    const before = http.requests.length;
    const response = await service.createQuotationFromOffer(reviewedRequest);
    assert.equal(response.status, "ERROR", mode);
    assert.deepEqual(response.items, []);
    assert.equal(
      response.error?.outcomeUnknown,
      !["401", "403", "429"].includes(mode) ? true : undefined,
      mode,
    );
    if (mode === "401" || mode === "403")
      assert.equal(response.error?.category, "AUTH_ERROR");
    if (mode === "429") assert.equal(response.error?.category, "RATE_LIMIT");
    assert.equal(
      http.requests.length,
      before + 1,
      mode + ": one dispatched request",
    );
    assert.equal(
      adapter.getQuotationVerification().state,
      ["401", "403"].includes(mode) ? "UNAVAILABLE" : "UNVERIFIED",
    );
    assert.equal(
      adapter.getStatus().pricesIntegration?.liveVerifiedRuntime,
      false,
      "Quotation failures must not change Prices verification",
    );
  }
  const beforePreDispatch = http.requests.length;
  const refused = await service.createQuotationFromOffer({
    ...request,
    userConfirmed: false,
  });
  assert.equal(refused.error?.code, "QUOTATION_USER_CONFIRMATION_REQUIRED");
  assert.notEqual(refused.error?.outcomeUnknown, true);
  const missingCredentials = await new HapagLloydPricesHttpClient({
    baseUrl: http.base,
  }).postQuotations(write);
  assert.equal(missingCredentials.ok, false);
  if (!missingCredentials.ok) {
    assert.equal(missingCredentials.error.category, "AUTH_ERROR");
    assert.notEqual(missingCredentials.error.outcomeUnknown, true);
  }
  const cancelled = await client.postQuotations(write, AbortSignal.abort());
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) {
    assert.equal(cancelled.error.code, "PRICES_REQUEST_ABORTED");
    assert.notEqual(cancelled.error.outcomeUnknown, true);
  }
  assert.equal(
    http.requests.length,
    beforePreDispatch,
    "pre-dispatch refusals send no request",
  );
});

test("B4 loopback AI contracts: provider envelopes, refusal, timeout, schema and config changes", async (t) => {
  const saved = { ...process.env };
  t.after(() => {
    process.env = saved;
  });
  let mode = "good";
  const http = await stub((req, res) => {
    if (mode === "slow") return;
    if (mode === "401" || mode === "429") {
      json(
        res,
        {
          error: { message: "synthetic refusal", type: "authentication_error" },
        },
        Number(mode),
      );
      return;
    }
    if (mode === "broken") {
      res.end("{");
      return;
    }
    const content =
      mode === "partial" ? "{}" : '{"replyText":"synthetic answer"}';
    if (req.url!.includes(":generateContent"))
      json(res, {
        candidates: [
          {
            content: { parts: [{ text: content }], role: "model" },
            finishReason:
              mode === "refusal"
                ? "SAFETY"
                : mode === "truncated"
                  ? "MAX_TOKENS"
                  : "STOP",
          },
        ],
      });
    else if (req.url!.includes("/messages"))
      json(res, {
        id: "msg_stub",
        type: "message",
        role: "assistant",
        model: "stub",
        content: [{ type: "text", text: content }],
        stop_reason:
          mode === "refusal"
            ? "refusal"
            : mode === "truncated"
              ? "max_tokens"
              : "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    else
      json(res, {
        choices: [
          {
            message: { content },
            finish_reason:
              mode === "refusal"
                ? "content_filter"
                : mode === "truncated"
                  ? "length"
                  : "stop",
          },
        ],
      });
  });
  t.after(http.close);
  Object.assign(process.env, {
    OPENAI_API_KEY: "synthetic-openai-key",
    GEMINI_API_KEY: "synthetic-gemini-key",
    GEMINI_MODEL: "gemini-3.5-flash",
    ANTHROPIC_API_KEY: "synthetic-anthropic-key",
    OPENAI_BASE_URL: http.base + "/v1",
    ANTHROPIC_BASE_URL: http.base,
    GEMINI_BASE_URL: http.base,
    AI_SELECTION_MODE: "MANUAL",
    AI_TIMEOUT_MS: "1000",
    AI_MAX_REQUESTS_PER_HOUR: "10000",
  });
  const request = {
    strictSchema: true,
    system: "s",
    prompt: "synthetic data",
    schema: {
      type: "object",
      properties: { replyText: { type: "string" } },
      required: ["replyText"],
      additionalProperties: false,
    },
  };
  for (const provider of ["openai", "gemini", "anthropic"] as const) {
    mode = "good";
    const ok = await generateJson(request, provider);
    assert.equal(ok.provider, provider);
    assert.equal(ok.json?.replyText, "synthetic answer");
    if (provider === "gemini") {
      // The requested schema travels to Gemini (the model must not invent its own envelope).
      const sent = http.requests.filter((r) => r.url!.includes(":generateContent")).at(-1)!;
      assert.deepEqual(sent.body.generationConfig.responseJsonSchema, request.schema);
      assert.equal(sent.body.generationConfig.responseMimeType, "application/json");
    }
    for (const effort of ['low', 'medium', 'high'] as const) {
      const result = await generateJson({...request, reasoningEffort: effort}, provider);
      assert.equal(result.json?.replyText, 'synthetic answer');
      const body = http.requests.at(-1)!.body;
      if (provider === 'gemini') assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, effort.toUpperCase());
      if (provider === 'anthropic') assert.equal(body.output_config.effort, effort);
      if (provider === 'openai') {
        assert.equal(body.reasoning_effort, undefined, 'GPT-4.1 has no reasoning-effort API control');
        assert.equal(result.attempts[0].appliedEffort, undefined);
        assert.ok(result.attempts[0].effortFallbackReason);
      } else assert.equal(result.attempts[0].appliedEffort, effort);
    }
    for (mode of [
      "401",
      "429",
      "broken",
      "partial",
      "slow",
      "refusal",
      "truncated",
    ]) {
      const requestCount = http.requests.length;
      const failed = await generateJson(request, provider);
      assert.equal(http.requests.length - requestCount, 1, provider + ": no hidden SDK retries");
      assert.equal(failed.json, null, provider + ":" + mode);
      assert.equal(failed.attempts.length, 1);
      assert.equal(failed.attempts[0].provider, provider);
      assert.equal(failed.fallbackUsed, false);
      // The notice says what happened: a wrong envelope is not "no response".
      if (mode === "partial") assert.match(failed.refusedReasonVi!, /trả về định dạng không hợp lệ/, provider);
      if (mode === "429") assert.match(failed.refusedReasonVi!, /không phản hồi/, provider);
      assert.ok(
        !JSON.stringify(failed).includes("synthetic-openai-key") &&
          !JSON.stringify(failed).includes("synthetic-gemini-key") &&
          !JSON.stringify(failed).includes("synthetic-anthropic-key"),
      );
    }
  }
  const openai = http.requests.find((r) => r.url === "/v1/chat/completions")!;
  assert.equal(openai.headers.authorization, "Bearer synthetic-openai-key");
  assert.equal(
    http.requests.find((r) => r.url!.includes("/messages"))!.headers
      .authorization,
    "Bearer synthetic-anthropic-key",
  );
  assert.equal(
    http.requests.find((r) => r.url!.includes(":generateContent"))!.headers[
      "x-goog-api-key"
    ],
    "synthetic-gemini-key",
  );
  assert.equal(openai.body.messages[0].role, "system");
  Object.assign(process.env, { AI_SELECTION_MODE: 'AUTO', AI_DEFAULT_PROVIDER: 'gemini' });
  mode = '401';
  for (const chain of [undefined, '', '   ']) {
    if (chain === undefined) delete process.env.AI_FALLBACK_CHAIN;
    else process.env.AI_FALLBACK_CHAIN = chain;
    const before = http.requests.length;
    const result = await generateJson(request);
    assert.equal(result.json, null);
    assert.equal(result.attempts.length, 1, 'disabled chain must not dispatch to another configured provider');
    assert.equal(result.attempts[0].provider, 'gemini');
    assert.equal(http.requests.length, before + 1);
  }
  const alternative = await stub((_req, res) =>
    json(res, {
      candidates: [
        {
          content: { parts: [{ text: '{"replyText":"changed config"}' }] },
          finishReason: "STOP",
        },
      ],
    }),
  );
  t.after(alternative.close);
  process.env.GEMINI_BASE_URL = alternative.base;
  mode = "good";
  assert.equal(
    (await generateJson(request, "gemini")).json?.replyText,
    "changed config",
    "same key with changed base URL must not reuse the previous SDK client",
  );
  delete process.env.GEMINI_API_KEY;
  const before = http.requests.length;
  assert.equal((await generateJson(request, "gemini")).attempts.length, 0);
  assert.equal(
    http.requests.length,
    before,
    "explicit unconfigured provider must not switch",
  );
});


test("Hydrogen Interactions: exact Owner model ID, effort, no tools/continuations/retries and graceful parameter fallback", async () => {
  const saved = {...process.env};
  let mode = 'good';
  const raw = '  **GFL AI**\nDear Customer, this is an UNSENT draft.  ';
  const http = await stub((_req, res, body) => {
    if (_req.url?.includes(':generateContent')) {
      if (mode === 'backup-failed') return json(res, {error: {code: 503, message: 'Backup unavailable'}}, 503);
      return json(res, {candidates: [{content: {parts: [{text: JSON.stringify({replyText: raw})}]}, finishReason: 'STOP'}]});
    }
    if (mode === 'not-found' || mode === 'backup-failed') return json(res, {error: {code: 404, message: 'Model not found'}}, 404);
    if (mode === 'mixed-parameter') return json(res, {error: {code: 400, message: 'thinking_level high is valid; response_format is not supported for model'}}, 400);
    if (mode === 'mixed-non-model') return json(res, {error: {code: 400, message: 'Model models/gemini-4-hydrogen is available; optional tools are not supported'}}, 400);
    if (mode === 'protocol') return json(res, {error: {code: 400, message: 'response_format is not supported for model'}}, 400);
    if (mode === 'forbidden') return json(res, {error: {code: 403, message: 'Model service permission denied'}}, 403);
    if (mode === 'model-access') return json(res, {error: {code: 403, message: 'Permission denied for model models/gemini-4-hydrogen'}}, 403);
    if (mode === 'auth' || mode === 'quota') return json(res, {error: {code: mode === 'auth' ? 401 : 429, message: 'Denied'}}, mode === 'auth' ? 401 : 429);
    if (mode === 'unavailable') return json(res, {error: {code: 503, message: 'Unavailable', status: 'UNAVAILABLE'}}, 503);
    if (mode === 'unsupported' && body.generation_config.thinking_level) return json(res, {error: {code: 400, message: 'thinking_level is not supported', status: 'INVALID_ARGUMENT'}}, 400);
    json(res, {id: 'synthetic-interaction', status: mode === 'continuation' ? 'requires_continuation' : mode === 'incomplete' ? 'incomplete' : 'completed',
      ...(mode === 'continuation' ? {continuation_token: 'stub-token'} : {}),
      steps: [{type: 'model_output', content: [{type: 'text', text: mode === 'invalid' ? 'invalid JSON' : JSON.stringify({replyText: raw})}]}]});
  });
  try {
    Object.assign(process.env, {GEMINI_API_KEY: 'synthetic-hydrogen-key', GEMINI_MODEL: 'models/gemini-4-hydrogen', GEMINI_BASE_URL: http.base,
      OPENAI_API_KEY: 'synthetic-unused-secondary-key', OPENAI_BASE_URL: http.base,
      AI_SELECTION_MODE: 'AUTO', AI_FALLBACK_CHAIN: 'openai', AI_TIMEOUT_MS: '500', AI_MAX_REQUESTS_PER_HOUR: '10000', GEMINI_MAX_OUTPUT_TOKENS: '4096'});
    delete process.env.GEMINI_MODEL;
    delete process.env.AI_DEFAULT_PROVIDER;
    const request = {chat: true, system: 'GFL AI instructions', prompt: 'synthetic context', strictSchema: true,
      schema: {type: 'object', properties: {replyText: {type: 'string'}}, required: ['replyText'], additionalProperties: false}};
    for (const effort of [undefined, 'low', 'medium', 'high'] as const) {
      const before = http.requests.length;
      const result = await generateJson({...request, reasoningEffort: effort}, 'gemini');
      assert.equal(result.json?.replyText, raw);
      assert.equal(http.requests.length, before + 1);
      const sent = http.requests.at(-1)!;
      assert.equal(sent.url, '/v1beta/interactions');
      assert.equal(sent.body.model, 'models/gemini-4-hydrogen');
      assert.equal(sent.body.generation_config.thinking_level, effort || 'medium');
      assert.equal(sent.body.generation_config.max_output_tokens, 4096);
      assert.deepEqual(sent.body.response_format.schema, request.schema);
      assert.equal(sent.body.tools, undefined);
      assert.equal(sent.body.store, false);
      assert.equal(sent.body.previous_interaction_id, undefined);
    }
    mode = 'unsupported';
    const before = http.requests.length;
    const graceful = await generateJson({...request, reasoningEffort: 'high'}, 'gemini');
    assert.equal(graceful.json?.replyText, raw);
    assert.equal(http.requests.length, before + 2);
    assert.equal(http.requests.at(-1)!.body.generation_config.thinking_level, undefined);
    assert.equal(graceful.attempts.length, 2);
    assert.match(graceful.attempts[1].effortFallbackReason!, /rejected/);
    const afterRejection = http.requests.length;
    const remembered = await generateJson({...request, reasoningEffort: 'high'}, 'gemini');
    assert.equal(remembered.json?.replyText, raw);
    assert.equal(http.requests.length, afterRejection + 1, 'do not spend quota repeating a known unsupported effort');
    assert.equal(http.requests.at(-1)!.body.generation_config.thinking_level, undefined);
    assert.match(remembered.attempts[0].effortFallbackReason!, /previously rejected/);
    for (mode of ['auth', 'forbidden', 'quota', 'unavailable', 'incomplete', 'invalid', 'continuation', 'mixed-non-model']) {
      const before = http.requests.length;
      const result = await generateJson(request, 'gemini');
      assert.equal(result.json, null, mode);
      assert.equal(http.requests.length, before + 1, 'no hidden retries or continuation');
      assert.equal(result.attempts.length, 1);
    }
    // No provider/model override can change the server-selected chat target.
    mode = 'good';
    const forced = await generateJson({...request, model: 'attacker-model'}, 'openai');
    assert.equal(forced.model, 'models/gemini-4-hydrogen');
    assert.equal(forced.provider, 'gemini');
    for (mode of ['not-found', 'protocol', 'mixed-parameter', 'model-access', 'backup-failed']) {
      process.env.GEMINI_API_KEY = `synthetic-backup-${mode}`;
      const before = http.requests.length;
      const result = await generateJson(request);
      assert.equal(http.requests.length, before + 2, 'one confirmed Hydrogen failure and one bounded backup');
      assert.equal(result.attempts[0].model, 'models/gemini-4-hydrogen');
      assert.equal(result.attempts[1].model, 'gemini-3.5-flash');
      if (mode === 'backup-failed') { assert.equal(result.json, null); continue; }
      assert.equal(result.json?.replyText, raw);
      assert.equal(result.fallbackUsed, true);
      const after = http.requests.length;
      const cached = await generateJson(request);
      assert.equal(cached.json?.replyText, raw);
      assert.equal(cached.model, 'gemini-3.5-flash');
      assert.equal(http.requests.length, after + 1, 'do not re-probe confirmed incompatibility each message');
      assert.ok(cached.attempts[0].modelFallbackReason);
    }
  } finally { process.env = saved; await http.close(); }
});
