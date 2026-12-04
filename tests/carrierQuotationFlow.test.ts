import { canManageCarrierSettings, quotationPrerequisites } from '../backend/carrierSettings.ts';
/**
 * Hapag-Lloyd POST /quotations — payload construction, server-side offer validation and the
 * "nothing is sent without confirmation" rules. Loopback/stubbed transport only: these tests
 * never contact Hapag-Lloyd.
 */
import test from "node:test";
import assert from "node:assert/strict";
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CarrierQuotationPanel } from '../frontend/src/components/CarrierQuotationPanel.tsx';
import {
  getNormalizedDemoRateOffers,
  HapagLloydCarrierAdapter,
} from "./fixtures/carriers.ts";
import {
  buildAndValidateHapagQuotationRequest,
  validateSelectedValueAddedServices,
} from "../backend/carriers/hapagLloydPricesAdapter.ts";
import { b2PricesResponse } from "./fixtures/b2Live.ts";
import { validateEnvironment } from "../backend/runtime.ts";
import {
  confirmCarrierQuotation,
  prepareCarrierQuotation,
} from "../frontend/src/api/carrierApi.ts";
import type { DemoFreightRateOffer } from "../shared/types.ts";

const ACCOUNT = "fixture-contact-05@example.test";
const VAS_ID = "00000000-0000-4000-8000-000000000101";
const REFERENCE_VAS_ID = "00000000-0000-4000-8000-000000000102";
const base = getNormalizedDemoRateOffers().find(
  (o) => o.carrierCode === "HLCU" && o.productType === "QUICK_QUOTES",
)!;
const withVas = (offer: DemoFreightRateOffer): DemoFreightRateOffer => {
  const [size, rate] = Object.entries(offer.equipmentRates)[0]!;
  return {
    ...offer,
    equipmentRates: {
      ...offer.equipmentRates,
      [size]: {
        ...rate!,
        isoEquipmentSizeType: "45GP",
        valueAddedServices: [
          { vasId: VAS_ID, vasCode: "DGP", name: "Dangerous goods", vasDescription: "d" },
        ],
      },
    },
  } as DemoFreightRateOffer;
};
const liveOffer = (patch: Partial<DemoFreightRateOffer> = {}): DemoFreightRateOffer => ({
  ...withVas(base),
  id: "LIVE-QQ-1",
  carrierOfferRequestReference: "11111111-1111-4111-8111-111111111111",
  sourceMode: "LIVE",
  productType: "QUICK_QUOTES",
  productLabel: "Quick Quotes",
  offerValidTo: new Date(Date.now() + 3_600_000).toISOString(),
  ...patch,
});

test('carrier quotation UI explains disabled LIVE, expiry and unsupported products without sending a request',()=>{
  const render=(offer:DemoFreightRateOffer,isExpired=false,carrierQuotationsEnabled=false)=>renderToStaticMarkup(React.createElement(CarrierQuotationPanel,{offer,isExpired,carrierQuotationsEnabled,isoEquipmentSizeType:'45GP',valueAddedServices:[]}));
  const locked=render(liveOffer());assert.match(locked,/Yêu cầu Quotation chính thức tại hãng/);assert.match(locked,/LIVE đang tắt/);assert.match(locked,/<button[^>]*disabled/);
  const expired=render(liveOffer(),true,true);assert.match(expired,/Offer đã hết hiệu lực/);assert.match(expired,/<button[^>]*disabled/);
  const spot=render(liveOffer({productType:'QUICK_QUOTES_SPOT'}));assert.match(spot,/chưa hỗ trợ/);assert.doesNotMatch(spot,/<button/);
});

