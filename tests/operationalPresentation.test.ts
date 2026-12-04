import test from "node:test";
import assert from "node:assert/strict";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import {
  buildOperationalPresentation,
  formatOperationalPresentation,
  businessText,
  monitoringCounts,
  operationalLabel,
  operationalSourceLabel,
  operationalContextKey,
  operationalContextMatches,
  hasUnitemizedRate,
  answerOperationalQuestion,
  conversationalOperationalReply,
} from "../shared/operationalPresentation.ts";

test('conversation identity retains every saved source selector and ignores object property order', () => {
  const refs = { customerId: 'customer', rfqId: 'rfq', rfqVersion: 2, searchId: 'search',
    quoteRevisionId: 'revision', shipmentId: 'shipment', monitorId: 'monitor', observationId: 'observation', alertId: 'alert' };
  const key = operationalContextKey(refs);
  assert.equal(operationalContextKey(Object.fromEntries(Object.entries(refs).reverse())), key);
  assert.equal(operationalContextKey({ searchId: 'search' }), operationalContextKey({ searchId: 'search', shipmentId: undefined }));
  for (const field of Object.keys(refs)) {
    assert.notEqual(operationalContextKey({ ...refs, [field]: field === 'rfqVersion' ? 3 : 'other' }), key, field);
    assert.notEqual(operationalContextKey({ ...refs, [field]: undefined }), key, field);
  }
});

test("GFL AI reuses server-enriched record context without crossing sources or versions", () => {
  const rfq = { rfqId: "rfq", rfqVersion: 2, customerId: "customer" };
  const quote = { ...rfq, quoteRevisionId: "rev", searchId: "snapshot" };
  const monitor = { ...quote, shipmentId: "shipment", monitorId: "monitor", observationId: "obs" };
  assert.equal(operationalContextMatches({ rfqId: "rfq", rfqVersion: 2 }, rfq), true);
  assert.equal(operationalContextMatches({ quoteRevisionId: "rev" }, quote), true);
  assert.equal(operationalContextMatches({ observationId: "obs" }, monitor), true);
  assert.equal(operationalContextMatches({ rfqId: "rfq", rfqVersion: 3 }, rfq), false);
  assert.equal(operationalContextMatches({ quoteRevisionId: "rev" }, { ...quote, quoteRevisionId: "other" }), false);
  assert.equal(operationalContextMatches({ rfqId: "rfq" }, quote), false);
  assert.equal(operationalContextMatches({ monitorId: "monitor" }, monitor), false);
  assert.equal(operationalContextMatches({ searchId: "snapshot", customerId: "other" }, quote), false);
  assert.equal(operationalContextMatches({}, rfq), false);
  assert.equal(operationalContextMatches({}, {}), true);
});

test("business summary preserves the observed 72-hour ETA change without inferred delivery or charges", () => {
  const input = {
    dataKind: "TEST",
    customerName: "Synthetic Trade Partner 05 Ltd",
    shipment: {
      reference: "TEST · ETA review",
      status: "BOOKED",
      pol_code: "VNSGN",
      pod_code: "SGSIN",
    },
    monitor: {
      state: "ACTIVE",
      source: "SAVED_EVIDENCE",
      baseline: { baselineEta: "2026-12-10 10:00" },
    },
    observation: {
      source_mode: "MOCK",
      baseline: { baselineEta: "2026-11-29 10:00" },
      result: {
        status: "DELAYED" as const,
        etaShiftHours: 72,
        newEta: "2026-12-02 10:00",
      },
    },
    alert: { state: "OPEN" },
  };
  const frozen = JSON.stringify(input),
    text = formatOperationalPresentation(buildOperationalPresentation(input));
  assert.match(text, /72 giờ \(3 ngày\)/);
  assert.match(text, /2026-11-29 10:00/);
  assert.doesNotMatch(text, /2026-12-10|DELAYED|SAVED_EVIDENCE|USD|phạt/);
  assert.match(text, /TEST\/MOCK/);
  assert.match(text, /không chứng minh/);
  assert.equal(JSON.stringify(input), frozen);
});

test("missing ETA/quantity and no observation stay unknown", () => {
  const p = buildOperationalPresentation({
    dataKind: "TEST",
    rfq: {
      subject: "TEST · thiếu số lượng",
      extracted: {
        originLocode: "VNHPH",
        destinationLocode: "DEHAM",
        equipment: "40HC",
      },
    },
  });
  const text = formatOperationalPresentation(p);
  assert.match(text, /Chưa có số lượng/);
  assert.match(text, /Chưa có kết quả đối chiếu mới/);
  assert.doesNotMatch(text, /1 ×|72|undefined|Ảnh hưởng/);
});

