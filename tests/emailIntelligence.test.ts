import {
  analyzeEmailRequirements,
  OperationError,
} from "../frontend/src/api/operationsApi.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeCustomEmailText,
  groundEmailCandidates,
  emptyEmailFields,
  suggestRfqSubject,
} from "../shared/intelligence.ts";
import {
  requiredRfqConfirmations,
  confirmationsForDraft,
  resetChangedConfirmations,
  rfqPlannerWeight,
  rfqReviewErrors,
  reviewedRfqConfirmations,
} from "../shared/operations.ts";
import { validateConfirmations } from "../backend/operations.ts";
import { requestInput } from "../backend/operationsSchema.ts";
import { createHash } from "node:crypto";

test('RFQ title is a label derived from subject or actual route/cargo; no invented facts', () => {
  assert.equal(suggestRfqSubject('Subject: Quote furniture\nPlease quote.'), 'Quote furniture');
  assert.equal(suggestRfqSubject('Tiêu đề: Đồ gỗ Hải Phòng'), 'Đồ gỗ Hải Phòng');
  assert.equal(suggestRfqSubject('POL: VNHPH\nPOD: DEHAM\n2x40HC'), 'VNHPH → DEHAM · 2 × 40HC');
  assert.equal(suggestRfqSubject('Please quote.'), 'Yêu cầu vận chuyển mới');
  assert.equal(suggestRfqSubject('Subject: '+ 'x'.repeat(600)).length, 500);
});
test('whole-review validation and attestation leave unknown cargo/DG unconfirmed, preserve total-weight semantics', () => {
  const ext = {...emptyEmailFields(),originLocode:'VNHPH',destinationLocode:'DEHAM',equipment:'40HC',quantity:'2',cargoReadyDate:'2028-04-16'};
  assert.deepEqual(rfqReviewErrors(ext), {});
  const confirmations = reviewedRfqConfirmations(ext);
  for (const key of requiredRfqConfirmations(ext)) assert.equal(confirmations[key],true);
  assert.equal(confirmations.isHazardous,false);
  assert.equal(confirmations.cargoWeightKg,false);
  assert.equal(confirmations.cargoWeightBasis,false);
  assert.equal(confirmations.etdTo,false);
  assert.ok(rfqReviewErrors({...ext,quantity:'2.5'}).quantity);
  assert.ok(rfqReviewErrors({...ext,quantity:''}).quantity);
  assert.ok(rfqReviewErrors({...ext,destinationLocode:'VNHPH'}).destinationLocode);
  assert.ok(rfqReviewErrors({...ext,cargoReadyDate:'2028-02-30'}).cargoReadyDate);
  assert.ok(rfqReviewErrors({...ext,etdFrom:'2028-04-16',etdTo:'2028-04-15'}).etdTo);
  assert.ok(rfqReviewErrors({...ext,isHazardous:'NO',unNumber:'1361'}).isHazardous);
  assert.ok(rfqReviewErrors({...ext,cargoWeightKg:'-1'}).cargoWeightKg);
  const total = {...ext,cargoWeightKg:'30000',cargoWeightBasis:'TOTAL' as const};
  assert.deepEqual(rfqReviewErrors(total),{});
  assert.equal(rfqPlannerWeight(total),undefined);
  assert.equal(reviewedRfqConfirmations(total).cargoWeightKg,true);
  const optional = {...ext,maxTransshipments:'0',priority:'LOWEST_PRICE'};
  assert.equal(reviewedRfqConfirmations(optional).priority,false);
  assert.equal(reviewedRfqConfirmations(optional).maxTransshipments,false);
  assert.equal(reviewedRfqConfirmations(optional,{priority:true}).priority,true);
  assert.ok(rfqReviewErrors({...ext,etdTo:'2028-04-15'}).etdTo);
  assert.ok(rfqReviewErrors({...ext,isHazardous:'YES',imoClass:'2'}).imoClass);
  assert.deepEqual(rfqReviewErrors({...ext,isHazardous:'YES',imoClass:'1.6'}),{});
});