/** LIVE adapter on a recording stub transport; `sent` lists every POST body that left the process. */
function liveAdapter(
  respond: () => Response | Promise<Response> = () =>
    new Response(
      JSON.stringify({ quotationNumber: "Q123", validFrom: "2026-11-15", validTo: "2026-12-15" }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    ),
  enabled = true,
) {
  const sent: any[] = [];
  const adapter = new HapagLloydCarrierAdapter({
    pricesMode: "LIVE",
    pricesBaseUrl: "http://127.0.0.1:9",
    pricesClientId: "synthetic-id",
    pricesClientSecret: "synthetic-secret",
    defaultCustomerIdentifier: ACCOUNT,
    enableLiveQuotations: enabled,
    fetchImpl: async (input, init) => {
      if (String(input).endsWith("/quotations")) sent.push(JSON.parse(String(init?.body)));
      return respond();
    },
  });
  return { adapter, sent };
}
/** Mirrors the server's confirm step: the preview of the reviewed request travels with the write. */
const confirmed = async (adapter: HapagLloydCarrierAdapter, patch: Record<string, unknown> = {}) =>
  adapter.createQuotationFromOffer({
    ...request(patch),
    userConfirmed: true,
    reviewedPreview: (await adapter.prepareQuotationFromOffer(request(patch))).items[0],
  });
const request = (patch: Record<string, unknown> = {}) => ({
  carrierCode: "HLCU" as const,
  offerId: "11111111-1111-4111-8111-111111111111",
  customerIdentifier: "",
  userConfirmed: false,
  ...patch,
});

test("payload: server-resolved account, product and validated optional fields", () => {
  const built = buildAndValidateHapagQuotationRequest(
    {
      offerId: " 11111111-1111-4111-8111-111111111111 ",
      productType: "QUICK_QUOTES",
      customerIdentifier: ACCOUNT,
      receivingEmail: " fixture-contact-10@example.test ",
      selectedValueAddedServices: [{ vasId: VAS_ID, requestedEquipmentSizeType: "45GP" }],
      userConfirmed: true,
    },
    { strictLiveMode: true },
  );
  assert.ok(built.valid);
  assert.deepEqual(built.payload, {
    offerId: "11111111-1111-4111-8111-111111111111",
    customerIdentifier: ACCOUNT,
    receivingEmail: "fixture-contact-10@example.test",
    selectedValueAddedServices: [{ vasId: VAS_ID }],
  });
  const minimal = buildAndValidateHapagQuotationRequest(
    { offerId: "x", productType: "QUICK_QUOTES", customerIdentifier: ACCOUNT, userConfirmed: true },
    { strictLiveMode: true },
  );
  assert.ok(minimal.valid);
  assert.deepEqual(Object.keys(minimal.payload).sort(), ["customerIdentifier", "offerId"]);
});

test("payload: refuses unconfirmed sends, Spot, bad emails and demo / missing LIVE accounts", () => {
  const ok = { offerId: "x", productType: "QUICK_QUOTES" as const, customerIdentifier: ACCOUNT, userConfirmed: true };
  const code = (patch: object, options = { strictLiveMode: true } as any) => {
    const r = buildAndValidateHapagQuotationRequest({ ...ok, ...patch }, options);
    return r.valid ? "VALID" : r.error.code;
  };
  assert.equal(code({ userConfirmed: false }), "QUOTATION_USER_CONFIRMATION_REQUIRED");
  // A preview builds the same payload but can never be mistaken for a send.
  assert.equal(code({ userConfirmed: false }, { strictLiveMode: true, previewOnly: true }), "VALID");
  assert.equal(code({ productType: "QUICK_QUOTES_SPOT" }), "QUOTATION_NOT_SUPPORTED_FOR_SPOT");
  assert.equal(code({ offerId: "  " }), "QUOTATION_MISSING_OFFER_ID");
  assert.equal(code({ receivingEmail: "not-an-email" }), "QUOTATION_INVALID_RECEIVING_EMAIL");
  assert.equal(code({ customerIdentifier: "" }), "QUOTATION_MISSING_LIVE_CUSTOMER_IDENTIFIER");
  assert.equal(code({ customerIdentifier: "contact-17@example.test" }), "QUOTATION_MISSING_LIVE_CUSTOMER_IDENTIFIER");
  assert.equal(code({ customerIdentifier: ["test", "sandbox.demo"].join("@") }), "QUOTATION_MISSING_LIVE_CUSTOMER_IDENTIFIER");
});

test("VAS selections must belong to the verified offer and its equipment size", () => {
  const offer = liveOffer();
  const ok = validateSelectedValueAddedServices(offer, [
    { vasId: VAS_ID, requestedEquipmentSizeType: "45GP" },
    { vasId: VAS_ID, requestedEquipmentSizeType: "45GP" }, // duplicate collapses
  ]);
  assert.ok(ok.valid);
  assert.equal(ok.selected.length, 1);
  assert.deepEqual(validateSelectedValueAddedServices(offer, undefined), { valid: true, selected: [] });
  for (const bad of [
    [{ vasId: "NOT-OFFERED", requestedEquipmentSizeType: "45GP" }],
    [{ vasId: VAS_ID, requestedEquipmentSizeType: "22GP" }],
    [{ vasId: "", requestedEquipmentSizeType: "45GP" }],
    VAS_ID,
  ]) {
    const r = validateSelectedValueAddedServices(offer, bad as any);
    assert.ok(!r.valid);
    assert.equal(r.error.code, "QUOTATION_INVALID_VAS_SELECTION");
  }
});

test("prepare: validates on the server, returns the exact review and never calls the carrier", async () => {
  const { adapter, sent } = liveAdapter();
  adapter.registerVerifiedOffer(liveOffer());
  const res = await adapter.prepareQuotationFromOffer(
    request({
      receivingEmail: "fixture-contact-10@example.test",
      selectedValueAddedServices: [{ vasId: VAS_ID, requestedEquipmentSizeType: "45GP" }],
      // Browser-supplied identity and product are ignored.
      customerIdentifier: "fixture-contact-02@example.test",
      productType: "QUICK_QUOTES_SPOT",
    }),
  );
  assert.equal(res.status, "SUCCESS");
  const preview = res.items[0];
  assert.equal(preview.customerIdentifier, ACCOUNT);
  assert.equal(preview.productType, "QUICK_QUOTES");
  assert.equal(preview.receivingEmail, "fixture-contact-10@example.test");
  assert.equal(preview.selectedValueAddedServices[0].name, "Dangerous goods");
  assert.equal(preview.offerId, "11111111-1111-4111-8111-111111111111");
  assert.equal(sent.length, 0);
});

test("offer validation: unverified, expired, Spot and disabled-LIVE offers are refused before any carrier call", async () => {
  const { adapter, sent } = liveAdapter();
  adapter.registerVerifiedOffer(liveOffer());
  adapter.registerVerifiedOffer(
    liveOffer({
      id: "LIVE-SPOT-1",
      carrierOfferRequestReference: "22222222-2222-4222-8222-222222222222",
      productType: "QUICK_QUOTES_SPOT",
      productLabel: "Quick Quotes Spot",
    }),
  );
  adapter.registerVerifiedOffer(
    liveOffer({
      id: "LIVE-OLD-1",
      carrierOfferRequestReference: "33333333-3333-4333-8333-333333333333",
      offerValidTo: new Date(Date.now() - 1000).toISOString(),
    }),
  );
  const outcomes: Array<[string, string]> = [
    ["44444444-4444-4444-8444-444444444444", "QUOTATION_UNVERIFIED_OFFER_ID"],
    // QUICK_QUOTES_SPOT cannot be converted even if the browser claims QUICK_QUOTES.
    ["22222222-2222-4222-8222-222222222222", "QUOTATION_NOT_SUPPORTED_FOR_SPOT"],
    ["33333333-3333-4333-8333-333333333333", "QUOTATION_OFFER_EXPIRED"],
  ];
  for (const [offerId, expected] of outcomes) {
    const prepared = await adapter.prepareQuotationFromOffer(
      request({ offerId, productType: "QUICK_QUOTES" }),
    );
    assert.equal(prepared.error?.code, expected, "prepare " + offerId);
    const created = await adapter.createQuotationFromOffer(
      request({ offerId, productType: "QUICK_QUOTES", userConfirmed: true }),
    );
    assert.equal(created.error?.code, expected, "create " + offerId);
  }
  const locked = liveAdapter(undefined, false);
  locked.adapter.registerVerifiedOffer(liveOffer());
  for (const call of [
    () => locked.adapter.prepareQuotationFromOffer(request()),
    () => locked.adapter.createQuotationFromOffer(request({ userConfirmed: true })),
  ])
    assert.equal(
      (await call()).error?.code,
      "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT",
    );
  assert.equal(sent.length + locked.sent.length, 0);
});

test("no quotation is sent without confirmation; a confirmed request sends exactly the reviewed payload once", async () => {
  const { adapter, sent } = liveAdapter();
  adapter.registerVerifiedOffer(liveOffer());
  const unconfirmed = await adapter.createQuotationFromOffer(request({ userConfirmed: false }));
  assert.equal(unconfirmed.error?.code, "QUOTATION_USER_CONFIRMATION_REQUIRED");
  assert.equal(sent.length, 0);

  const preview = (await adapter.prepareQuotationFromOffer(request({ receivingEmail: "fixture-contact-10@example.test" }))).items[0];
  const created = await confirmed(adapter, { receivingEmail: "fixture-contact-10@example.test" });
  assert.equal(created.status, "SUCCESS");
  assert.equal(created.items[0].quotationNumber, "Q123");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    offerId: preview.offerId,
    customerIdentifier: preview.customerIdentifier,
    receivingEmail: preview.receivingEmail,
  });
});