test("technical dumps are suppressed only on the business surface, logistics vocabulary survives", () => {
  for (const value of [
    "Mã: AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
    "00000000-0000-0000-0000-000000000000",
    '{"eta":"x"}',
    "baseline_version 1",
    "quoteRevisionId: x",
    "POST /prices",
    "<p>HTML</p>",
    "SAVED_EVIDENCE",
  ])
    assert.equal(businessText(value, ""), "", value);
  assert.equal(
    businessText("iPhone shipment · Hamburg"),
    "iPhone shipment · Hamburg",
  );
  assert.equal(
    businessText("ETD, ETA, POL, POD, IMO · 2 × 40HC · 2,050 USD"),
    "ETD, ETA, POL, POD, IMO · 2 × 40HC · 2,050 USD",
  );
});

test("quotation presentation keeps source, selling amount and quantity from the pinned revision", () => {
  const text = formatOperationalPresentation(
    buildOperationalPresentation({
      dataKind: "TEST",
      quote: {
        revision: 2,
        issued_at: "2026-11-10",
        calculation: {
          baseUnit: "450.00",
          sellUnit: "475.00",
          quantity: 2,
          total: "950.00",
          currency: "USD",
        },
        evidence: { validUntil: "2026-11-08", sourceMode: "MOCK" },
      },
    }),
  );
  assert.match(
    text,
    /450.00 USD\/cont; giá bán 475.00 USD\/cont × 2 cont = 950.00 USD/,
  );
  assert.match(text, /2026-11-08/);
  assert.match(text, /không xác nhận giá hiện tại/);
});

test("shell counts share workspace eligibility, including reviewed unresolved alerts", () => {
  const monitor = {
    state: "ACTIVE",
    target_kind: "SHIPMENT",
    shipment_status: "IN_TRANSIT",
  };
  const alert = {
    state: "OPEN",
    monitor_state: "ACTIVE",
    target_kind: "SHIPMENT",
    shipment_status: "IN_TRANSIT",
    result: { status: "DELAYED" },
  };
  assert.deepEqual(
    monitoringCounts(
      [
        monitor,
        { ...monitor, state: "PAUSED" },
        { ...monitor, shipment_status: "COMPLETED" },
      ],
      [
        alert,
        { ...alert, state: "REVIEWED" },
        { ...alert, state: "RESOLVED" },
        { ...alert, monitor_state: "CLOSED" },
        { ...alert, shipment_status: "CANCELLED" },
      ],
    ),
    { active: 1, actionable: 2 },
  );
});

test("friendly status/source labels never promote stored LIVE or aggregate rates to confirmed evidence", () => {
  assert.equal(operationalLabel("REVIEWED"), "Đã xem xét");
  assert.match(operationalSourceLabel("LIVE"), /đã lưu/);
  assert.equal(operationalSourceLabel("STAFF_INPUT"), "Nhân viên nhập");
  assert.match(operationalSourceLabel("MIXED"), /từng bản ghi/);
  assert.equal(hasUnitemizedRate({ charges: [] }), false);
  assert.equal(
    hasUnitemizedRate({ charges: [{ code: "SIMULATED_LUMP_SUM" } as any] }),
    true,
  );
});

test("RFQ summaries use the existing quantity parser for saved string fields", () => {
  const text = formatOperationalPresentation(
    buildOperationalPresentation({
      dataKind: "TEST",
      rfq: {
        subject: "TEST · RFQ",
        extracted: { quantity: "2x40HC (2 containers)", equipment: "40HC" },
      },
    }),
  );
  assert.match(text, /2 × 40HC/);
  assert.doesNotMatch(text, /Chưa có số lượng/);
});

