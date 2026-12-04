import type { PlannerSearchFilters } from "./types.ts";
import {
  PRICES_ALLOWED_DG_IMO_CLASSES,
  PRICES_MAX_CONTAINER_QUANTITY,
  PRICES_MIN_DEPARTURE_LEAD_DAYS,
} from "./carrierCore.ts";

type CargoKey =
  | "equipmentType"
  | "containerQuantity"
  | "cargoGrossWeightKg"
  | "cargoGrossWeightUnit"
  | "commodityTypeGroup"
  | "isHazardous"
  | "imoClass"
  | "unNumber"
  | "serviceMode"
  | "priority"
  | "maxTransshipments"
  | "carrierFilter"
  | "quoteProductFilter"
  | "maxBudgetPerContainerUsd"
  | "shippersOwnedContainer"
  | "isNonOperatingReefer"
  | "commodityTypeGroupNumber";
type RequiredCargoKey =
  | "equipmentType"
  | "containerQuantity"
  | "cargoGrossWeightKg"
  | "cargoGrossWeightUnit"
  | "commodityTypeGroup"
  | "isHazardous"
  | "serviceMode"
  | "priority"
  | "maxTransshipments";
export type PresetCargo = Pick<
  PlannerSearchFilters,
  Exclude<CargoKey, RequiredCargoKey>
> &
  Required<Pick<PlannerSearchFilters, RequiredCargoKey>>;