test("an uncertain carrier outcome is flagged and never retried by the adapter", async () => {
  const { adapter, sent } = liveAdapter(() => new Response("{}", { status: 503 }));
  adapter.registerVerifiedOffer(liveOffer());
  const res = await confirmed(adapter);
  assert.equal(res.status, "ERROR");
  assert.equal(res.error?.outcomeUnknown, true);
  assert.equal(sent.length, 1);
});

test("runtime: enabling LIVE quotations needs the operational LIVE environment, not a token", () => {
  const live = {
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "LIVE",
    DATABASE_URL: "postgres://gfl:x@127.0.0.1:5432/gfl",
    SESSION_SECRET: "x".repeat(40),
    APP_ORIGIN: "http://127.0.0.1:3000",
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "true",
  } as NodeJS.ProcessEnv;
  assert.throws(() => validateEnvironment("web", live), /GFL_DATA_MODE/);
  assert.doesNotThrow(() => validateEnvironment("web", { ...live, NODE_ENV: "test" }));
  assert.throws(() => validateEnvironment("web", { ...live, GFL_DATA_MODE: "TEST" }));
});

test("browser client: transport failures after confirm are uncertain, never silently retried", async () => {
  let calls = 0;
  const lost = await confirmCarrierQuotation("c", {
    fetchImpl: (async () => {
      calls += 1;
      throw new TypeError("network down");
    }) as typeof fetch,
  });
  assert.equal(lost.error?.outcomeUnknown, true);
  const gateway = await confirmCarrierQuotation("c", {
    fetchImpl: (async () => {
      calls += 1;
      return new Response("<html>bad gateway</html>", { status: 502 });
    }) as typeof fetch,
  });
  assert.equal(gateway.error?.outcomeUnknown, true);
  const csrf = await confirmCarrierQuotation("c", {
    fetchImpl: (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: "Phiên không hợp lệ.", code: "CSRF" }), { status: 403 });
    }) as typeof fetch,
  });
  assert.notEqual(csrf.error?.outcomeUnknown, true);
  assert.equal(calls, 3);
  const unreachable = await prepareCarrierQuotation(
    { offerId: "x" },
    { fetchImpl: (async () => { throw new TypeError("down"); }) as typeof fetch },
  );
  assert.equal(unreachable.status, "ERROR");
  assert.equal(unreachable.error?.outcomeUnknown, undefined);
});