test("one alert answers ETA, next checks, drafts and unsupported sends differently without new facts", () => {
  const source = buildOperationalPresentation({
    dataKind: "TEST",
    observation: {
      source_mode: "MOCK",
      baseline: { baselineEta: "2026-11-29 14:00" },
      result: {
        status: "DELAYED",
        etaShiftHours: 72,
        newEta: "2026-12-02 14:00",
      },
    },
    alert: { state: "OPEN" },
  });
  const original = JSON.stringify(source);
  const eta = formatOperationalPresentation(
    answerOperationalQuestion(source, "ETA thay đổi bao nhiêu?"),
  );
  const actions = formatOperationalPresentation(
    answerOperationalQuestion(source, "Cần kiểm tra gì tiếp theo?"),
  );
  const draft = formatOperationalPresentation(
    answerOperationalQuestion(
      source,
      "Soạn bản nháp email cập nhật ETA cho khách",
    ),
  );
  const unsupported = formatOperationalPresentation(
    answerOperationalQuestion(
      source,
      "Gửi email xác nhận đã giao hàng cho khách",
    ),
  );
  assert.match(eta, /72 giờ \(3 ngày\)/);
  assert.doesNotMatch(eta, /Bước tiếp theo/);
  assert.match(actions, /Các bước cần kiểm tra[\s\S]*Đối chiếu lại với hãng/);
  assert.match(draft, /Kính gửi Quý khách[\s\S]*72 giờ/);
  assert.match(draft, /TEST\/MOCK[\s\S]*chưa gửi/);
  assert.match(unsupported, /không gửi email/);
  assert.doesNotMatch(unsupported, /Kính gửi|Đã gửi/);
  assert.match(
    formatOperationalPresentation(
      answerOperationalQuestion(source, "Soạn email cam kết đã giao hàng"),
    ),
    /Chưa thể xác nhận/,
  );
  assert.equal(new Set([eta, actions, draft, unsupported]).size, 4);
  assert.equal(JSON.stringify(source), original);
  const price = formatOperationalPresentation(
    answerOperationalQuestion(source, "Giá bán bao nhiêu?"),
  );
  assert.match(price, /Chưa có giá hoặc phép tính/);
  assert.doesNotMatch(price, /72 giờ/);
  // The concise fallback must answer the same question without consuming or
  // mutating the full evidence projection used by the expandable report.
  const concisePrice = conversationalOperationalReply(answerOperationalQuestion(source, "Giá bán bao nhiêu?"));
  const conciseEta = conversationalOperationalReply(answerOperationalQuestion(source, "ETA thay đổi bao nhiêu?"));
  assert.match(concisePrice, /Chưa có giá hoặc phép tính/);
  assert.doesNotMatch(concisePrice, /72 giờ/);
  assert.match(conciseEta, /72 giờ \(3 ngày\)/);
  assert.match(conciseEta, /ETA mới.*2026-12-02/);
  assert.equal(JSON.stringify(source), original);
  assert.match(formatOperationalPresentation(source), /72 giờ.*|ETA mới/s);

  assert.match(
    formatOperationalPresentation(
      answerOperationalQuestion(source, "Ai sẽ bồi thường chi phí lưu kho?"),
    ),
    /chưa đủ bằng chứng/,
  );
});

test("saved search context distinguishes stored schedules from absent shipment/price details and stale results", () => {
  const search = {
    filters: {
      ...buildInitialPlannerSearchFilters(),
      containerQuantity: undefined,
    },
    schedules: [],
    offerCount: 0,
    recordedAt: "2026-11-10T08:00:00Z",
    current: true,
    sourceMode: "MOCK",
  };
  const text = formatOperationalPresentation(
    buildOperationalPresentation({ dataKind: "TEST", search }),
  );
  assert.match(text, /Tra cứu đã lưu[\s\S]*0 phương án/);
  assert.match(text, /Chưa có số lượng container/);
  assert.match(text, /chưa liên kết yêu cầu\/khách hàng/);
  assert.doesNotMatch(text, /Chưa chọn hồ sơ|undefined|USD/);
  const stale = formatOperationalPresentation(
    buildOperationalPresentation({
      dataKind: "TEST",
      search: { ...search, current: false },
    }),
  );
  assert.match(stale, /không dùng giá cũ làm giá hiện tại/);
  const verified = [
    {
      vessel: "TEST VESSEL",
      rate: {
        productType: "QUICK_QUOTES" as const,
        equipmentType: "40HC",
        unitPrice: 2050,
        totalPrice: 4100,
        quantity: 2,
        currency: "USD",
        comparable: true,
        griRisk: false,
        twinCityChanged: false,
      },
    },
  ];
  const price = formatOperationalPresentation(
    answerOperationalQuestion(
      buildOperationalPresentation({
        dataKind: "TEST",
        search: {
          ...search,
          filters: { ...search.filters, containerQuantity: 2 },
        },
      }),
      "Giá bao nhiêu?",
      verified,
    ),
  );
  assert.match(price, /Giá nguồn 2050 USD\/cont × 2 cont = 4100 USD/);
  const noPrice = formatOperationalPresentation(
    answerOperationalQuestion(
      buildOperationalPresentation({
        dataKind: "TEST",
        search: { ...search, current: false },
      }),
      "Giá bao nhiêu?",
    ),
  );
  assert.doesNotMatch(noPrice, /2050|4100/);
});

