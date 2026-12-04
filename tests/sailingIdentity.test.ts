import test from "node:test";
import assert from "node:assert/strict";
import { identifySailing } from "../shared/sailingIdentity.ts";

const call = (voyage: string, etd: string, tz: string | undefined = "UTC+7") =>
  ({ transportCallReference: `${voyage}-${etd}`, unlocode: "VNHPH", locationName: "Hai Phong", carrierImportVoyageNumber: "", carrierExportVoyageNumber: voyage, departureDateTime: etd, departureTimezone: tz, cutOffs: [] }) as any;
const vessel = (name: string, imo: string | undefined, calls: any[], over: Record<string, unknown> = {}) =>
  ({ id: name, carrierCode: "HLCU", sourceMode: "LIVE", carrierServiceCode: "FE3", isDummyVessel: false, vesselName: name, vesselIMONumber: imo, transportCalls: calls, ...over }) as any;
const base: Parameters<typeof identifySailing>[1] = { vesselName: "ALPHA", vesselIMONumber: "9111111", voyage: "100E", polCode: "VNHPH", baselineEtd: "2026-12-01 10:00", baselineEtdTimezone: "UTC+7" };

test("sailing identity: the saved vessel and voyage is the sailing, unchanged", () => {
  const r = identifySailing([vessel("ALPHA", "9111111", [call("100E", "2026-12-20 10:00")])], base);
  // A long delay (no time limit applies to the exact vessel + voyage) is still the same sailing.
  assert.equal(r.status, "IDENTIFIED");
  assert.ok(r.status === "IDENTIFIED" && !r.vesselChanged && !r.voyageChanged);
});

test("sailing identity: a vessel swap or renumbered voyage is a change only on a unique, same-rotation call", () => {
  const swap = identifySailing([vessel("BRAVO", "9222222", [call("100E", "2026-12-01 12:00")])], base);
  assert.ok(swap.status === "IDENTIFIED" && swap.vesselChanged && !swap.voyageChanged);
  const renumbered = identifySailing([vessel("ALPHA", "9111111", [call("101E", "2026-12-01 16:00")])], base);
  assert.ok(renumbered.status === "IDENTIFIED" && !renumbered.vesselChanged && renumbered.voyageChanged);
  // Names only (no IMO anywhere) still tell a swap apart.
  const byName = identifySailing([vessel("BRAVO", undefined, [call("100E", "2026-12-01 12:00")])], { ...base, vesselIMONumber: undefined });
  assert.ok(byName.status === "IDENTIFIED" && byName.vesselChanged);
});

test("sailing identity: ambiguity, another rotation, unassigned vessel, half an IMO and unknown time zones prove nothing", () => {
  const status = (vs: any[], b = base) => identifySailing(vs, b).status;
  assert.equal(status([vessel("BRAVO", "9222222", [call("100E", "2026-12-01 12:00")]), vessel("CHARLIE", "9333333", [call("100E", "2026-12-01 14:00")])]), "AMBIGUOUS");
  assert.equal(status([vessel("BRAVO", "9222222", [call("100E", "2026-12-11 10:00")])]), "NOT_FOUND", "10 days later is another rotation");
  assert.equal(status([vessel("BRAVO", "9222222", [call("999E", "2026-12-01 12:00")])]), "NOT_FOUND", "no shared identity");
  assert.equal(status([vessel("EXAMPLE VOYAGER BI", "9801024", [call("100E", "2026-12-01 12:00")], { isDummyVessel: true })]), "UNVERIFIABLE");
  assert.equal(status([vessel("BRAVO", undefined, [call("100E", "2026-12-01 12:00")])]), "UNVERIFIABLE", "an IMO on one side only: a rename cannot be told from a swap");
  assert.equal(status([vessel("BRAVO", "9222222", [call("100E", "2026-12-01 12:00", "")])]), "NOT_FOUND", "no stated offset: the instant is never guessed");
  assert.equal(status([vessel("BRAVO", "9222222", [call("100E", "2026-12-01 12:00")])], { ...base, baselineEtdTimezone: undefined }), "UNVERIFIABLE");
  // The saved vessel appearing twice on the saved voyage is ambiguous too.
  assert.equal(status([vessel("ALPHA", "9111111", [call("100E", "2026-12-01 10:00"), call("100E", "2026-12-02 10:00")])]), "AMBIGUOUS");
});