test("LIVE fails closed without a carrier-issued offer reference; a GFL display id is never sent", async () => {
  const { adapter, sent } = liveAdapter();
  const displayOnly = liveOffer({ id: "GFL-DISPLAY-ID-1", carrierOfferRequestReference: undefined });
  adapter.registerVerifiedOffer(displayOnly);
  for (const blank of [undefined, "", "   "]) {
    adapter.registerVerifiedOffer({ ...displayOnly, carrierOfferRequestReference: blank });
    // Whichever key the browser used, the GFL id cannot become the carrier offerId.
    const prepared = await adapter.prepareQuotationFromOffer(request({ offerId: "GFL-DISPLAY-ID-1" }));
    assert.equal(prepared.error?.code, "QUOTATION_MISSING_CARRIER_OFFER_REFERENCE");
    const created = await adapter.createQuotationFromOffer(
      request({ offerId: "GFL-DISPLAY-ID-1", userConfirmed: true, reviewedPreview: {} as any }),
    );
    assert.equal(created.error?.code, "QUOTATION_MISSING_CARRIER_OFFER_REFERENCE");
  }
  assert.equal(sent.length, 0);
});

test("LIVE expiry is strict: missing, malformed or past offerValidTo authorizes no write", async () => {
  const { adapter, sent } = liveAdapter();
  const cases: Array<[string, string | undefined, string]> = [
    ["11111111-1111-4111-8111-aaaaaaaaaaa1", undefined, "QUOTATION_OFFER_EXPIRY_UNKNOWN"],
    ["11111111-1111-4111-8111-aaaaaaaaaaa2", "", "QUOTATION_OFFER_EXPIRY_UNKNOWN"],
    ["11111111-1111-4111-8111-aaaaaaaaaaa3", "not-a-date", "QUOTATION_OFFER_EXPIRY_UNKNOWN"],
    ["11111111-1111-4111-8111-aaaaaaaaaaa4", new Date(Date.now() - 1).toISOString(), "QUOTATION_OFFER_EXPIRED"],
    ["11111111-1111-4111-8111-aaaaaaaaaaa5", new Date(Date.now()).toISOString(), "QUOTATION_OFFER_EXPIRED"],
  ];
  for (const [ref, offerValidTo, expected] of cases) {
    adapter.registerVerifiedOffer(liveOffer({ id: ref, carrierOfferRequestReference: ref, offerValidTo }));
    assert.equal((await adapter.prepareQuotationFromOffer(request({ offerId: ref }))).error?.code, expected, ref);
    const created = await adapter.createQuotationFromOffer(
      request({ offerId: ref, userConfirmed: true, reviewedPreview: {} as any }),
    );
    assert.equal(created.error?.code, expected, ref);
  }
  assert.equal(sent.length, 0);
});