test("supported status and pricing questions select existing fields instead of claiming no evidence", () => {
  const source = buildOperationalPresentation({
    dataKind: "TEST",
    customerName: "TEST Partner",
    shipment: {
      reference: "TEST Shipment",
      status: "IN_TRANSIT",
      pol_code: "VNHPH",
      pod_code: "DEHAM",
    },
  });
  const status = formatOperationalPresentation(
    answerOperationalQuestion(source, "Trạng thái lô hàng?"),
  );
  assert.match(status, /Đang vận chuyển \(nhân viên ghi nhận\)/);
  assert.doesNotMatch(status, /chưa đủ căn cứ/);
  const quote = buildOperationalPresentation({
    dataKind: "TEST",
    quote: {
      revision: 1,
      calculation: {
        baseUnit: "450.00",
        sellUnit: "475.00",
        markup: "25.00",
        quantity: 2,
        total: "950.00",
        currency: "USD",
      },
      evidence: { sourceMode: "MOCK", validUntil: "2026-11-08" },
    },
  });
  assert.match(
    formatOperationalPresentation(
      answerOperationalQuestion(quote, "Phần cộng thêm mỗi cont?"),
    ),
    /Cộng thêm 25.00 USD/,
  );
  assert.match(
    formatOperationalPresentation(
      answerOperationalQuestion(quote, "Hạn giá còn hiệu lực không?"),
    ),
    /2026-11-08/,
  );
});

test("Natural customer questions select only server-projected identity and explain absent linkage", () => {
  const linked = buildOperationalPresentation({
    dataKind: "TEST",
    customerName: "TEST Linked Partner",
    rfq: { subject: "TEST RFQ", extracted: {} },
  });
  for (const query of [
    "Khách hàng này là ai?",
    "Ai là khách hàng của yêu cầu này?",
    "Tên khách hàng",
    "Who is the customer?",
  ]) {
    const text = formatOperationalPresentation(
      answerOperationalQuestion(linked, query),
    );
    assert.match(text, /Khách hàng: TEST Linked Partner/);
    assert.doesNotMatch(text, /Chưa có liên kết|chưa đủ căn cứ/);
  }
  const unlinked = formatOperationalPresentation(
    answerOperationalQuestion(
      buildOperationalPresentation({ dataKind: "TEST" }),
      "Khách hàng này là ai?",
    ),
  );
  assert.match(unlinked, /Chưa có liên kết khách hàng/);
  assert.doesNotMatch(unlinked, /TEST Linked Partner/);
});

test("Customer drafts honor English and Vietnamese from stored ETA facts without query-supplied promises", () => {
  const input = {
    dataKind: "TEST",
    customerName: "TEST Partner",
    observation: {
      source_mode: "MOCK",
      baseline: { baselineEta: "2026-11-29 14:00" },
      result: { etaShiftHours: 72, newEta: "2026-12-02 14:00" },
    },
  };
  const p = buildOperationalPresentation(input),
    before = JSON.stringify(p);
  for (const query of [
    "Soạn email cập nhật ETA cho khách bằng tiếng Anh.",
    "Draft a customer message in English.",
    "Viết email cập nhật ETA bằng tiếng Anh.",
    "Write a customer letter in English.",
    "Please create an email draft in English.",
    "Soạn email tiếng Anh, không dùng tiếng Việt.",
  ]) {
    const answer = answerOperationalQuestion(p, query),
      text = formatOperationalPresentation(answer);
    assert.equal(answer.draftLanguage, "en");
    assert.match(answer.sections[0].items[0], /TEST\/MOCK/);
    assert.match(
      text,
      /Dear TEST Partner team,[\s\S]*72 hours \(3 days\)[\s\S]*2026-12-02 14:00/,
    );
    assert.match(text, /TEST\/MOCK[\s\S]*UNSENT[\s\S]*not sent/);
    assert.match(text, /not confirm delivery/);
    assert.doesNotMatch(text, /Kính gửi|Điểm cần chú ý|Giới hạn nguồn|USD/);

  }
  const vi = formatOperationalPresentation(
    answerOperationalQuestion(p, "Soạn email bằng tiếng Việt."),
  );
  assert.match(
    vi,
    /Kính gửi Quý khách,[\s\S]*72 giờ \(3 ngày\)[\s\S]*CHƯA GỬI/,
  );
  assert.doesNotMatch(vi, /Dear |72 hours/);
  const invented = formatOperationalPresentation(
    answerOperationalQuestion(
      p,
      "Draft an email in English with a price of 99999 USD.",
    ),
  );
  assert.doesNotMatch(invented, /99999|USD/);
  const refused = formatOperationalPresentation(
    answerOperationalQuestion(
      p,
      "Soạn email cam kết đã giao hàng bằng tiếng Anh",
    ),
  );
  assert.match(refused, /Chưa thể xác nhận/);
  assert.doesNotMatch(refused, /Dear |đã gửi/);
  assert.equal(JSON.stringify(p), before);
});