test('a conflicting draft withdraws both route confirmations without granting any other field', () => {
  const extracted = {...emptyEmailFields(),originLocode:'VNHPH',destinationLocode:'DEHAM',equipment:'40HC',quantity:'2',cargoReadyDate:'2028-04-16'};
  const previous = {customerId:'customer',emailBody:'same source',extracted,confirmations:{originLocode:true,destinationLocode:true,equipment:true,quantity:true}};
  const next = {...previous,extracted:{...extracted,destinationLocode:'VNHPH',quantity:''},confirmations:{...previous.confirmations,commodity:true}};
  const draft = confirmationsForDraft(previous,next);
  assert.equal(draft.originLocode,false);
  assert.equal(draft.destinationLocode,false);
  assert.equal(draft.quantity,false);
  assert.equal(draft.equipment,true);
  assert.equal(draft.commodity,false);
  assert.ok(rfqReviewErrors(next.extracted).destinationLocode);
  assert.ok(rfqReviewErrors(next.extracted).quantity);
});

for (const [language, email] of [
  [
    "Vietnamese",
    "Từ Hải Phòng đi Hamburg.\n2x40HC\nTrọng lượng: 18,500 kg mỗi cont\nMặt hàng: đồ gỗ\nHàng sẵn sàng ngày 16 tháng 4 năm 2028\nkhông phải hàng nguy hiểm",
  ],
  [
    "Chinese",
    "起运港：海防\n目的港：汉堡\n2x40HQ\n每柜 18500 公斤\n品名：家具\n货好日期：2028年4月16日\n普货",
  ],
  [
    "English",
    "POL: VNHPH\nPOD: DEHAM\n2x40HC\n18500 kg per container\nCommodity: furniture\nCargo ready 16 Apr 2028\nnon-DG",
  ],
])
  test(`${language}: grounded route, equipment, quantity, kg, commodity, date and DG`, () => {
    const result = analyzeCustomEmailText(email),
      ext = result.extracted;
    assert.equal(ext.originLocode, "VNHPH");
    assert.equal(ext.destinationLocode, "DEHAM");
    assert.equal(ext.equipment, "40HC");
    assert.equal(ext.quantity, "2");
    assert.equal(ext.cargoWeightKg, "18500");
    assert.equal(ext.cargoWeightBasis, "PER_CONTAINER");
    assert.equal(ext.cargoReadyDate, "2028-04-16");
    assert.equal(ext.isHazardous, "NO");
    assert.ok(ext.commodity && ext.commodity !== "Not provided");
    assert.ok(result.evidence.every((e) => email.includes(e.quote)));
  });