test("LIVE write requires the reviewed preview and refuses any server-side change since review", async () => {
  const mutations: Record<string, (offer: DemoFreightRateOffer) => DemoFreightRateOffer> = {
    "offer validity": (o) => ({ ...o, offerValidTo: new Date(Date.now() + 7_200_000).toISOString() }),
    "price content": (o) => {
      const [size, rate] = Object.entries(o.equipmentRates)[0]!;
      const charges = (rate as any).charges.map((c: any, i: number) => (i === 0 ? { ...c, amount: (c.amount || 0) + 1 } : c));
      return { ...o, equipmentRates: { ...o.equipmentRates, [size]: { ...rate, charges } } } as DemoFreightRateOffer;
    },
    "VAS name": (o) => {
      const [size, rate] = Object.entries(o.equipmentRates)[0]!;
      const valueAddedServices = (rate as any).valueAddedServices.map((v: any) => ({ ...v, name: "Another service" }));
      return { ...o, equipmentRates: { ...o.equipmentRates, [size]: { ...rate, valueAddedServices } } } as DemoFreightRateOffer;
    },
    route: (o) => ({ ...o, podCode: "USNYC" }),
    "quotation validity": (o) => ({ ...o, potentialQuotationValidTo: "2099-01-01" }),
    "conditions and exclusions": (o) => ({ ...o, conditionsAndExclusions: [...o.conditionsAndExclusions, "New surcharge applies"] }),
    "cargo weight": (o) => ({ ...o, cargoGrossWeightKg: (o.cargoGrossWeightKg || 0) + 1000 }),
    "dangerous goods": (o) => ({ ...o, dangerousGoods: { requestMode: "UN_NUMBER", unNumber: "1361" } }),
    "routing legs": (o) => ({ ...o, legs: [{ modeOfTransport: "VESSEL", vesselName: "ANOTHER VESSEL" } as any] }),
    "departure date": (o) => ({ ...o, placeOfReceiptDate: "2099-01-01T00:00:00Z" }),
    "currency": (o) => ({ ...o, currency: "EUR" }),
  };
  const withVasRequest = request({
    receivingEmail: "fixture-contact-10@example.test",
    selectedValueAddedServices: [{ vasId: VAS_ID, requestedEquipmentSizeType: "45GP" }],
  });
  for (const [name, mutate] of Object.entries(mutations)) {
    const { adapter, sent } = liveAdapter();
    const offer = liveOffer();
    adapter.registerVerifiedOffer(offer);
    const reviewed = (await adapter.prepareQuotationFromOffer(withVasRequest)).items[0];
    assert.ok(reviewed.offerFingerprint);
    // Without the review nothing is written, even when everything else is valid.
    assert.equal(
      (await adapter.createQuotationFromOffer({ ...withVasRequest, userConfirmed: true })).error?.code,
      "QUOTATION_REVIEW_REQUIRED",
    );
    adapter.registerVerifiedOffer(mutate(offer));
    const stale = await adapter.createQuotationFromOffer({ ...withVasRequest, userConfirmed: true, reviewedPreview: reviewed });
    assert.equal(stale.error?.code, "QUOTATION_REVIEW_STALE", name);
    assert.equal(sent.length, 0, name + ": no external write");
    // A fresh review of the changed offer can then be confirmed.
    const fresh = (await adapter.prepareQuotationFromOffer(withVasRequest)).items[0];
    assert.equal((await adapter.createQuotationFromOffer({ ...withVasRequest, userConfirmed: true, reviewedPreview: fresh })).status, "SUCCESS", name);
    assert.equal(sent.length, 1, name);
  }
  // Re-verifying an identical offer (even with other GFL display labels) keeps a valid review usable.
  {
    const { adapter, sent } = liveAdapter();
    const offer = liveOffer();
    adapter.registerVerifiedOffer(offer);
    const reviewed = (await adapter.prepareQuotationFromOffer(withVasRequest)).items[0];
    // Keep commercial terms, including the exact expiry timestamp, identical across re-verification.
    adapter.registerVerifiedOffer({ ...offer, sourceLabelVi: "relabelled", scheduleId: "SCHEDULE-LINK" });
    const ok = await adapter.createQuotationFromOffer({ ...withVasRequest, userConfirmed: true, reviewedPreview: reviewed });
    assert.equal(ok.status, "SUCCESS");
    assert.equal(sent.length, 1);
  }
  // The Hapag-Lloyd account is part of the review too.
  const { adapter, sent } = liveAdapter();
  const offer = liveOffer();
  adapter.registerVerifiedOffer(offer);
  const reviewed = (await adapter.prepareQuotationFromOffer(request())).items[0];
  adapter.configureRuntime({ defaultCustomerIdentifier: "fixture-contact-08@example.test" });
  // A configuration change drops every verified offer (no write); once the offer is verified again
  // the review still no longer matches the account.
  assert.equal(
    (await adapter.createQuotationFromOffer({ ...request(), userConfirmed: true, reviewedPreview: reviewed })).error?.code,
    "QUOTATION_UNVERIFIED_OFFER_ID",
  );
  adapter.registerVerifiedOffer(offer);
  assert.equal(
    (await adapter.createQuotationFromOffer({ ...request(), userConfirmed: true, reviewedPreview: reviewed })).error?.code,
    "QUOTATION_REVIEW_STALE",
  );
  assert.equal(sent.length, 0);
});