test("Drafts preserve unknown ETA and pinned selling amounts/expiry without leaking markup or inventing linkage", () => {
  const missing = formatOperationalPresentation(
    answerOperationalQuestion(
      buildOperationalPresentation({
        dataKind: "TEST",
        observation: { source_mode: "MOCK", baseline: {}, result: {} },
      }),
      "Draft a message in English",
    ),
  );
  assert.match(missing, /does not provide a supported updated ETA/);
  assert.doesNotMatch(missing, /72|2026|USD/);
  const p = buildOperationalPresentation({
    dataKind: "TEST",
    quote: {
      revision: 1,
      calculation: {
        baseUnit: "450.00",
        sellUnit: "475.00",
        quantity: 2,
        total: "950.00",
        currency: "USD",
        markup: "25.00",
      },
      evidence: { sourceMode: "MOCK", validUntil: "2026-11-08" },
    },
  });
  const text = formatOperationalPresentation(
    answerOperationalQuestion(p, "Draft an email in English"),
  );
  assert.match(
    text,
    /475.00 USD per container[\s\S]*950.00 USD[\s\S]*2026-11-08/,
  );
  assert.doesNotMatch(text, /450.00|25.00|confirmed|guaranteed/);
  assert.match(text, /Dear Customer/);
});


test("conversation summary is concise while preserving plan, actual and unknown scope", () => {
  const p = {
    title: "Tóm tắt", sourceLabel: "Hồ sơ đã lưu", sections: [
      {heading: "Tình hình hiện tại", items: ["Container đã được xếp lên tàu (ACT).", "Chưa xác định vị trí cho toàn lô."]},
      {heading: "Điểm cần chú ý", items: ["Tàu dự kiến đến Jeddah ngày 06/12/2026 (PLN), chưa phải xác nhận đến."]},
      {heading: "Giới hạn nguồn", items: ["Dữ liệu đã lưu không xác nhận LIVE mới.", "Chi tiết nguồn thứ hai."]},
    ],
  };
  const reply = conversationalOperationalReply(p);
  assert.equal(reply.split("\n\n").length, 3);
  assert.match(reply, /ACT.*Chưa xác định/s);
  assert.match(reply, /dự kiến.*PLN.*chưa phải xác nhận/);
  assert.doesNotMatch(reply, /Tình hình hiện tại/);
  assert.match(formatOperationalPresentation(p), /Chi tiết nguồn thứ hai/);
});


test("concise shipment summary retains the destination plan after intermediate milestones", () => {
  const p = {title: "Tóm tắt lô hàng", sourceLabel: "LIVE", sections: [
    {heading: "Tình hình hiện tại", items: ["Chưa xác định vị trí toàn lô."]},
    {heading: "Điểm cần chú ý", items: ["Mốc chặng đầu.", "Container đã xếp lên tàu (ACT).", "Mốc khác.", "Hãng dự kiến tại cảng đích (kế hoạch): Tàu đến cảng tại SAJED ngày 06/12/2026 — không phải ETA toàn lô."]},
    {heading: "Giới hạn nguồn", items: ["Chưa đủ phạm vi container để xác nhận toàn lô."]},
  ]};
  const reply = conversationalOperationalReply(p);
  assert.match(reply, /SAJED.*không phải ETA toàn lô/);
  assert.match(reply, /ACT/);
  assert.match(reply, /Chưa xác định vị trí toàn lô/);
  assert.equal(reply.split("\n\n").length, 3);
});
