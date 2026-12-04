import { quotationStatusLabel } from "@shared/operationalPresentation";
import { useEffect, useRef, useState } from "react";
import type { OperationalCopilotRefs } from "@shared/operations";
import type {
  EquipmentRateBreakdown,
  FreightChargeLine,
  SavedCarrierQuotation,
} from "@shared/types";
import { formatViDateTime } from "@shared/intelligence";
import { fetchSavedCarrierQuotations } from "../api/carrierApi";
import { setRecordVisibility } from "../api/operationsApi";
import { Button, Notice, Pill, VisibilityFilter, ActionBar, DeleteRestoreButton } from "./ui";
import {
  CarrierCharge,
  CarrierHeadlineCharge,
  reviewedVas,
  ValueAddedServices,
} from "./ValueAddedServices";

export function CarrierEquipmentConditions({
  rate,
}: {
  rate: EquipmentRateBreakdown;
}) {
  const fees = [
    [
      "Phí hủy",
      rate.cancellationFeeAmount,
      rate.cancellationFeeCurrency,
      rate.cancellationFeeUoM,
    ],
    [
      "Phí không giao hàng (no-show)",
      rate.noShowFeeAmount,
      rate.noShowFeeCurrency,
      rate.noShowFeeUoM,
    ],
    [
      "Phí bồi hoàn",
      rate.compensationFeeAmount,
      rate.compensationFeeCurrency,
      rate.compensationFeeUoM,
    ],
  ] as const;
  return fees.map(([label, amount, currency, unit]) =>
    typeof amount === "number" && Number.isFinite(amount) ? (
      <p key={label} className="text-xs text-slate-600">
        {label}: {new Intl.NumberFormat("vi-VN").format(amount)}{" "}
        {currency || "· Chưa rõ tiền tệ"} · {unit || "Chưa rõ đơn vị"}
      </p>
    ) : null,
  );
}

export function QuotationCarrierConditions({
  conditions,
  expanded = false,
}: {
  conditions?: string[];
  expanded?: boolean;
}) {
  if (!conditions?.length) return null;
  return (
    <details
      className="rounded-lg border border-slate-200 p-3 text-xs"
      open={expanded}
    >
      <summary className="cursor-pointer font-medium">
        Điều kiện &amp; phạm vi hãng cung cấp
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-4 text-slate-600 [overflow-wrap:anywhere]">
        {conditions.map((condition, index) => (
          <li key={index}>{condition}</li>
        ))}
      </ul>
    </details>
  );
}


const isOceanFreight = (charge: FreightChargeLine) =>
  charge.seaFreightIndicator === true ||
  charge.category === "OCEAN_FREIGHT" ||
  /sea\s*freight|ocean\s*freight/i.test(`${charge.code} ${charge.name}`);

/**
 * Ocean freight stays in view; surcharges and local charges collapse into one summary the user can open.
 * Amounts are never added together: currencies and units differ and the carrier gave no all-in total.
 */
function ChargeBreakdown({ charges }: { charges: FreightChargeLine[] }) {
  const main = charges.filter(isOceanFreight);
  const rest = charges.filter((charge) => !isOceanFreight(charge));
  const byCurrency = new Map<string, FreightChargeLine[]>();
  for (const charge of rest) {
    const currency = charge.currency && charge.currency !== "UNKNOWN" ? charge.currency : "Chưa rõ tiền tệ";
    byCurrency.set(currency, [...(byCurrency.get(currency) || []), charge]);
  }
  const unpriced = rest.filter((charge) => charge.amount === undefined).length;
  return (
    <div className="space-y-2">
      {main.map((charge, index) => (
        <CarrierHeadlineCharge key={index} charge={charge} />
      ))}
      {rest.length > 0 && (
        <details className="rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2 text-xs">
          <summary className="cursor-pointer text-[13px] font-semibold text-slate-800">
            Phụ phí và phí khác: {rest.length} khoản (
            {[...byCurrency].map(([currency, lines]) => `${lines.length} ${currency}`).join(" · ")}) — bấm để xem chi tiết
          </summary>
          <div className="mt-2 space-y-3">
            {[...byCurrency].map(([currency, lines]) => (
              <div key={currency} className="space-y-1.5">
                <p className="flex items-center justify-between rounded-md bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700">
                  <span>Tính bằng {currency}</span>
                  <span className="font-normal text-slate-500">{lines.length} khoản</span>
                </p>
                <div>
                  {[...lines]
                    .sort((a, b) => Number(Boolean(a.included)) - Number(Boolean(b.included)))
                    .map((charge, index) => (
                      <CarrierCharge key={index} charge={charge} />
                    ))}
                </div>
              </div>
            ))}
            {unpriced > 0 && <p className="text-slate-500">{unpriced} khoản hãng chưa nêu số tiền.</p>}
          </div>
        </details>
      )}
    </div>
  );
}