export interface PlannerPresetInput {
  name: string;
  isDefault: boolean;
  cargo: PresetCargo;
  departure: { days: number };
}
export interface PlannerPreset extends PlannerPresetInput {
  id: string;
}
const cargoKeys: CargoKey[] = [
  "equipmentType",
  "containerQuantity",
  "cargoGrossWeightKg",
  "cargoGrossWeightUnit",
  "commodityTypeGroup",
  "isHazardous",
  "imoClass",
  "unNumber",
  "serviceMode",
  "priority",
  "maxTransshipments",
  "carrierFilter",
  "quoteProductFilter",
  "maxBudgetPerContainerUsd",
  "shippersOwnedContainer",
  "isNonOperatingReefer",
  "commodityTypeGroupNumber",
];
// Every preset-owned optional field has one neutral value, including sparse legacy rows.
const optionalCargoDefaults = {
  commodityTypeGroupNumber: undefined,
  carrierFilter: "ALL",
  quoteProductFilter: "ALL",
  maxBudgetPerContainerUsd: null,
  shippersOwnedContainer: false,
  isNonOperatingReefer: false,
  imoClass: "",
  unNumber: "",
} satisfies Partial<PresetCargo>;
export class PresetValidationError extends Error {}
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw new PresetValidationError("Mẫu tìm kiếm không hợp lệ.");
  return value as Record<string, unknown>;
}
function requireValue(valid: boolean) {
  if (!valid)
    throw new PresetValidationError(
      "Kiểm tra tên, số lượng, trọng lượng, IMO/UN và ngày khởi hành.",
    );
}
function integer(v: unknown, min: number, max: number) {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}
export function parsePresetCargo(value: unknown): PresetCargo {
  const v = object(value, cargoKeys);
  requireValue(["20GP", "40GP", "40HC"].includes(String(v.equipmentType)));
  if (!integer(v.containerQuantity, 1, PRICES_MAX_CONTAINER_QUANTITY))
    throw new PresetValidationError(
      `Số lượng container phải từ 1 đến ${PRICES_MAX_CONTAINER_QUANTITY}.`,
    );
  requireValue(
    typeof v.cargoGrossWeightKg === "number" &&
      Number.isFinite(v.cargoGrossWeightKg) &&
      v.cargoGrossWeightKg > 0 &&
      v.cargoGrossWeightKg <= 1000000,
  );
  requireValue(
    ["KG", "LBS"].includes(String(v.cargoGrossWeightUnit)) &&
      typeof v.commodityTypeGroup === "string" &&
      v.commodityTypeGroup.trim().length > 0 &&
      v.commodityTypeGroup.length <= 50,
  );
  requireValue(typeof v.isHazardous === "boolean");
  // Prices FAQ: flag only / IMO class / UN number are all valid DG declarations.
  requireValue(
    v.imoClass === undefined ||
      v.imoClass === "" ||
      (PRICES_ALLOWED_DG_IMO_CLASSES as readonly unknown[]).includes(v.imoClass),
  );
  requireValue(
    v.unNumber === undefined ||
      (typeof v.unNumber === "string" && /^(?:\d{4})?$/.test(v.unNumber)),
  );
  requireValue(
    ["CY/CY", "CY/SD", "SD/CY", "SD/SD"].includes(String(v.serviceMode)),
  );
  requireValue(
    [
      "SHORTEST_TRANSIT",
      "EARLIEST_ETA",
      "FEWEST_TRANSSHIPMENTS",
      "EARLIEST_ETD",
      "LOWEST_PRICE",
      "BEST_BALANCE",
    ].includes(String(v.priority)),
  );
  requireValue([0, 1, 2, 99].includes(v.maxTransshipments as number));
  requireValue(
    v.carrierFilter === undefined ||
      (typeof v.carrierFilter === "string" &&
        /^[A-Z0-9]{2,10}$/.test(v.carrierFilter)),
  );
  requireValue(
    v.quoteProductFilter === undefined ||
      ["ALL", "QUICK_QUOTES", "QUICK_QUOTES_SPOT"].includes(
        String(v.quoteProductFilter),
      ),
  );
  requireValue(
    v.maxBudgetPerContainerUsd == null ||
      (typeof v.maxBudgetPerContainerUsd === "number" &&
        Number.isFinite(v.maxBudgetPerContainerUsd) &&
        v.maxBudgetPerContainerUsd > 0),
  );
  requireValue(
    v.commodityTypeGroupNumber === undefined ||
      integer(v.commodityTypeGroupNumber, 0, 999999),
  );
  for (const k of ["shippersOwnedContainer", "isNonOperatingReefer"])
    requireValue(v[k] === undefined || typeof v[k] === "boolean");
  return {
    ...optionalCargoDefaults,
    ...Object.fromEntries(
      Object.entries(v).filter(([, value]) => value !== undefined),
    ),
    commodityTypeGroup: (v.commodityTypeGroup as string).trim(),
    imoClass: v.isHazardous ? v.imoClass : "",
    unNumber: v.isHazardous ? v.unNumber : "",
  } as PresetCargo;
}
export function parseRelativeDeparture(
  value: unknown,
): PlannerPreset["departure"] {
  const v = object(value, ["days", "windowDays", "arrivalDays"]);
  // Accept previously saved offsets for compatibility; they no longer constrain searches.
  requireValue(integer(v.days, 0, 365));
  return { days: v.days as number };
}
export function parsePlannerPreset(value: unknown): PlannerPresetInput {
  const v = object(value, ["name", "isDefault", "cargo", "departure"]);
  requireValue(
    typeof v.name === "string" &&
      v.name.trim().length > 0 &&
      v.name.trim().length <= 80 &&
      typeof v.isDefault === "boolean",
  );
  return {
    name: (v.name as string).trim(),
    isDefault: v.isDefault as boolean,
    cargo: parsePresetCargo(v.cargo),
    departure: parseRelativeDeparture(v.departure),
  };
}
export function capturePresetCargo(filters: PlannerSearchFilters) {
  if (filters.unconfirmedCargoFields?.length)
    throw new PresetValidationError(
      "Xác nhận số lượng và trọng lượng trước khi lưu mẫu.",
    );
  const allowed = cargoKeys;
  return parsePresetCargo(
    Object.fromEntries(
      allowed
        .filter((k) => filters[k as keyof PlannerSearchFilters] !== undefined)
        .map((k) => [k, filters[k as keyof PlannerSearchFilters]]),
    ),
  );
}
/** UTC calendar days, independent of browser timezone and daylight saving time. */
export function materializeDeparture(
  rule: PlannerPreset["departure"],
  now = new Date(),
) {
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const day = (n: number) =>
    new Date(today + n * 86400000).toISOString().slice(0, 10);
  return {
    etdFrom: day(rule.days),
    etdTo: "",
    latestEta: "",
  };
}
export function applyPlannerPreset(
  preset: PlannerPreset,
  filters: PlannerSearchFilters,
  now = new Date(),
): PlannerSearchFilters {
  const departure = parseRelativeDeparture(preset.departure);
  return {
    ...filters,
    ...parsePresetCargo(preset.cargo),
    ...materializeDeparture(departure, now),
    relativeDeparture: departure,
    // A Prices-only date chosen for the previous dates ("Dùng dd/mm cho giá") never
    // carries over to a preset's new dates; the notice offers it again if needed.
    pricesEarliestDeparture: undefined,
    isUsingDemoSnapshotDefaults: false,
    unconfirmedCargoFields: [],
    cargoFieldSources: {},
  };
}
export function resolvePlannerDeparture(
  filters: PlannerSearchFilters,
  now = new Date(),
): PlannerSearchFilters {
  if (!filters.relativeDeparture) return filters;
  const previous = materializeDeparture(
    parseRelativeDeparture(filters.relativeDeparture),
    now,
  );
  return { ...filters, ...previous };
}
export function departurePreferenceLabel(days: number) {
  return days === 0
    ? "Từ hôm nay"
    : days === 1
      ? "Từ ngày mai"
      : `Sau ${days} ngày`;
}