test("carrier settings prerequisites: exact admin allowlist, TEST/production locks and no credential-only LIVE", () => {
  const staff = { id: "synthetic", email: "admin@gfl.test" };
  assert.equal(canManageCarrierSettings(staff, {}), false);
  assert.equal(canManageCarrierSettings(staff, { GFL_CARRIER_ADMIN_EMAILS: "other@gfl.test" }), false);
  assert.equal(canManageCarrierSettings(staff, { GFL_CARRIER_ADMIN_EMAILS: "ADMIN@gfl.test" }), true);
  assert.equal(canManageCarrierSettings(staff, { GFL_CARRIER_ADMIN_EMAILS: "bad,admin@gfl.test" }), false);
  const env = {
    GFL_APP_MODE: "operational", GFL_DATA_MODE: "LIVE", NODE_ENV: "test",
    HAPAG_LLOYD_PRICES_MODE: "LIVE", HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "true",
    HAPAG_LLOYD_CLIENT_ID: "synthetic", HAPAG_LLOYD_CLIENT_SECRET: "synthetic-only",
    HAPAG_LLOYD_CUSTOMER_IDENTIFIER: ACCOUNT,
  };
  assert.deepEqual(quotationPrerequisites(env).blockers, []);
  for (const patch of [
    { GFL_DATA_MODE: "TEST" }, { NODE_ENV: "production" },
    { HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false" }, { HAPAG_LLOYD_PRICES_MODE: "MOCK" },
    { HAPAG_LLOYD_CLIENT_SECRET: "" }, { HAPAG_LLOYD_CUSTOMER_IDENTIFIER: "invalid-email" },
  ]) assert.ok(quotationPrerequisites({ ...env, ...patch }).blockers.length > 0);
});

test("shared quotation policy overrides env flag, fails closed and rechecks before dispatch", async () => {
  const { adapter, sent } = liveAdapter();
  adapter.registerVerifiedOffer(liveOffer());
  adapter.configureRuntime({ liveQuotationPolicy: async () => false, enableLiveQuotations: true });
  assert.equal(await adapter.isLiveQuotationCreationEnabled(), false);
  assert.equal((await adapter.prepareQuotationFromOffer(request())).error?.code, "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT");
  adapter.configureRuntime({ liveQuotationPolicy: async () => { throw new Error("synthetic DB outage"); } });
  assert.equal(await adapter.isLiveQuotationCreationEnabled(), false);
  assert.equal((await adapter.createQuotationFromOffer({ ...request(), userConfirmed: true })).error?.code, "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT");
  adapter.configureRuntime({ liveQuotationPolicy: async () => true });
  const preview = (await adapter.prepareQuotationFromOffer(request())).items[0];
  let checks = 0;
  adapter.configureRuntime({ liveQuotationPolicy: async () => ++checks === 1 });
  assert.equal((await adapter.createQuotationFromOffer({ ...request(), userConfirmed: true, reviewedPreview: preview })).error?.code, "LIVE_QUOTATION_CREATION_DISABLED_BY_DEFAULT");
  assert.equal(checks, 2);
  assert.equal(sent.length, 0);
});

test("Quotation entitlement never proves Prices connectivity and resets with credentials", async () => {
  const { adapter } = liveAdapter();
  adapter.registerVerifiedOffer(liveOffer());
  assert.equal(adapter.getQuotationVerification().state, "UNVERIFIED");
  assert.equal((await confirmed(adapter)).status, "SUCCESS");
  assert.equal(adapter.getQuotationVerification().state, "VERIFIED");
  assert.equal(adapter.getStatus().pricesIntegration?.liveVerifiedRuntime, false);
  adapter.configureRuntime({ pricesClientSecret: "changed-synthetic-only" });
  assert.equal(adapter.getQuotationVerification().state, "UNVERIFIED");
});

test('VAS: mandatory carrier inclusions cannot be omitted; shared groups do not imply exclusivity', () => {
  const offer = liveOffer();
  const rate = Object.values(offer.equipmentRates)[0]!;
  rate.valueAddedServices = [
    { vasId: 'REQUIRED', vasCode: 'R', name: 'Required', vasDescription: 'Carrier inclusion', included: true, vasGroup: 'Carrier group' },
    { vasId: 'OPTIONAL', vasCode: 'O', name: 'Optional', vasDescription: 'Optional service', vasGroup: 'Carrier group' },
    { vasId: 'GENERATED', vasCode: 'G', name: 'Display only', vasDescription: '', selectionAvailable: false },
  ];
  assert.deepEqual(validateSelectedValueAddedServices(offer, []), { valid: true, selected: [{ vasId: 'REQUIRED', requestedEquipmentSizeType: '45GP' }] });
  const both = validateSelectedValueAddedServices(offer, [{ vasId: 'OPTIONAL', requestedEquipmentSizeType: '45GP' }]);
  assert.ok(both.valid);
  assert.equal(both.selected.length, 2);
  assert.equal(validateSelectedValueAddedServices(offer, [{ vasId: 'GENERATED', requestedEquipmentSizeType: '45GP' }]).valid, false);
  rate.valueAddedServices[2].included = true;
  assert.equal(validateSelectedValueAddedServices(offer, []).valid, false, 'missing mandatory carrier reference must not silently omit the service');
});

test("a Prices offer without a request echo cannot require or accept VAS for an unasked equipment size", async () => {
  const departure = new Date(Date.now() + 7 * 86_400_000);
  const { adapter } = liveAdapter();
  let calls = 0;
  adapter.configureRuntime({
    fetchImpl: async (input, init) => {
      calls++;
      assert.match(String(input), /\/prices$/);
      const requestBody = JSON.parse(String(init?.body));
      const prices = b2PricesResponse(requestBody, departure);
      const quick = prices.offers![0];
      const requested = quick.equipments![0];
      quick.equipments = [
        { ...requested, valueAddedServices: [{ vasId: VAS_ID, included: true }] },
        {
          ...requested,
          requestedEquipment: { ...requestBody.requestedEquipment, requestedEquipmentSizeType: "22GP" },
          valueAddedServices: [{ vasId: REFERENCE_VAS_ID, included: true }],
        },
      ];
      return Response.json({ offers: [quick] });
    },
  });
  const result = await adapter.searchRates({
    placeOfReceipt: "VNHPH",
    placeOfDelivery: "DEHAM",
    equipmentType: "40HC",
    quantity: 1,
    cargoGrossWeight: 10_000,
    receiptTypeAtOrigin: "CY",
    deliveryTypeAtDestination: "CY",
    earliestDepartureDate: departure.toISOString().slice(0, 10),
  });
  assert.equal(result.status, "SUCCESS");
  const offer = result.items[0];
  assert.deepEqual(Object.keys(offer.equipmentRates), ["40HC"]);
  assert.equal(offer.referenceEquipmentRates?.["20GP"]?.isoEquipmentSizeType, "22GP");
  const prepared = await adapter.prepareQuotationFromOffer(request({ offerId: offer.id }));
  assert.equal(prepared.status, "SUCCESS");
  assert.deepEqual(prepared.items[0].selectedValueAddedServices.map(({ vasId, requestedEquipmentSizeType }) => ({ vasId, requestedEquipmentSizeType })), [
    { vasId: VAS_ID, requestedEquipmentSizeType: "45GP" },
  ]);
  const invalid = await adapter.prepareQuotationFromOffer(request({
    offerId: offer.id,
    selectedValueAddedServices: [{ vasId: REFERENCE_VAS_ID, requestedEquipmentSizeType: "22GP" }],
  }));
  assert.equal(invalid.error?.code, "QUOTATION_INVALID_VAS_SELECTION");
  assert.equal(calls, 1, "only the original Prices search reaches the stub");
});

test("LIVE dispatch serializes only vasId and refuses VAS ids with ambiguous equipment scope", async () => {
  const { adapter, sent } = liveAdapter();
  const offer = liveOffer();
  adapter.registerVerifiedOffer(offer);
  const choice = { selectedValueAddedServices: [{ vasId: VAS_ID, requestedEquipmentSizeType: "45GP" }] };
  const prepared = await adapter.prepareQuotationFromOffer(request(choice));
  assert.equal(prepared.status, "SUCCESS");
  assert.equal(prepared.items[0].selectedValueAddedServices[0].requestedEquipmentSizeType, "45GP");
  assert.equal(sent.length, 0);
  assert.equal((await adapter.createQuotationFromOffer({
    ...request(choice), userConfirmed: true, reviewedPreview: prepared.items[0],
  })).status, "SUCCESS");
  assert.deepEqual(sent[0].selectedValueAddedServices, [{ vasId: VAS_ID }]);

  const rate = Object.values(offer.equipmentRates)[0]!;
  adapter.registerVerifiedOffer({
    ...offer,
    referenceEquipmentRates: {
      "20GP": { ...rate, equipmentType: "20GP", isoEquipmentSizeType: "22GP" },
    },
  });
  assert.equal((await adapter.prepareQuotationFromOffer(request(choice))).error?.code, "QUOTATION_UNSUPPORTED_LIVE_VAS");
  assert.equal((await adapter.createQuotationFromOffer({
    ...request(choice), userConfirmed: true, reviewedPreview: prepared.items[0],
  })).error?.code, "QUOTATION_UNSUPPORTED_LIVE_VAS");
  assert.equal(sent.length, 1, "ambiguous selection never reaches the carrier");

  const invalid = buildAndValidateHapagQuotationRequest({
    ...request({ selectedValueAddedServices: [{ vasId: "generated-id", requestedEquipmentSizeType: "45GP" }] }),
    customerIdentifier: ACCOUNT,
    userConfirmed: true,
  }, { strictLiveMode: true });
  assert.ok(!invalid.valid);
  assert.equal(invalid.error.code, "QUOTATION_UNSUPPORTED_LIVE_VAS");
});

test('review snapshots are detached and saved details show business evidence without account or offer identifiers', async () => {
  const { CarrierQuotationDetails } = await import('../frontend/src/components/CarrierQuotationHistory.tsx');
  const { ValueAddedServices } = await import('../frontend/src/components/ValueAddedServices.tsx');
  const { adapter } = liveAdapter();
  const offer = liveOffer();
  adapter.registerVerifiedOffer(offer);
  const preview = (await adapter.prepareQuotationFromOffer(request())).items[0];
  assert.deepEqual(preview.commercial?.equipmentRates, offer.equipmentRates);
  const captured = JSON.stringify(preview.commercial);
  Object.values(offer.equipmentRates)[0]!.charges = [];
  assert.equal(JSON.stringify(preview.commercial), captured, 'later source edits cannot change review evidence');
  const markup = renderToStaticMarkup(React.createElement(CarrierQuotationDetails, { record: {
    id: '11111111-1111-4111-8111-111111111111', status: 'CREATED', sourceMode: 'LIVE', requestedAt: new Date().toISOString(), preview,
    quotation: { ...(await confirmed(adapter)).items[0], receivingEmail: 'fixture-contact-10@example.test' },
  } }));
  assert.match(markup, /#Q123/);
  assert.match(markup, /fixture-contact-10@example.test/);
  assert.match(markup, /Chưa có xác nhận giao email/);
  assert.doesNotMatch(markup, /fixture-contact-05@example.test|11111111-1111-4111-8111-111111111111/);
  const { buildOperationalPresentation, conversationalOperationalReply } = await import('../shared/operationalPresentation.ts');
  const fallback = conversationalOperationalReply(buildOperationalPresentation({ dataKind: 'LIVE', carrierQuotation: { id: 'private-id', status: 'UNKNOWN', sourceMode: 'LIVE', requestedAt: '', preview } }));
  assert.match(fallback, /Chưa rõ kết quả/);
  assert.match(fallback, /VNHPH|VNSGN/);
  assert.doesNotMatch(fallback, /fixture-contact-05@example.test|private-id/);
  const vas = renderToStaticMarkup(React.createElement(ValueAddedServices, { services: [{ vasId: 'a', vasCode: 'A', name: 'Required', vasDescription: 'Details', included: true, vasGroup: 'Carrier group', vasRates: [{ ...Object.values(base.equipmentRates)[0]!.charges[0], amount: 25, currency: 'EUR', unitOfMeasure: 'BL', rateBaseType: 'DOCUMENT' }] }], onChange: () => {} }));
  assert.match(vas, /Carrier group/);
  assert.match(vas, /25 EUR/);
  assert.match(vas, /mỗi vận đơn · mỗi bộ chứng từ/);
  assert.match(vas, /disabled="" checked=""/);
});