test("missing, ambiguous, relative and impossible dates remain missing; no route or cargo defaults", () => {
  for (const email of [
    "Please quote.",
    "Cargo ready tomorrow",
    "Cargo ready 05/12/2028",
    "Cargo ready 2028-02-30",
    "Cargo ready 16 Apr",
  ]) {
    const { extracted: e } = analyzeCustomEmailText(email);
    assert.equal(e.originLocode, "");
    assert.equal(e.destinationLocode, "");
    assert.equal(e.equipment, "Not provided");
    assert.equal(e.quantity, "Not provided");
    assert.equal(e.cargoWeightKg, undefined);
    assert.equal(e.cargoReadyDate, "Not provided");
  }
  assert.equal(
    analyzeCustomEmailText("POL: VN1234\nPOD: DEHAM").extracted.originLocode,
    "",
  );
});
test("mixed equipment, contradictory evidence and invented model values do not silently win", () => {
  const mixed = analyzeCustomEmailText(
    "POL: VNHPH\nPOD: DEHAM\n2x40HC + 1x20GP",
  );
  assert.equal(mixed.extracted.equipment, "Not provided");
  assert.equal(mixed.extracted.quantity, "Not provided");
  assert.ok(mixed.warnings.length);
  const email = "2x40HC, 18500 kg per container. POL: VNHPH. Non-DG; UN 1361.";
  const result = groundEmailCandidates(email, [
    { field: "quantity", value: "3", quote: "2x40HC", certainty: "EXPLICIT" },
    {
      field: "originLocode",
      value: "USLAX",
      quote: "VNHPH",
      certainty: "EXPLICIT",
    },
    {
      field: "cargoWeightKg",
      value: "18500",
      quote: "18500 kg per container",
      certainty: "UNCERTAIN",
    },
    {
      field: "latestEta",
      value: "2028-01-01",
      quote: "fabricated",
      certainty: "EXPLICIT",
    },
    {
      field: "isHazardous",
      value: "NO",
      quote: "Non-DG",
      certainty: "EXPLICIT",
    },
    {
      field: "unNumber",
      value: "1361",
      quote: "UN 1361",
      certainty: "EXPLICIT",
    },
  ]);
  assert.equal(result.extracted.quantity, "Not provided");
  assert.equal(result.extracted.originLocode, "");
  assert.equal(result.extracted.cargoWeightKg, undefined);
  assert.equal(result.extracted.latestEta, "Not provided");
  assert.equal(result.extracted.isHazardous, "");
  assert.ok(result.warnings.length);
});
test("total and unspecified weights never become invented per-container weight; decimals survive", () => {
  for (const qualifier of ["total", ""]) {
    const { extracted: e } = analyzeCustomEmailText(
      `2x40HC\nWeight: 18.5 t ${qualifier}`,
    );
    assert.equal(e.cargoWeightKg, "18500");
    assert.equal(rfqPlannerWeight(e), undefined);
    assert.equal(rfqPlannerWeight({ ...e, quantity: "1" }), 18500);
  }
  const e = analyzeCustomEmailText("2x40HC\n12.5 kg per container").extracted;
  assert.equal(rfqPlannerWeight(e), 12.5);
  assert.equal(
    rfqPlannerWeight({
      ...emptyEmailFields(),
      cargoWeightKg: "18500",
      cargoWeightBasis: undefined,
      quantity: "2",
    }),
    18500,
  ); // legacy policy
});
test("confirmation dependencies reset and DG handoff needs human confirmation", () => {
  const old = {
    ...emptyEmailFields(),
    cargoWeightKg: "1000",
    cargoWeightBasis: "TOTAL" as const,
    isHazardous: "YES" as const,
    imoClass: "4.2",
    unNumber: "1361",
  };
  const reset = resetChangedConfirmations(
    { cargoWeightKg: true, imoClass: true, isHazardous: true },
    old,
    { ...old, cargoWeightBasis: "PER_CONTAINER", isHazardous: "NO" },
  );
  assert.equal(reset.cargoWeightKg, false);
  assert.equal(reset.imoClass, false);
  assert.equal(reset.isHazardous, false);
  assert.ok(requiredRfqConfirmations(old).includes("imoClass"));
});
test("persisted analysis is bounded source evidence, invalidated when the email changes", () => {
  const email = "2x40HC";
  const input = requestInput.parse({
    customerId: "11111111-1111-4111-8111-111111111111",
    subject: "Review",
    emailBody: email,
    status: "ANALYZED",
    extracted: {
      ...emptyEmailFields(),
      analysis: {
        version: 1,
        provider: "deterministic",
        model: "rules-v1",
        analyzedAt: new Date().toISOString(),
        sourceHash: createHash("sha256").update(email).digest("hex"),
        evidence: [
          {
            field: "equipment",
            value: "40HC",
            quote: email,
            certainty: "EXPLICIT",
          },
        ],
        warnings: [],
      },
    },
    confirmations: {},
  });
  validateConfirmations(input);
  assert.ok(input.extracted.analysis);
  input.emailBody = "changed";
  validateConfirmations(input);
  assert.equal(input.extracted.analysis, undefined);
});
test("conflicting weight scope, net-only weight and DG contradictions retain uncertainty", () => {
  const result = analyzeCustomEmailText(
    "2x40HC\nWeight: total 37 t, 18.5 t per container\nNon-DG; DG: YES",
  );
  assert.equal(result.extracted.cargoWeightKg, undefined);
  assert.equal(result.extracted.isHazardous, undefined);
  const net = analyzeCustomEmailText("2x40HC\nNet: 18500 kg per container");
  assert.equal(net.extracted.cargoWeightKg, undefined);
  assert.ok(
    net.evidence.some(
      (e) => e.field === "cargoWeightKg" && e.certainty === "UNCERTAIN",
    ),
  );
  assert.equal(
    analyzeCustomEmailText("2x40HC\n18500 kg total per container").extracted
      .cargoWeightBasis,
    "UNSPECIFIED",
  );
  const ai = groundEmailCandidates("Non-DG. DG: YES", [
    {
      field: "isHazardous",
      value: "NO",
      quote: "Non-DG",
      certainty: "EXPLICIT",
    },
  ]);
  assert.equal(ai.extracted.isHazardous, "");
  assert.equal(ai.evidence[0].certainty, "UNCERTAIN");
});
test("negative and questioned DG do not become affirmative cargo declarations", () => {
  for (const email of [
    "No DG",
    "not DG",
    "No dangerous goods",
    "Không có hàng nguy hiểm",
    "无危险品",
  ])
    assert.equal(
      analyzeCustomEmailText(email).extracted.isHazardous,
      "NO",
      email,
    );
  for (const email of ["DG?", "Dangerous goods?", "DG: YES. Non-DG."])
    assert.ok(!analyzeCustomEmailText(email).extracted.isHazardous, email);
});
test("repeated conflicting route/date/preferences stay unresolved and oversized extraction is bounded", () => {
  const e = analyzeCustomEmailText(
    "POL: VNHPH\nPOL: CNSHA\nPOD: DEHAM\nCargo ready 2028-04-16\nCRD: 2028-04-19\nLowest price and earliest arrival.",
  );
  assert.equal(e.extracted.originLocode, "");
  assert.equal(e.extracted.cargoReadyDate, "Not provided");
  assert.equal(e.extracted.priority, "Not provided");
  assert.ok(e.evidence.some((row) => row.certainty === "UNCERTAIN"));
  const huge = analyzeCustomEmailText("2x40HC\n".repeat(100));
  assert.deepEqual(huge.extracted, emptyEmailFields());
  assert.ok(huge.warnings.length);
});
test("an explicitly unknown weight scope cannot inherit the legacy per-container convention", () => {
  for (const cargoWeightBasis of ["", "UNSPECIFIED"] as const) {
    const ext = {
      ...emptyEmailFields(),
      cargoWeightKg: "18000",
      quantity: "2",
      cargoWeightBasis,
    };
    assert.equal(rfqPlannerWeight(ext), undefined);
    assert.equal(rfqPlannerWeight({ ...ext, quantity: "1" }), 18000);
  }
  assert.equal(
    rfqPlannerWeight({
      ...emptyEmailFields(),
      cargoWeightKg: "18000",
      quantity: "2",
    }),
    undefined,
  );
});