export function CarrierQuotationDetails({
  record,
}: {
  record: SavedCarrierQuotation;
}) {
  const { quotation, preview, status } = record;
  return (
    <div className="space-y-4 text-sm" data-testid="saved-carrier-quotation">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs text-slate-500">
            Quotation {preview.carrierName || "hãng tàu"}
          </p>
          <h3
            className="mt-1 text-lg font-semibold text-slate-900"
            data-testid="quotation-number"
          >
            {quotation?.quotationNumber
              ? `#${quotation.quotationNumber}`
              : "Chưa có mã xác nhận hãng"}
          </h3>
        </div>
        <div className="flex flex-wrap gap-1">
          <Pill tone={status === "CREATED" ? "success" : "warning"}>
            {quotationStatusLabel[status]}
          </Pill>
          <Pill>
            {record.sourceMode === "LIVE" ? "Nguồn LIVE" : "TEST / MOCK"}
          </Pill>
        </div>
      </header>
      <p className="font-medium text-slate-800">
        {preview.commercial?.portOfLoading ||
          preview.polCode ||
          "Chưa rõ cảng đi"}{" "}
        →{" "}
        {preview.commercial?.portOfDischarge ||
          preview.podCode ||
          "Chưa rõ cảng đến"}{" "}
        <span className="font-normal text-slate-500">
          · {preview.productLabel || "Sản phẩm chưa ghi nhận"}
        </span>
      </p>
      <dl className="grid gap-3 sm:grid-cols-2 text-xs">
        <div data-testid="quotation-validity">
          <dt className="text-slate-500">Hiệu lực Quotation</dt>
          <dd className="mt-1 text-sm font-semibold text-slate-900">
            {quotation?.validFrom
              ? formatViDateTime(quotation.validFrom)
              : "Chưa được hãng cung cấp"}{" "}
            →{" "}
            {quotation?.validTo
              ? formatViDateTime(quotation.validTo)
              : "Chưa được hãng cung cấp"}
            {quotation?.expiryDate
              ? ` · Hết hạn ${formatViDateTime(quotation.expiryDate)}`
              : ""}
          </dd>
        </div>
        <div>
          <dt className="text-slate-500">Ghi nhận lúc</dt>
          <dd className="mt-1 text-slate-800">
            {formatViDateTime(record.requestedAt)}
          </dd>
        </div>
        {(quotation?.receivingEmail || preview.receivingEmail) && (
          <div>
            <dt className="text-slate-500">Email nhận PDF đã yêu cầu</dt>
            <dd className="mt-1 break-all text-slate-800">
              {quotation?.receivingEmail || preview.receivingEmail}
            </dd>
            <p className="mt-1 text-slate-500">
              Chưa có xác nhận giao email hoặc tệp PDF từ hãng.
            </p>
          </div>
        )}
      </dl>
      {preview.commercial ? (
        <>
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Giá nguồn tại lúc xem xét
            </h4>
            {Object.entries(preview.commercial.equipmentRates).map(
              ([equipment, rate]) =>
                rate && (
                  <section
                    key={equipment}
                    className="rounded-xl border border-slate-200 bg-white p-3 space-y-2"
                  >
                    <h5 className="text-sm font-semibold text-slate-800">
                      {equipment}
                      {rate.isoEquipmentSizeType
                        ? ` · ${rate.isoEquipmentSizeType}`
                        : ""}
                    </h5>
                    {rate.charges.length ? (
                      <ChargeBreakdown charges={rate.charges} />
                    ) : (
                      <p className="text-xs text-slate-500">
                        Không có bảng phí chi tiết trong nguồn đã lưu.
                      </p>
                    )}
                    <CarrierEquipmentConditions rate={rate} />
                    <ValueAddedServices
                      services={reviewedVas(
                        rate,
                        preview.selectedValueAddedServices,
                      )}
                    />
                  </section>
                ),
            )}
            <p className="text-xs text-slate-500">
              Các dòng giá giữ nguyên tiền tệ và đơn vị từ nguồn. Không suy ra
              tổng all-in hoặc giá phí chưa được hãng cung cấp.
            </p>
          </div>
          <QuotationCarrierConditions
            conditions={preview.commercial.conditionsAndExclusions}
          />
        </>
      ) : (
        <Notice>
          Bản lưu cũ chưa có snapshot giá chi tiết. Chỉ hiển thị bằng chứng đã
          lưu; không lấy giá hiện tại để thay cho giá lịch sử.
        </Notice>
      )}
      {!preview.commercial && preview.selectedValueAddedServices.length > 0 && (
        <p className="text-xs text-slate-600">
          VAS đã yêu cầu:{" "}
          {preview.selectedValueAddedServices
            .map(
              (service) =>
                `${service.name || service.vasCode || "Dịch vụ hãng"} · ${service.requestedEquipmentSizeType}`,
            )
            .join("; ")}
        </p>
      )}
      <p className="text-xs text-slate-500">
        {status === "CREATED"
          ? record.sourceMode === "LIVE"
            ? "Hapag-Lloyd đã xác nhận Quotation (LIVE). Xác nhận được GFL lưu; chưa tạo booking."
            : "Đã tạo Quotation mô phỏng (TEST / MOCK). Chưa tạo booking."
          : "Chỉ đọc trạng thái đã lưu. Không tự gửi lại yêu cầu tới hãng."}
      </p>
    </div>
  );
}

