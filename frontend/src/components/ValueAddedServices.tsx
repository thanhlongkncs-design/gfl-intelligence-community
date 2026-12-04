import { UI_TO_ISO_EQUIPMENT_MAP } from "@shared/carrierCore";
import type {
  EquipmentRateBreakdown,
  FreightChargeLine,
  NormalizedQuotationPreview,
  NormalizedValueAddedService,
} from "@shared/types";

const number = (value: number) =>
  new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 4 }).format(value);

/** Carrier text sometimes carries HTML (e.g. an empty "<p></p>"); show readable text only. */
const plainText = (value?: string) =>
  (value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
const UNIT_LABEL: Record<string, string> = {
  CONTAINER: "mỗi container",
  BL: "mỗi vận đơn",
  DOCUMENT: "mỗi bộ chứng từ",
  SHIPMENT: "mỗi lô hàng",
  TEU: "mỗi TEU",
  WEIGHT: "theo trọng lượng",
};
const unitText = (unit?: string, base?: string) => {
  const parts = [...new Set([unit, base].filter((x): x is string => Boolean(x)).map((x) => x.trim().toUpperCase()))];
  return parts.length ? parts.map((x) => UNIT_LABEL[x] ?? x.toLowerCase()).join(" · ") : "Chưa rõ đơn vị";
};

/** The one price people look for first (ocean freight): large, with its unit underneath. */
export function CarrierHeadlineCharge({ charge }: { charge: FreightChargeLine }) {
  const hasAmount = charge.amount !== undefined && Number.isFinite(charge.amount);
  const currency = charge.currency && charge.currency !== "UNKNOWN" ? charge.currency : "";
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 rounded-xl border border-brand-200 bg-brand-50/60 px-3 py-2.5">
      <div className="min-w-0">
        <p className="text-[11px] font-medium text-slate-600">Cước biển</p>
        <p className="text-xs text-slate-500">{charge.name || charge.code}</p>
      </div>
      <div className="text-right">
        <p className="font-mono-tabular text-xl font-bold leading-tight text-slate-900">
          {hasAmount ? `${number(charge.amount!)} ${currency}`.trim() : "Chưa có số tiền"}
        </p>
        <p className="text-[11px] text-slate-500">{unitText(charge.unitOfMeasure, charge.rateBaseType)}</p>
      </div>
    </div>
  );
}

export function CarrierCharge({ charge }: { charge: FreightChargeLine }) {
  const included = Boolean(charge.included);
  const hasAmount = charge.amount !== undefined && Number.isFinite(charge.amount);
  const currency = charge.currency && charge.currency !== "UNKNOWN" ? charge.currency : "· Chưa rõ tiền tệ";
  return (
    <div className="flex items-start justify-between gap-3 border-b border-slate-100 py-2 text-xs last:border-0">
      <div className="min-w-0">
        <p className={included ? "text-slate-500" : "font-medium text-slate-800"}>
          {charge.name || charge.code || "Khoản phí hãng cung cấp"}
        </p>
        {included && (
          <span className="mt-1 inline-block rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
            Hãng đánh dấu đã bao gồm
          </span>
        )}
      </div>
      <div className="shrink-0 text-right">
        <p
          className={`font-mono-tabular text-sm ${included ? "text-slate-500" : "font-bold text-slate-900"}`}
        >
          {hasAmount ? number(charge.amount!) : "Chưa có số tiền"} {currency}
        </p>
        <p className="text-[11px] text-slate-500">{unitText(charge.unitOfMeasure, charge.rateBaseType)}</p>
      </div>
    </div>
  );
}

const groupLabels = new Map([
  ["shipgreen", "Ship Green"],
  ["liveposition", "Theo dõi vị trí container"],
  ["additionalfreetimeatdestination", "Thêm thời gian miễn phí tại cảng đến"],
  ["destinationfreetime", "Thêm thời gian miễn phí tại cảng đến"],
]);

function vasGroupLabel(group: string) {
  const label = groupLabels.get(group.replace(/[\s_-]/g, "").toLowerCase());
  if (label) return label;
  const words = group
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2");
  return words === words.toUpperCase()
    ? words.charAt(0) + words.slice(1).toLowerCase()
    : words;
}

