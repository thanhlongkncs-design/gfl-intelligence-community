import { z } from "zod";
import { createHash } from "node:crypto";
import { EMAIL_REQUIREMENT_FIELDS } from "../shared/types.ts";
import { confirmationKeys } from "../shared/operations.ts";
import {
  PORT_INPUT_MAX_LENGTH,
  describeRouteProblem,
  isWellFormedUnlocode,
  normalizeUnlocode,
} from "../shared/ports.ts";

const text = (max = 300) => z.string().max(max);
const LOCODE_MESSAGE = "Mã cảng phải là UN/LOCODE 5 ký tự (vd. VNHPH).";
const normalizedLocode = z
  .string()
  .max(PORT_INPUT_MAX_LENGTH)
  .transform(normalizeUnlocode);
/**
 * Backend port rule shared by RFQ, shipment, monitoring and carrier search
 * (see shared/ports.ts): normalized, well-formed UN/LOCODE; directory
 * membership is not required.
 */
export const unlocodeSchema = normalizedLocode.refine(
  isWellFormedUnlocode,
  LOCODE_MESSAGE,
);
/** RFQ drafts may leave a port empty until staff fill it in. */
export const optionalUnlocodeSchema = normalizedLocode.refine(
  (v) => v === "" || isWellFormedUnlocode(v),
  LOCODE_MESSAGE,
);
/** Refinement for objects carrying polCode/podCode: an identical POL/POD is not a route. */
export const distinctRoute: [
  (v: { polCode: string; podCode: string }) => boolean,
  { message: string; path: string[] },
] = [
  (v) => !describeRouteProblem(v.polCode, v.podCode),
  { message: "Cảng đi và cảng đến không được trùng nhau.", path: ["podCode"] },
];
export const dataKindSchema = z.enum(["TEST", "LIVE"]);
export const customerInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    notes: text(4000).default(""),
  })
  .strict();
export const contactInput = z
  .object({
    name: z.string().trim().min(1).max(200),
    email: z.union([z.literal(""), z.email().max(254)]).default(""),
  })
  .strict();
export const emailAnalysisSchema = z
  .object({
    sources: z.array(z.object({id:z.uuid(),name:text(200),sha256:z.string().regex(/^[a-f0-9]{64}$/),mime:z.enum(["image/png","image/jpeg","image/webp","application/pdf"]),text:text(6000),pages:z.number().int().min(1).max(12).optional()}).strict()).max(4).optional(),
    version: z.literal(1),
    provider: z.enum(["gemini", "openai", "anthropic", "deterministic"]),
    fallback: z.boolean().optional(),
    model: text(120),
    analyzedAt: z.iso.datetime(),
    sourceHash: z.string().regex(/^[a-f0-9]{64}$/),
    evidence: z
      .array(
        z
          .object({
            field: z.enum(EMAIL_REQUIREMENT_FIELDS),
            value: text(2000),
            quote: z.string().min(1).max(500),
            certainty: z.enum(["EXPLICIT", "INFERRED", "UNCERTAIN"]),
          })
          .strict(),
      )
      .max(32),
    warnings: z.array(text(400)).max(24),
  })
  .strict();

export const extractedSchema = z
  .object({
    customerName: text(),
    originRaw: text(),
    originLocode: optionalUnlocodeSchema,
    destinationRaw: text(),
    destinationLocode: optionalUnlocodeSchema,
    equipment: text(80),
    quantity: text(80),
    cargoWeightKg: text(80).optional(),
    cargoWeightBasis: z
      .enum(["PER_CONTAINER", "TOTAL", "UNSPECIFIED", ""])
      .optional(),
    isHazardous: z.enum(["YES", "NO", ""]).optional(),
    imoClass: text(20).optional(),
    unNumber: text(20).optional(),
    analysis: emailAnalysisSchema.optional(),
    commodity: text(2000),
    cargoReadyDate: text(80),
    etdFrom: text(80),
    etdTo: text(80),
    latestEta: text(80),
    maxTransshipments: text(80),
    priority: text(80),
    serviceMode: text(80),
  })
  .strict();
export const confirmationsSchema = z.partialRecord(
  z.enum(confirmationKeys),
  z.boolean(),
);
export const requestInput = z
  .object({
    // Optional: a request can be saved first and assigned to a customer later.
    customerId: z.uuid().nullable().default(null),
    contactId: z.uuid().nullable().default(null),
    subject: z.string().trim().min(1).max(500),
    emailBody: z.string().max(40000),
    attachmentIds: z.array(z.uuid()).max(4).optional(),
    status: z.enum(["UNANALYZED", "ANALYZED", "SAVED"]),
    extracted: extractedSchema,
    confirmations: confirmationsSchema.default({}),
  })
  .strict();

/** Edited source text cannot retain evidence from a different analysis. */
export function retainCurrentEmailEvidence<
  T extends {
    emailBody: string;
    attachmentIds?: string[];
    extracted: { analysis?: z.infer<typeof emailAnalysisSchema> };
  },
>(input: T): T {
  const analysis = input.extracted.analysis;
  if (
    analysis &&
    (analysis.sourceHash !==
      createHash("sha256").update(input.emailBody).digest("hex") ||
      analysis.evidence.some((e) => ![input.emailBody,...(analysis.sources||[]).map(s=>s.text)].some(text=>text.includes(e.quote))) ||
      JSON.stringify([...(input.attachmentIds||[])].sort()) !== JSON.stringify((analysis.sources||[]).map(s=>s.id).sort()))
  )
    delete input.extracted.analysis;
  return input;
}
