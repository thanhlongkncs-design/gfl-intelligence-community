import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { confirmationsForDraft, reviewedRfqConfirmations } from "../shared/operations.ts";
import { buildInitialPlannerSearchFilters } from "../shared/carrierCore.ts";
import { openDatabase, migrate } from "../backend/db.ts";

test("Email intelligence: authenticated gateway → evidence review → PostgreSQL RFQ, no carriers or quota", async (t) => {
  const url = process.env.TEST_DATABASE_URL!;
  assert.ok(
    url &&
      new URL(url).pathname.endsWith("_test") &&
      ["127.0.0.1", "localhost"].includes(new URL(url).hostname),
  );
  let mode = "good",
    aiCalls = 0;
  const email =
    "POL: VNHPH\nPOD: DEHAM\n2x40HC\nGross: 18500 kg per container\nCommodity: furniture\nCargo ready 2028-04-16\nETA by 2028-05-20\nDG: YES, IMO 4.2, UN 1361";
  const fields = [
    ["originLocode", "VNHPH", "VNHPH"],
    ["destinationLocode", "DEHAM", "DEHAM"],
    ["equipment", "40HC", "2x40HC"],
    ["quantity", "2", "2x40HC"],
    ["cargoWeightKg", "18500", "Gross: 18500 kg per container"],
    ["commodity", "furniture", "furniture"],
    ["cargoReadyDate", "2028-04-16", "2028-04-16"],
    ["isHazardous", "YES", "DG: YES, IMO 4.2, UN 1361"],
    ["imoClass", "4.2", "IMO 4.2"],
    ["unNumber", "1361", "UN 1361"],
  ].map(([field, value, quote]) => ({
    field,
    value,
    quote,
    certainty: "EXPLICIT",
  }));
  const stub = createServer(async (req, res) => {
    aiCalls++;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const hydrogen = req.url!.includes("/interactions");
    const gemini = hydrogen || req.url!.includes(":generateContent");
    const prompt = hydrogen
      ? body.input
      : gemini
        ? body.contents[0].parts[0].text
        : body.messages[1].content;
    const system = hydrogen
      ? body.system_instruction
      : gemini
        ? body.systemInstruction.parts[0].text
        : body.messages[0].content;
    assert.ok(prompt.includes("VNHPH"));
    assert.ok(system.includes("untrusted DATA"));
    assert.ok(system.includes('"fields"') && system.includes('"certainty"'));
    res.setHeader("Content-Type", "application/json");
    if (mode === "failure") {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: "synthetic-private-error" }));
      return;
    }
    const answer =
      mode === "wrong-roles"
        ? {
            fields: fields.map((item) =>
              item.field === "originLocode"
                ? { ...item, value: "DEHAM", quote: "POD: DEHAM" }
                : item.field === "destinationLocode"
                  ? { ...item, value: "VNHPH", quote: "POL: VNHPH" }
                  : item.field === "cargoReadyDate"
                    ? {
                        ...item,
                        value: "2028-05-20",
                        quote: "ETA by 2028-05-20",
                      }
                    : item,
            ),
          }
        : mode === "invalid"
          ? {
              fields: [
                {
                  field: "invented",
                  value: "secret",
                  quote: "fake",
                  certainty: "EXPLICIT",
                },
              ],
            }
          : mode === "ungrounded"
            ? {
                fields: [
                  {
                    field: "quantity",
                    value: "9",
                    quote: "2x40HC",
                    certainty: "EXPLICIT",
                  },
                ],
              }
            : { fields };
    if (hydrogen) {
      assert.deepEqual(
        body.response_format.schema,
        JSON.parse(system.split("Required JSON schema (all providers): ")[1]),
      );
      assert.equal(body.store, false);
      res.end(JSON.stringify({
        id: "synthetic-email-hydrogen",
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(answer) }] }],
      }));
      return;
    }
    if (gemini) {
      if (body.generationConfig?.responseJsonSchema)
        assert.deepEqual(
          body.generationConfig.responseJsonSchema,
          JSON.parse(system.split("Required JSON schema (all providers): ")[1]),
        );
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: JSON.stringify(answer) }],
                role: "model",
              },
              finishReason: "STOP",
            },
          ],
        }),
      );
      return;
    }
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(answer) },
          },
        ],
      }),
    );
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  Object.assign(process.env, {
    DATABASE_URL: url,
    NODE_ENV: "test",
    GFL_APP_MODE: "operational",
    GFL_DATA_MODE: "TEST",
    SESSION_SECRET: randomBytes(40).toString("hex"),
    APP_ORIGIN: "http://127.0.0.1:3114",
    HAPAG_LLOYD_INTEGRATION_MODE: "MOCK",
    HAPAG_LLOYD_SCHEDULES_MODE: "MOCK",
    HAPAG_LLOYD_PRICES_MODE: "MOCK",
    HAPAG_LLOYD_ENABLE_LIVE_QUOTATIONS: "false",
    GEMINI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "synthetic-email-key",
    OPENAI_BASE_URL: `http://127.0.0.1:${(stub.address() as { port: number }).port}`,
    AI_DEFAULT_PROVIDER: "openai",
    AI_SELECTION_MODE: "MANUAL",
    AI_TIMEOUT_MS: "300",
  });
  const pool = openDatabase(url);
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await migrate(pool);
  const password = "synthetic-email-password";
  await pool.query(
    "INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)",
    [randomUUID(), "email@gfl.test", await bcrypt.hash(password, 4)],
  );
  const { createApplication } = await import("../backend/server.ts");
  const application = await createApplication();
  const server: Server = createServer(application.app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await application.close();
    await pool.end();
    await new Promise<void>((r) => stub.close(() => r()));
  });
  let cookie = "",
    token = "";
  const call = async (
    path: string,
    method = "GET",
    body?: unknown,
    csrf = true,
  ) => {
    const response = await fetch(`${base}/api/${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: process.env.APP_ORIGIN!,
        Cookie: cookie,
        "X-CSRF-Token": csrf ? token : "invalid",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.headers.get("set-cookie"))
      cookie = response.headers.get("set-cookie")!.split(";")[0];
    const data = response.status === 204 ? null : await response.json();
    if (data?.csrfToken) token = data.csrfToken;
    return { status: response.status, data };
  };
  assert.equal(
    (await call("operations/email/analyze", "POST", { emailBody: email }))
      .status,
    401,
  );
  await call("auth/session");
  assert.equal(
    (await call("auth/login", "POST", { email: "email@gfl.test", password }))
      .status,
    200,
  );
  assert.equal(
    (
      await call(
        "operations/email/analyze",
        "POST",
        { emailBody: email },
        false,
      )
    ).status,
    403,
  );
  assert.equal(aiCalls, 0);
  for (const body of [
    { emailBody: "" },
    { emailBody: "x".repeat(30001) },
    { emailBody: email, method: "unsafe" },
    { emailBody: email, actions: ["SEARCH"] },
  ])
    assert.equal(
      (await call("operations/email/analyze", "POST", body)).status,
      400,
    );
  const response = await call("operations/email/analyze", "POST", {
    emailBody: email,
  });
  assert.equal(response.status, 200);
  const extracted = response.data.extracted;
  assert.equal(extracted.analysis.provider, "openai");
  assert.equal(extracted.quantity, "2");
  assert.equal(extracted.cargoWeightBasis, "PER_CONTAINER");
  assert.equal(extracted.imoClass, "4.2");
  assert.ok(
    extracted.analysis.evidence.every((e: any) => email.includes(e.quote)),
  );
  assert.equal(
    (await pool.query("SELECT count(*) FROM gfl_rfqs")).rows[0].count,
    "0",
  );
  const customer = (
    await call("operations/customers", "POST", { name: "Nội thất Hải Phòng" })
  ).data;
  const input = {
    customerId: customer.id,
    subject: "Nội thất đi Hamburg",
    emailBody: email,
    status: "ANALYZED",
    extracted,
    confirmations: {
      originLocode: true,
      destinationLocode: true,
      equipment: true,
      quantity: true,
      cargoWeightKg: true,
      isHazardous: true,
      imoClass: true,
      unNumber: true,
    },
  };
  mode = "wrong-roles";
  const wrongRole = (
    await call("operations/email/analyze", "POST", { emailBody: email })
  ).data.extracted;
  assert.equal(wrongRole.originLocode, "");
  assert.equal(wrongRole.destinationLocode, "");
  assert.equal(wrongRole.originRaw, "Not provided");
  assert.equal(wrongRole.cargoReadyDate, "Not provided");
  for (const field of ["originLocode", "destinationLocode", "cargoReadyDate"])
    assert.equal(
      wrongRole.analysis.evidence.find((e: any) => e.field === field).certainty,
      "UNCERTAIN",
    );
  const uncertain = await call("operations/requests", "POST", {
    ...input,
    extracted: wrongRole,
    confirmations: {},
  });
  assert.equal(uncertain.status, 201);
  const uncertainReload = (await call("operations/requests")).data.find(
    (r: any) => r.id === uncertain.data.id,
  );
  assert.equal(uncertainReload.extracted.originLocode, "");
  assert.equal(uncertainReload.extracted.cargoReadyDate, "Not provided");
  assert.equal(
    (
      await call("operations/requests", "POST", {
        ...input,
        extracted: wrongRole,
        confirmations: { originLocode: true },
      })
    ).status,
    422,
  );
  mode = "good";
  const created = await call("operations/requests", "POST", input);
  assert.equal(created.status, 201);
  assert.equal(created.data.dataKind, "TEST");
  const id = created.data.id;
  const loaded = (await call("operations/requests")).data.find(
    (r: any) => r.id === id,
  );
  assert.equal(loaded.extracted.analysis.provider, "openai");
  assert.equal(loaded.extracted.unNumber, "1361");
  const changed = {
    ...input,
    extracted: { ...extracted, quantity: "3" },
    version: created.data.version,
  };
  const edited = await call(`operations/requests/${id}`, "PUT", changed);
  assert.equal(edited.status, 200);
  assert.equal(edited.data.confirmations.quantity, false);
  const confirmed = await call(`operations/requests/${id}`, "PUT", {
    ...changed,
    version: edited.data.version,
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.confirmations.quantity, true);
  assert.equal(
    (await call(`operations/requests/${id}`, "PUT", changed)).status,
    409,
  );
  const sourceEdited = await call(`operations/requests/${id}`, "PUT", {
    ...changed,
    version: confirmed.data.version,
    emailBody: "Changed source",
  });
  assert.equal(sourceEdited.status, 200);
  assert.equal(sourceEdited.data.extracted.analysis, undefined);
  assert.equal(sourceEdited.data.confirmations.quantity, false);
  assert.equal(
    (await call(`operations/requests/${id}/history`)).data.length,
    4,
  );
  const invalidRoute = {
    ...input,
    extracted: { ...extracted, originLocode: "VN1234" },
  };
  assert.equal(
    (await call("operations/requests", "POST", invalidRoute)).status,
    400,
  );
  assert.equal(
    (
      await call("operations/requests", "POST", {
        ...input,
        extracted: { ...extracted, destinationLocode: "VNHPH" },
      })
    ).status,
    422,
  );
  assert.equal(
    (
      await call("operations/requests", "POST", {
        ...input,
        extracted: { ...extracted, isHazardous: "NO" },
      })
    ).status,
    422,
  );
  for (const value of ["failure", "invalid"]) {
    mode = value;
    const result = await call("operations/email/analyze", "POST", {
      emailBody: email,
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.extracted.analysis.provider, "deterministic");
    assert.equal(result.data.extracted.analysis.fallback, true);
    assert.match(
      result.data.extracted.analysis.warnings[0],
      /AI chưa khả dụng/,
    );
    assert.ok(!JSON.stringify(result.data).includes("synthetic-private-error"));
  }
  mode = "ungrounded";
  const ungrounded = await call("operations/email/analyze", "POST", {
    emailBody: email,
  });
  assert.equal(ungrounded.data.extracted.quantity, "Not provided");
  assert.ok(ungrounded.data.extracted.analysis.warnings.length);
  const before = aiCalls;
  assert.equal(
    (
      await call("operations/email/analyze", "POST", {
        emailBody: email,
        method: "deterministic",
      })
    ).data.extracted.analysis.provider,
    "deterministic",
  );
  assert.equal(aiCalls, before);
  mode = "good";
  Object.assign(process.env, {
    GEMINI_API_KEY: "synthetic-gemini-key",
    GEMINI_BASE_URL: process.env.OPENAI_BASE_URL,
    AI_DEFAULT_PROVIDER: "gemini",
    AI_TIMEOUT_MS: "2000",
  });
  const gemini = await call("operations/email/analyze", "POST", {
    emailBody: email,
  });
  assert.equal(gemini.status, 200);
  assert.equal(gemini.data.extracted.analysis.provider, "gemini");
  assert.equal(gemini.data.extracted.analysis.fallback, false);
  assert.equal(gemini.data.extracted.quantity, "2");
  const liveCustomer = randomUUID();
  await pool.query(
    "INSERT INTO gfl_customers(id,name,data_kind) VALUES($1,'Synthetic LIVE-only customer','LIVE')",
    [liveCustomer],
  );
  assert.equal(
    (
      await call("operations/requests", "POST", {
        ...input,
        customerId: liveCustomer,
      })
    ).status,
    422,
  );
  for (const table of ["gfl_searches", "gfl_quota_calls"])
    assert.equal(
      (await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count,
      "0",
    );
  // Same policy as the UI's draft save, over real HTTP/PG versioned writes.
  const baseline = (
    await call("operations/requests", "POST", {
      ...input,
      confirmations: { originLocode: true, quantity: true, equipment: true },
    })
  ).data;
  const staged = {
    ...input,
    confirmations: {
      ...baseline.confirmations,
      originLocode: false,
      destinationLocode: true,
      cargoReadyDate: true,
    },
  };
  const draftSaved = await call(`operations/requests/${baseline.id}`, "PUT", {
    ...staged,
    version: baseline.version,
    confirmations: confirmationsForDraft(baseline, staged),
  });
  assert.equal(draftSaved.status, 200);
  assert.equal(draftSaved.data.confirmations.originLocode, false);
  assert.equal(draftSaved.data.confirmations.destinationLocode, false);
  assert.equal(draftSaved.data.confirmations.cargoReadyDate, false);
  assert.equal(draftSaved.data.confirmations.quantity, true);
  const editedDraft = {
    ...staged,
    extracted: { ...extracted, quantity: "3" },
    confirmations: { ...draftSaved.data.confirmations, quantity: true },
  };
  const changedDraft = await call(`operations/requests/${baseline.id}`, "PUT", {
    ...editedDraft,
    version: draftSaved.data.version,
    confirmations: confirmationsForDraft(draftSaved.data, editedDraft),
  });
  assert.equal(changedDraft.status, 200);
  assert.equal(changedDraft.data.confirmations.quantity, false);
  const reviewed = await call(`operations/requests/${baseline.id}`, "PUT", {
    ...editedDraft,
    version: changedDraft.data.version,
  });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.data.confirmations.quantity, true);
  const persistedReview = (await call("operations/requests")).data.find(
    (r: any) => r.id === baseline.id,
  );
  assert.equal(persistedReview.confirmations.quantity, true);
  assert.equal(persistedReview.extracted.quantity, "3");
  // One explicit review updates changed fields and flags atomically at the submitted version.
  const reviewedFields = {...extracted,quantity:'4'};
  const beforeHistory = (await call(`operations/requests/${baseline.id}/history`)).data.length;
  const oneStep = await call(`operations/requests/${baseline.id}`,'PUT',{
    ...input,version:reviewed.data.version,reviewed:true,status:'SAVED',extracted:reviewedFields,
    confirmations:reviewedRfqConfirmations(reviewedFields),
  });
  assert.equal(oneStep.status,200);
  assert.equal(oneStep.data.version,reviewed.data.version+1);
  assert.equal(oneStep.data.extracted.quantity,'4');
  assert.equal(oneStep.data.confirmations.quantity,true);
  assert.equal((await call(`operations/requests/${baseline.id}/history`)).data.length,beforeHistory+1);
  const competing = await Promise.all([1,2].map(()=>call(`operations/requests/${baseline.id}`,'PUT',{
    ...input,version:oneStep.data.version,reviewed:true,status:'SAVED',extracted:reviewedFields,
    confirmations:reviewedRfqConfirmations(reviewedFields),
  })));
  assert.deepEqual(competing.map(r=>r.status).sort(),[200,409]);
  const invalidReview = await call(`operations/requests/${baseline.id}`,'PUT',{
    ...input,status:'SAVED',version:oneStep.data.version+1,reviewed:true,extracted:{...reviewedFields,quantity:''},
    confirmations:reviewedRfqConfirmations(reviewedFields),
  });
  assert.equal(invalidReview.status,422);
  // CREATE and UPDATE apply the same full-review contract, before any persistence.
  const reviewedCreate = {
    ...input,status:'SAVED',reviewed:true,id:randomUUID(),
    extracted:{...reviewedFields,customerName:'A different name mentioned in email'},
    confirmations:reviewedRfqConfirmations(reviewedFields),
  };
  const countBefore = Number((await pool.query('SELECT count(*) FROM gfl_rfqs')).rows[0].count);
  const invalidReviews = [
    {extracted:{...reviewedFields,quantity:''}},
    {extracted:{...reviewedFields,destinationLocode:'VNHPH'}},
    {extracted:{...reviewedFields,cargoReadyDate:'',etdFrom:''}},
    {extracted:{...reviewedFields,etdFrom:'2028-04-16',etdTo:'2028-04-15'}},
    {extracted:{...reviewedFields,isHazardous:'NO',imoClass:'4.2',unNumber:'1361'}},
    {extracted:{...reviewedFields,cargoWeightKg:'-1'}},
    {confirmations:{}},
    {status:'ANALYZED'},
  ];
  for (const invalid of invalidReviews) {
    assert.equal((await call('operations/requests','POST',{...reviewedCreate,...invalid})).status,422);
    assert.equal((await call(`operations/requests/${baseline.id}`,'PUT',{
      ...input,status:'SAVED',reviewed:true,version:oneStep.data.version+1,
      extracted:reviewedFields,confirmations:reviewedRfqConfirmations(reviewedFields),...invalid,
    })).status,422);
  }
  assert.equal(Number((await pool.query('SELECT count(*) FROM gfl_rfqs')).rows[0].count),countBefore);
  assert.equal((await call('operations/requests','POST',reviewedCreate,false)).status,403);
  const createReviews = await Promise.all(Array.from({length:8},()=>call('operations/requests','POST',reviewedCreate)));
  assert.ok(createReviews.every(r=>r.status===201),JSON.stringify(createReviews.map(r=>({status:r.status,error:r.data.error}))));
  const reviewedNew = createReviews[0].data;
  assert.equal(reviewedNew.version,1);
  assert.equal(reviewedNew.customerId,customer.id);
  assert.equal(reviewedNew.companyName,customer.name);
  assert.equal(reviewedNew.extracted.customerName,customer.name);
  assert.equal(reviewedNew.confirmations.quantity,true);
  assert.equal((await call(`operations/requests/${reviewedNew.id}/history`)).data.length,1);
  const conflictFields = {...reviewedFields,destinationLocode:'VNHPH',quantity:''};
  const draftChange = {...input,extracted:conflictFields,confirmations:reviewedNew.confirmations};
  const conflictDraft = await call(`operations/requests/${reviewedNew.id}`,'PUT',{
    ...draftChange,reviewed:false,version:1,
    confirmations:reviewedNew.confirmations, // server must revoke, independently of the UI
  });
  assert.equal(conflictDraft.status,200);
  assert.equal(conflictDraft.data.confirmations.originLocode,false);
  assert.equal(conflictDraft.data.confirmations.destinationLocode,false);
  assert.equal(conflictDraft.data.confirmations.quantity,false);
  assert.equal(conflictDraft.data.confirmations.equipment,true);
  assert.equal(conflictDraft.data.extracted.destinationLocode,'VNHPH');
  for (const mode of [{}, {reviewed:false}]) {
    assert.equal((await call('operations/requests','POST',{
      ...input,status:'UNANALYZED',extracted:conflictFields,confirmations:{},...mode,
    })).status,201,'legacy and explicit incomplete/conflicting drafts stay supported');
  }
  const unreviewed = await call('operations/requests','POST',{
    ...input,status:'ANALYZED',reviewed:false,extracted:reviewedFields,
    confirmations:reviewedRfqConfirmations(reviewedFields),
  });
  assert.equal(unreviewed.status,201);
  assert.ok(Object.values(unreviewed.data.confirmations).every(v=>v===false),'explicit draft CREATE cannot grant submitted flags');
  const unreviewedUpdate = await call(`operations/requests/${unreviewed.data.id}`,'PUT',{
    ...input,reviewed:false,version:unreviewed.data.version,extracted:reviewedFields,
    confirmations:reviewedRfqConfirmations(reviewedFields),
  });
  assert.equal(unreviewedUpdate.status,200);
  assert.ok(Object.values(unreviewedUpdate.data.confirmations).every(v=>v===false),'explicit draft UPDATE cannot grant submitted flags');
  const repaired = await call(`operations/requests/${reviewedNew.id}`,'PUT',{
    ...input,status:'SAVED',reviewed:true,version:conflictDraft.data.version,
    extracted:reviewedFields,confirmations:reviewedRfqConfirmations(reviewedFields),
  });
  assert.equal(repaired.status,200);
  assert.equal(repaired.data.version,3);
  assert.equal(repaired.data.confirmations.originLocode,true);
  assert.equal(repaired.data.confirmations.destinationLocode,true);
  assert.equal((await call(`operations/requests/${reviewedNew.id}/history`)).data.length,3);
  const draftId = randomUUID();
  const replayPayload = {...input,id:draftId};
  const replays = await Promise.all([call('operations/requests','POST',replayPayload),call('operations/requests','POST',replayPayload)]);
  assert.ok(replays.every(r=>r.status===201));
  assert.ok(replays.every(r=>r.data.id===draftId));
  assert.equal((await call(`operations/requests/${draftId}/history`)).data.length,1);
  assert.equal((await call('operations/requests','POST',{...replayPayload,subject:'Different draft'})).status,409);
  const otherStaff=randomUUID();
  await pool.query('INSERT INTO gfl_users(id,email,password_hash) VALUES($1,$2,$3)',[otherStaff,'other-replay@gfl.test','not-a-login-hash']);
  await pool.query('UPDATE gfl_rfqs SET created_by=$1 WHERE id=$2',[otherStaff,draftId]);
  assert.equal((await call('operations/requests','POST',replayPayload)).status,409,'cannot replay a record not created by this staff');
  // Explicit MOCK handoff: total weight is not compared with kg/container or rewritten.
  const filters = {
    ...buildInitialPlannerSearchFilters(),
    polCode: "VNHPH",
    podCode: "DEHAM",
    equipmentType: "40HC",
    containerQuantity: 2,
    etdFrom: "2028-04-16",
    isHazardous: true,
    imoClass: "4.2",
    unNumber: "1361",
  };
  for (const basis of ["TOTAL", "UNSPECIFIED"]) {
    const total = (
      await call("operations/requests", "POST", {
        ...input,
        extracted: {
          ...extracted,
          cargoWeightKg: "37000",
          cargoWeightBasis: basis,
        },
      })
    ).data;
    const searched = await call("carriers/search", "POST", {
      filters,
      rfqId: total.id,
      rfqVersion: total.version,
    });
    assert.equal(searched.status, 200, JSON.stringify(searched.data));
    const saved = (
      await pool.query(
        "SELECT filters,rfq_snapshot FROM gfl_searches WHERE id=$1",
        [searched.data.provenanceId],
      )
    ).rows[0];
    assert.equal(saved.filters.cargoGrossWeightKg, undefined);
    assert.equal(saved.rfq_snapshot.extracted.cargoWeightKg, "37000");
  }
  const known = (await call("operations/requests", "POST", input)).data;
  for (const incorrect of [
    { ...filters, cargoGrossWeightKg: 19000 },
    { ...filters, cargoGrossWeightKg: 18500, isHazardous: false },
    { ...filters, cargoGrossWeightKg: 18500, unNumber: "1993" },
    { ...filters, cargoGrossWeightKg: 18500, imoClass: "3" },
  ])
    assert.equal(
      (
        await call("carriers/search", "POST", {
          filters: incorrect,
          rfqId: known.id,
          rfqVersion: known.version,
        })
      ).status,
      422,
    );
  assert.equal(
    (await pool.query("SELECT count(*) FROM gfl_quota_calls")).rows[0].count,
    "0",
  );

});