export function reviewedVas(
  rate: EquipmentRateBreakdown,
  selected: NormalizedQuotationPreview["selectedValueAddedServices"],
) {
  const iso =
    rate.isoEquipmentSizeType || UI_TO_ISO_EQUIPMENT_MAP[rate.equipmentType];
  return (rate.valueAddedServices || []).filter((service) =>
    selected.some(
      (item) =>
        item.vasId === service.vasId && item.requestedEquipmentSizeType === iso,
    ),
  );
}

/** Groups and prices come from the carrier. Group membership is not an exclusivity rule. */
export function ValueAddedServices({
  services,
  selectedIds = [],
  onChange,
  disabled = false,
}: {
  services: NormalizedValueAddedService[];
  selectedIds?: string[];
  onChange?: (ids: string[]) => void;
  disabled?: boolean;
}) {
  if (!services.length)
    return (
      <p className="text-xs text-slate-500">
        Nguồn hãng chưa cung cấp dịch vụ VAS.
      </p>
    );
  const groups = new Map<string, NormalizedValueAddedService[]>();
  for (const service of services) {
    const group = service.vasGroup?.trim() || "Dịch vụ chưa phân nhóm";
    groups.set(group, [...(groups.get(group) || []), service]);
  }
  return (
    <div
      className="space-y-3"
      aria-label={onChange ? "Chọn dịch vụ VAS" : "Dịch vụ VAS từ hãng"}
    >
      {[...groups].map(([group, items]) => (
        <fieldset
          key={group}
          className="min-w-0 rounded-xl border border-slate-200 bg-white px-3 pb-3"
        >
          <legend className="px-1 text-xs font-semibold text-slate-700">
            {vasGroupLabel(group)}
          </legend>
          <div className="divide-y divide-slate-100">
            {items.map((service) => (
              <div key={service.vasId} className="py-2 space-y-1.5">
                <label className="flex items-start gap-2 text-sm font-medium text-slate-800">
                  {onChange && (
                    <input
                      type="checkbox"
                      className="mt-0.5 h-4 w-4 shrink-0 accent-primary-600"
                      aria-label={`${service.name || service.vasDescription}${service.included ? " · bắt buộc theo hãng" : ""}`}
                      checked={Boolean(
                        service.included || selectedIds.includes(service.vasId),
                      )}
                      disabled={
                        disabled ||
                        service.included === true ||
                        service.selectionAvailable === false
                      }
                      onChange={(event) =>
                        onChange(
                          event.target.checked
                            ? [...new Set([...selectedIds, service.vasId])]
                            : selectedIds.filter((id) => id !== service.vasId),
                        )
                      }
                    />
                  )}
                  <span>
                    {service.name || service.vasDescription}
                    {service.included && (
                      <span className="ml-2 text-[10px] font-normal text-slate-500">
                        Đi kèm bắt buộc
                      </span>
                    )}
                  </span>
                </label>
                {plainText(service.description || service.vasDescription) &&
                  plainText(service.description || service.vasDescription) !== plainText(service.name) && (
                    <p className="text-xs leading-relaxed text-slate-500">
                      {plainText(service.description || service.vasDescription)}
                    </p>
                  )}
                {service.freetimeDays !== undefined && (
                  <p className="text-xs text-slate-500">
                    Số ngày dịch vụ do hãng cung cấp: {service.freetimeDays}
                  </p>
                )}
                {service.vasRates?.length ? (
                  <div className="space-y-2">
                    {service.vasRates.map((charge, index) => (
                      <CarrierCharge key={index} charge={charge} />
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    {service.amount !== undefined &&
                    Number.isFinite(service.amount)
                      ? `${number(service.amount)} ${service.currency || "· Chưa rõ tiền tệ"} · ${unitText(service.unitOfMeasure)}`
                      : "Hãng chưa cung cấp giá dịch vụ."}
                  </p>
                )}
                {service.selectionAvailable === false && (
                  <p className="text-xs text-amber-700">
                    Chưa có mã lựa chọn từ hãng; chỉ hiển thị tham khảo.
                  </p>
                )}
              </div>
            ))}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