test("a proxy HTTP 200 HTML or missing analysis envelope cannot masquerade as completed extraction", async () => {
  const previousFetch = globalThis.fetch;
  try {
    for (const body of [
      "<html>Proxy page</html>",
      "null",
      "{}",
      JSON.stringify({ extracted: {}, highlights: [] }),
      JSON.stringify({
        extracted: {
          analysis: {
            version: 1,
            provider: "deterministic",
            evidence: [],
            warnings: [],
          },
        },
        highlights: [],
      }),
    ]) {
      globalThis.fetch = async () => new Response(body, { status: 200 });
      await assert.rejects(
        analyzeEmailRequirements(
          "2x40HC",
          "auto",
          new AbortController().signal,
        ),
        (error: unknown) =>
          error instanceof OperationError && error.status === 502,
      );
    }
    const extracted = {
      ...emptyEmailFields(),
      analysis: {
        version: 1,
        provider: "deterministic",
        evidence: [],
        warnings: [],
      },
    };
    globalThis.fetch = async () => Response.json({ extracted, highlights: [] });
    assert.equal(
      (
        await analyzeEmailRequirements(
          "2x40HC",
          "auto",
          new AbortController().signal,
        )
      ).extracted.analysis?.provider,
      "deterministic",
    );
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("quantity evidence cannot be a port name, bare date digit or truncated decimal; word counts require containers", () => {
  for (const [quote, value] of [
    ["Hai Phong", "2"],
    ["one meeting", "1"],
    ["2", "2"],
    ["1.5 containers", "5"],
    ["Qty: 1.5", "1"],
  ]) {
    const result = groundEmailCandidates(quote, [
      {
        field: "quantity",
        value,
        quote,
        certainty: "EXPLICIT",
      },
    ]);
    assert.equal(result.extracted.quantity, "Not provided", quote);
  }
  for (const quote of [
    "two containers",
    "hai container",
    "两柜",
    "Quantity: two",
    "2x40HC",
  ]) {
    assert.equal(
      groundEmailCandidates(quote, [
        { field: "quantity", value: "2", quote, certainty: "EXPLICIT" },
      ]).extracted.quantity,
      "2",
      quote,
    );
  }
});

test("vessel IMO identifiers are not dangerous-goods class evidence", () => {
  for (const email of [
    "Hazardous cargo",
    "危险品",
    "危險品",
    "IMOClass4.2.",
    "IMDGClass1.2",
  ])
    assert.equal(
      analyzeCustomEmailText(email).extracted.isHazardous,
      "YES",
      email,
    );
  for (const email of [
    "Not hazardous",
    "非危险品",
    "不是危险品",
    "非危險品",
    "不属于危险品",
  ])
    assert.equal(
      analyzeCustomEmailText(email).extracted.isHazardous,
      "NO",
      email,
    );
  for (const email of ["是否危险品", "危險品？"])
    assert.ok(!analyzeCustomEmailText(email).extracted.isHazardous, email);
  assert.equal(
    analyzeCustomEmailText("IMDGClass1.2").extracted.imoClass,
    "1.2",
  );
  const email = "Vessel: EXAMPLE VOYAGER AK, IMO 9801016";
  assert.ok(!analyzeCustomEmailText(email).extracted.isHazardous);
  assert.ok(!analyzeCustomEmailText(email).extracted.imoClass);
  const ai = groundEmailCandidates(email, [
    {
      field: "isHazardous",
      value: "YES",
      quote: "IMO 9801016",
      certainty: "EXPLICIT",
    },
  ]);
  assert.ok(!ai.extracted.isHazardous);
  assert.equal(
    analyzeCustomEmailText("IMO class 4.2, UN 1361").extracted.isHazardous,
    "YES",
  );
});
test("indirect or explicitly non-direct requests do not invent a zero-transshipment constraint", () => {
  for (const email of [
    "max 2 days",
    "max 18000 kg",
    "max 1.5 transshipments",
    "no direct service",
    "Direct phone: +84 123456789",
    "不要求直航",
    "indirect service",
    "not direct service",
    "không đi thẳng",
    "非直航",
  ]) {
    assert.equal(
      analyzeCustomEmailText(email).extracted.maxTransshipments,
      "Not provided",
      email,
    );
    assert.equal(
      groundEmailCandidates(email, [
        {
          field: "maxTransshipments",
          value: "0",
          quote: email,
          certainty: "EXPLICIT",
        },
      ]).extracted.maxTransshipments,
      "Not provided",
      email,
    );
  }
  assert.equal(
    analyzeCustomEmailText("direct service").extracted.maxTransshipments,
    "0",
  );
  assert.equal(
    analyzeCustomEmailText("max 1 transshipment; direct service").extracted
      .maxTransshipments,
    "Not provided",
  );
  assert.equal(
    analyzeCustomEmailText("max 1 transshipment, direct preferred").extracted
      .maxTransshipments,
    "1",
  );
});

test("matching literals do not establish swapped route or date roles", () => {
  const email =
    "POL: VNHPH\nPOD: DEHAM\nCargo ready 2028-04-16\nETA by 2028-05-20";
  for (const [field, value, quote] of [
    ["originLocode", "DEHAM", "DEHAM"],
    ["destinationLocode", "VNHPH", "VNHPH"],
    ["cargoReadyDate", "2028-05-20", "2028-05-20"],
    ["etdFrom", "2028-05-20", "ETA by 2028-05-20"],
    ["latestEta", "2028-04-16", "Cargo ready 2028-04-16"],
  ] as const) {
    const result = groundEmailCandidates(email, [
      { field, value, quote, certainty: "EXPLICIT" },
    ]);
    assert.ok(
      !result.extracted[field] || result.extracted[field] === "Not provided",
      field,
    );
    assert.equal(result.evidence[0]?.certainty, "UNCERTAIN");
  }
  const sameDay = "Cargo ready 2028-04-16\nETA by 2028-04-16";
  assert.equal(
    groundEmailCandidates(sameDay, [
      {
        field: "cargoReadyDate",
        value: "2028-04-16",
        quote: "ETA by 2028-04-16",
        certainty: "EXPLICIT",
      },
    ]).extracted.cargoReadyDate,
    "Not provided",
  );
});
test("unlabelled values and ambiguous repeated roles stay uncertain", () => {
  for (const [email, field, value, quote] of [
    ["VNHPH DEHAM", "originLocode", "VNHPH", "VNHPH"],
    ["POL: not VNHPH", "originLocode", "VNHPH", "VNHPH"],
    ["from VNHPH to not DEHAM", "destinationLocode", "DEHAM", "DEHAM"],
    ["目的港：不是汉堡", "destinationLocode", "DEHAM", "汉堡"],
    ["Cảng đi: không phải Hải Phòng", "originLocode", "VNHPH", "Hải Phòng"],
    ["Not from VNHPH to DEHAM", "originLocode", "VNHPH", "VNHPH"],
    ["Không từ Hải Phòng đi Hamburg", "destinationLocode", "DEHAM", "Hamburg"],
    ["不是从海防到汉堡", "destinationLocode", "DEHAM", "汉堡"],
    ["2028-04-16", "cargoReadyDate", "2028-04-16", "2028-04-16"],
    ["ETA: 2028-05-20", "latestEta", "2028-05-20", "2028-05-20"],
    [
      "POL: VNHPH\nPOL: CNSHA\nPOD: DEHAM",
      "originLocode",
      "VNHPH",
      "POL: VNHPH",
    ],
  ] as const) {
    const result = groundEmailCandidates(email, [
      { field, value, quote, certainty: "EXPLICIT" },
    ]);
    assert.ok(
      !result.extracted[field] || result.extracted[field] === "Not provided",
    );
    assert.equal(result.evidence[0]?.certainty, "UNCERTAIN");
  }
});

test("draft saves retain valid persisted confirmations but never grant staged ones", () => {
  const previous = {
    customerId: "customer",
    emailBody: "original",
    extracted: {
      ...emptyEmailFields(),
      originLocode: "VNHPH",
      destinationLocode: "DEHAM",
      quantity: "2",
      cargoWeightKg: "18500",
      cargoWeightBasis: "PER_CONTAINER" as const,
      isHazardous: "YES" as const,
      imoClass: "4.2",
    },
    confirmations: {
      originLocode: true,
      quantity: true,
      cargoWeightKg: true,
      isHazardous: true,
      imoClass: true,
    },
  };
  const next = {
    ...previous,
    confirmations: {
      ...previous.confirmations,
      destinationLocode: true,
      originLocode: false,
    },
  };
  const draft = confirmationsForDraft(previous, next);
  assert.equal(draft.destinationLocode, false);
  assert.equal(draft.quantity, true);
  assert.equal(draft.originLocode, false);
  assert.equal(
    confirmationsForDraft(previous, {
      ...next,
      extracted: { ...next.extracted, quantity: "3" },
    }).quantity,
    false,
  );
  assert.equal(
    confirmationsForDraft(previous, {
      ...next,
      extracted: { ...next.extracted, cargoWeightBasis: "TOTAL" },
    }).cargoWeightKg,
    false,
  );
  assert.equal(
    confirmationsForDraft(previous, {
      ...next,
      extracted: { ...next.extracted, imoClass: "3" },
    }).isHazardous,
    false,
  );
  for (const changed of [
    { ...next, emailBody: "changed" },
    { ...next, customerId: "other" },
  ])
    assert.ok(
      Object.values(confirmationsForDraft(previous, changed)).every((v) => !v),
    );
  assert.ok(
    Object.values(confirmationsForDraft(undefined, next)).every((v) => !v),
  );
});
test("supported source roles remain usable across languages and departure windows", () => {
  for (const email of [
    "POL: VNHPH, POD: DEHAM\nCargo ready 2028-04-16\nETD from 2028-04-17 to 2028-04-20\nETA by 2028-05-20",
    "Từ Hải Phòng đi Hamburg.\nHàng sẵn sàng ngày 16 tháng 4 năm 2028\nkhởi hành từ 2028-04-17 đến 2028-04-20\nđến trước 2028-05-20",
    "从海防到汉堡\n货好日期：2028年4月16日\nETD: 2028-04-17 至 2028-04-20\n最晚到港：2028年5月20日",
  ]) {
    const { extracted: e } = analyzeCustomEmailText(email);
    assert.equal(e.originLocode, "VNHPH", email);
    assert.equal(e.destinationLocode, "DEHAM", email);
    assert.equal(e.cargoReadyDate, "2028-04-16", email);
    assert.equal(e.etdFrom, "2028-04-17", email);
    assert.equal(e.etdTo, "2028-04-20", email);
    assert.equal(e.latestEta, "2028-05-20", email);
  }
});