/** Shared durable history for Planner and customer quotation records. Reads are side-effect free. */
export function CarrierQuotationHistory({
  quoteId,
  onCopilot,
}: {
  quoteId?: string;
  onCopilot?: (refs: OperationalCopilotRefs, open?: boolean) => void;
}) {
  const [items, setItems] = useState<SavedCarrierQuotation[]>([]),
    [selected, setSelected] = useState<SavedCarrierQuotation | null>(null);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(true),
    [next, setNext] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false),
    [feedback, setFeedback] = useState("");
  const sequence = useRef(0);
  const load = async (more = false) => {
    const seq = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      const id =
        quoteId || more
          ? undefined
          : new URLSearchParams(location.hash.slice(1)).get(
              "carrierQuotation",
            ) || undefined;
      const result = await fetchSavedCarrierQuotations({
        quoteId,
        id,
        before: more ? next || undefined : undefined,
        // Per-quotation views (and deep links) always see the record; only the list screen filters deleted ones.
        visibility: quoteId || id ? undefined : hidden ? "hidden" : "visible",
      });
      if (sequence.current !== seq) return;
      setItems((current) =>
        more ? [...current, ...result.items] : result.items,
      );
      if (!more) setSelected(result.items[0] || null);
      setNext(result.next);
    } catch {
      if (sequence.current === seq)
        setError(
          "Chưa đọc được Quotation đã lưu. Tải lại; không có yêu cầu tạo mới nào được gửi.",
        );
    } finally {
      if (sequence.current === seq) setBusy(false);
    }
  };
  useEffect(() => {
    const reset = () => {
      setItems([]);
      setSelected(null);
      setNext(null);
      void load();
    };
    reset();
    const changed = () => {
      if (!quoteId) reset();
    };
    window.addEventListener("hashchange", changed);
    return () => {
      sequence.current++;
      window.removeEventListener("hashchange", changed);
    };
  }, [quoteId, hidden]);
  const removeOrRestore = async (record: SavedCarrierQuotation) => {
    setBusy(true);
    setError("");
    try {
      await setRecordVisibility("CARRIER_QUOTATION", [record.id], !hidden);
      history.replaceState(null, "", "#carrierQuotations=1");
      setFeedback(hidden ? "Đã khôi phục Quotation vào danh sách." : "Đã xóa Quotation khỏi danh sách của bạn; bản ghi gốc của hãng vẫn được giữ.");
      await load();
    } catch {
      setError("Chưa thực hiện được. Tải lại rồi thử lại.");
      setBusy(false);
    }
  };
  return (
    <section
      aria-label={
        quoteId ? "Quotation hãng liên quan" : "Lịch sử Quotation hãng"
      }
      className="space-y-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-slate-900">
          {quoteId ? "Quotation hãng liên quan" : "Quotation hãng đã lưu"}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {!quoteId && <VisibilityFilter hidden={hidden} disabled={busy} onChange={(value) => { setFeedback(""); setHidden(value); }} />}
          <Button variant="secondary" disabled={busy} onClick={() => void load()}>
            Tải lại Quotation
          </Button>
        </div>
      </div>
      {feedback && <p role="status" className="text-sm text-slate-600">{feedback}</p>}
      {!quoteId &&
        new URLSearchParams(location.hash.slice(1)).has("carrierQuotation") && (
          <Button
            variant="secondary"
            onClick={() => {
              history.replaceState(null, "", "#carrierQuotations=1");
              void load();
            }}
          >
            Tất cả Quotation hãng
          </Button>
        )}
      {error && (
        <div role="alert">
          <Notice tone="warning">{error}</Notice>
        </div>
      )}
      {busy && !items.length ? (
        <p role="status" className="text-sm text-slate-500">
          Đang đọc Quotation đã lưu…
        </p>
      ) : (
        !items.length &&
        !error && (
          <p className="text-sm text-slate-500">
            {hidden ? "Không có Quotation nào đã xóa" : "Chưa có Quotation hãng đã lưu"}
            {quoteId ? " cho nguồn giá của báo giá này" : ""}. Tạo mới từ một
            phương án Quick Quotes sau khi xem lại và xác nhận.
          </p>
        )
      )}
      {items.length > 0 && (
        <div
          className={
            quoteId
              ? "space-y-3"
              : "grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]"
          }
        >
          <div className="space-y-1">
            {items.map((item) => (
              <Button
                key={item.id}
                variant="secondary"
                aria-current={selected?.id === item.id ? "true" : undefined}
                onClick={() => {
                  setSelected(item);
                  if (!quoteId)
                    history.replaceState(
                      null,
                      "",
                      `#carrierQuotations=1&carrierQuotation=${item.id}`,
                    );
                }}
                className={`block w-full !text-left rounded-lg border p-3 ${selected?.id === item.id ? "border-primary-200 bg-primary-50" : "border-slate-200"}`}
              >
                <span className="block font-medium">
                  {item.quotation?.quotationNumber ||
                    quotationStatusLabel[item.status]}
                </span>
                <span className="text-xs text-slate-500">
                  {item.preview.polCode} → {item.preview.podCode} ·{" "}
                  {item.sourceMode}
                </span>
              </Button>
            ))}
            {next && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void load(true)}
              >
                Xem thêm Quotation
              </Button>
            )}
          </div>
          {selected && (
            <div className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 space-y-3">
              <ActionBar
                end={
                  !quoteId &&
                  selected.status !== "IN_PROGRESS" && (
                    <DeleteRestoreButton hidden={hidden} disabled={busy} onClick={() => void removeOrRestore(selected)} />
                  )
                }
              >
                {onCopilot && (
                  <Button variant="ai" onClick={() => onCopilot({ carrierQuotationId: selected.id }, true)}>
                    Hỏi GFL AI về Quotation này
                  </Button>
                )}
              </ActionBar>
              <CarrierQuotationDetails record={selected} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
