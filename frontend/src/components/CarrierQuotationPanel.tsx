/** Existing staff review/one-use confirmation flow. Only explicit confirmation writes to a carrier. */
import { useEffect, useRef, useState } from "react";
import type {
  DemoFreightRateOffer,
  NormalizedQuotationPreview,
  NormalizedValueAddedService,
  QuotationAttemptView,
  SavedCarrierQuotation,
} from "@shared/types";
import {
  businessText,
  quotationStatusLabel,
} from "@shared/operationalPresentation";
import { formatViDateTime } from "@shared/intelligence";
import {
  confirmCarrierQuotation,
  fetchCarrierStatus,
  fetchSavedCarrierQuotations,
  prepareCarrierQuotation,
  type QuotationConfirmation,
} from "../api/carrierApi";
import { Button, Field, Input, Notice } from "./ui";
import {
  CarrierEquipmentConditions,
  CarrierQuotationDetails,
  QuotationCarrierConditions,
} from "./CarrierQuotationHistory";
import { reviewedVas, ValueAddedServices } from "./ValueAddedServices";

type Review = {
  preview: Omit<NormalizedQuotationPreview, "customerIdentifier">;
  confirmation: QuotationConfirmation;
  earlier: QuotationAttemptView[];
};
export function CarrierQuotationPanel({
  offer,
  isoEquipmentSizeType,
  valueAddedServices,
  isExpired,
  carrierQuotationsEnabled,
  onOpenSaved,
}: {
  offer: DemoFreightRateOffer;
  isoEquipmentSizeType: string;
  valueAddedServices: NormalizedValueAddedService[];
  isExpired: boolean;
  carrierQuotationsEnabled?: boolean;
  onOpenSaved?: (id: string) => void;
}) {
  const [phase, setPhase] = useState<
    | "idle"
    | "form"
    | "preparing"
    | "review"
    | "sending"
    | "unknown"
    | "rejected"
  >("idle");
  const [review, setReview] = useState<Review | null>(null);
  const [retryFromUnknown, setRetryFromUnknown] = useState(false);
  const [record, setRecord] = useState<SavedCarrierQuotation | null>(null),
    [records, setRecords] = useState<SavedCarrierQuotation[]>([]);
  const [restoring, setRestoring] = useState(true),
    [readError, setReadError] = useState("");
  const [email, setEmail] = useState(""),
    [vasIds, setVasIds] = useState<string[]>(() =>
      valueAddedServices
        .filter((v) => v.included && v.selectionAvailable !== false)
        .map((v) => v.vasId),
    );
  const [error, setError] = useState(""),
    [liveEnabled, setLiveEnabled] = useState<boolean | null>(null);
  const sending = useRef(false),
    generation = useRef(0);
  const isLive = offer.sourceMode === "LIVE";
  const offerKey = offer.carrierOfferRequestReference || offer.id;
  const liveLocked =
    isLive && (carrierQuotationsEnabled === false || liveEnabled === false);
  const confirmLabel = isLive
    ? "Xác nhận tạo Quotation LIVE tại Hapag-Lloyd"
    : "Xác nhận yêu cầu báo giá hãng";
  const load = async (selectedId?: string) => {
    const gen = generation.current;
    setRestoring(true);
    setReadError("");
    try {
      const result = await fetchSavedCarrierQuotations({
        offerId: offerKey,
        mode: isLive ? "LIVE" : "MOCK",
      });
      if (gen !== generation.current) return;
      setRecords(result.items);
      setRecord(
        (current) =>
          result.items.find((item) => item.id === selectedId) ||
          result.items[0] ||
          (selectedId ? current : null),
      );
    } catch {
      if (gen === generation.current)
        setReadError(
          "Chưa đọc được lịch sử Quotation. Kiểm tra lại trạng thái trước khi tạo yêu cầu mới.",
        );
    } finally {
      if (gen === generation.current) setRestoring(false);
    }
  };
  useEffect(() => {
    const gen = ++generation.current;
    setPhase("idle");
    setReview(null);
    setRetryFromUnknown(false);
    setRecord(null);
    setRecords([]);
    setEmail("");
    setVasIds(
      valueAddedServices
        .filter((v) => v.included && v.selectionAvailable !== false)
        .map((v) => v.vasId),
    );
    setError("");
    setLiveEnabled(null);
    sending.current = false;
    void load();
    void fetchCarrierStatus().then((status) => {
      if (gen === generation.current && status)
        setLiveEnabled(status.liveQuotationsEnabled);
    });
    return () => {
      generation.current++;
    };
  }, [offerKey, isLive]);
  const prepare = async () => {
    if (sending.current) return;
    const gen = generation.current;
    sending.current = true;
    setError("");
    setPhase("preparing");
    try {
      const result = await prepareCarrierQuotation({
        offerId: offer.id,
        receivingEmail: email.trim() || undefined,
        selectedValueAddedServices: vasIds.map((vasId) => ({
          vasId,
          requestedEquipmentSizeType: isoEquipmentSizeType,
        })),
      });
      if (gen !== generation.current) return;
      if (
        result.status === "SUCCESS" &&
        result.items[0] &&
        result.confirmation
      ) {
        setReview({
          preview: result.items[0],
          confirmation: result.confirmation,
          earlier: result.previousAttempts || [],
        });
        setPhase("review");
      } else {
        setError(
          businessText(
            result.error?.messageVi,
            "Chưa chuẩn bị được Quotation. Kiểm tra thông tin và thử lại.",
          ),
        );
        setPhase("form");
      }
    } finally {
      if (gen === generation.current) sending.current = false;
    }
  };
  const confirm = async () => {
    if (!review || sending.current) return;
    const gen = generation.current;
    sending.current = true;
    setPhase("sending");
    setError("");
    try {
      const result = await confirmCarrierQuotation(review.confirmation.id);
      if (gen !== generation.current) return;
      if (result.status === "SUCCESS" && result.items[0]) {
        const saved: SavedCarrierQuotation = {
          id: review.confirmation.id,
          status: "CREATED",
          quotation: result.items[0],
          preview: review.preview,
          sourceMode: result.items[0].sourceMode,
          requestedAt: result.items[0].createdAt,
        };
        setRecord(saved);
        setRecords((current) => [saved, ...current]);
        setPhase("idle");
        await load(saved.id);
      } else {
        setError(
          businessText(
            result.error?.messageVi,
            "Chưa hoàn tất yêu cầu báo giá hãng.",
          ),
        );
        setPhase(result.error?.outcomeUnknown ? "unknown" : "rejected");
      }
    } finally {
      if (gen === generation.current) sending.current = false;
    }
  };
  const newRequest = () => {
    setRetryFromUnknown(phase === "unknown");
    setError("");
    setReview(null);
    setPhase("form");
  };
  return (
    <section
      data-testid="carrier-quotation-panel"
      aria-label="Quotation hãng"
      className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold text-sm text-slate-900">
          Quotation chính thức tại hãng
        </h3>
        <span className="text-[10px] font-medium text-slate-500">
          {isLive ? "Nguồn LIVE" : "TEST / MOCK"}
        </span>
      </div>
      {readError && (
        <div role="alert">
          <Notice tone="warning">
            {readError}{" "}
            <Button
              variant="secondary"
              disabled={restoring}
              onClick={() => void load(record?.id)}
            >
              Kiểm tra trạng thái đã lưu
            </Button>
          </Notice>
        </div>
      )}
      {records.length > 1 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-600">
            {records.length} lần yêu cầu đã lưu
          </summary>
          <div className="mt-2 flex flex-wrap gap-2">
            {records.map((item) => (
              <Button
                key={item.id}
                disabled={
                  restoring || phase === "preparing" || phase === "sending"
                }
                variant="secondary"
                onClick={() => {
                  setRecord(item);
                  setPhase("idle");
                }}
              >
                {item.quotation?.quotationNumber ||
                  quotationStatusLabel[item.status]}
              </Button>
            ))}
          </div>
        </details>
      )}
      {offer.productType === "QUICK_QUOTES_SPOT" ? (
        <Notice tone="warning">
          Quick Quotes Spot chưa hỗ trợ chuyển thành Quotation hãng. Chọn Quick
          Quotes để yêu cầu báo giá hãng.
        </Notice>
      ) : phase === "idle" && record ? (
        <>
          <div
            data-testid={
              record.status === "CREATED"
                ? "quotation-created"
                : "quotation-saved-status"
            }
          >
            <CarrierQuotationDetails record={record} />
          </div>
          {record.status === "UNKNOWN" && (
            <p className="text-xs text-amber-800">
              Đối soát với hãng trước khi gửi yêu cầu mới. Yêu cầu trước có thể
              đã được tạo.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <a
              className="gfl-button gfl-button-secondary text-xs"
              href={`#carrierQuotations=1&carrierQuotation=${record.id}`}
              onClick={(event) => {
                if (onOpenSaved) {
                  event.preventDefault();
                  onOpenSaved(record.id);
                }
              }}
            >
              Mở Quotation đã lưu
            </a>
            <Button
              variant="primary"
              disabled={
                restoring ||
                Boolean(readError) ||
                liveLocked ||
                (isLive && isExpired) ||
                record.status === "IN_PROGRESS"
              }
              onClick={newRequest}
            >
              {record.status === "CREATED"
                ? "Tạo thêm Quotation"
                : "Chuẩn bị yêu cầu mới"}
            </Button>
            {record.status === "IN_PROGRESS" && (
              <Button variant="secondary" onClick={() => void load(record.id)}>
                Kiểm tra trạng thái đã lưu
              </Button>
            )}
          </div>
        </>
      ) : phase === "idle" ? (
        <div className="space-y-2">
          <p className="text-xs text-slate-600">
            {restoring
              ? "Đang kiểm tra Quotation đã lưu…"
              : "Tạo yêu cầu từ Quick Quotes sau khi xem lại và xác nhận. Không tự tạo lại khi mở màn hình."}
          </p>
          {isLive && isExpired && (
            <p className="text-xs text-amber-700">
              Offer đã hết hiệu lực. Vẫn xem được bằng chứng lịch sử; cần tra
              cứu giá mới trước khi tạo Quotation.
            </p>
          )}
          {liveLocked && (
            <p
              data-testid="quotation-live-locked"
              className="text-xs text-amber-700"
            >
              Tạo Quotation LIVE đang tắt trong môi trường này.
            </p>
          )}
          <Button
            variant="primary"
            disabled={
              restoring ||
              Boolean(readError) ||
              liveLocked ||
              (isLive && isExpired)
            }
            onClick={newRequest}
          >
            Yêu cầu Quotation chính thức tại hãng
          </Button>
        </div>
      ) : phase === "unknown" ? (
        <div
          data-testid="quotation-unknown"
          role="alert"
          className="space-y-3 text-xs text-amber-800"
        >
          <p className="font-semibold">
            Chưa xác định kết quả · không tự gửi lại
          </p>
          <p>{error} Đối soát với hãng trước; yêu cầu có thể đã được tạo.</p>
          <Button
            variant="secondary"
            onClick={() => {
              setPhase("idle");
              void load();
            }}
          >
            Kiểm tra trạng thái đã lưu
          </Button>
          <Button
            variant="secondary"
            disabled={liveLocked || (isLive && isExpired)}
            onClick={newRequest}
          >
            Chuẩn bị yêu cầu mới
          </Button>
        </div>
      ) : (phase === "review" || phase === "sending") && review ? (
        <div data-testid="quotation-review" className="space-y-3">
          <h4 className="text-sm font-semibold">Kiểm tra lại trước khi gửi</h4>
          <div data-testid="review-offer" className="text-sm text-slate-700">
            {review.preview.polCode} → {review.preview.podCode}
            {review.preview.offerValidTo && (
              <p className="text-xs text-slate-500">
                Offer hiệu lực đến{" "}
                {formatViDateTime(review.preview.offerValidTo)}
              </p>
            )}
          </div>
          <p data-testid="review-product" className="text-xs">
            {review.preview.productLabel}
          </p>
          <p data-testid="review-email" className="text-xs text-slate-600">
            Email nhận PDF đã yêu cầu:{" "}
            {review.preview.receivingEmail || "Không chỉ định"}. Chưa xác nhận
            giao email.
          </p>
          <div
            data-testid="review-vas"
            className="space-y-2 text-xs text-slate-600"
          >
            <h5 className="font-medium">VAS sẽ gửi kèm Quotation</h5>
            {!review.preview.selectedValueAddedServices.length && (
              <p>Không có VAS đi kèm.</p>
            )}
            {Object.entries(
              review.preview.commercial?.equipmentRates || {},
            ).map(([equipment, rate]) => {
              if (!rate) return null;
              const services = reviewedVas(
                rate,
                review.preview.selectedValueAddedServices,
              );
              if (!services.length) return null;
              return (
                <div key={equipment} className="space-y-2">
                  <p className="font-medium">
                    {equipment}
                    {rate.isoEquipmentSizeType
                      ? ` · ${rate.isoEquipmentSizeType}`
                      : ""}
                  </p>
                  <ValueAddedServices services={services} />
                </div>
              );
            })}
            {!review.preview.commercial &&
              review.preview.selectedValueAddedServices.length > 0 && (
                <p>
                  Chưa có bảng giá VAS trong bản xem lại. Vui lòng quay lại và
                  chuẩn bị lại Quotation.
                </p>
              )}
          </div>
          {Object.entries(review.preview.commercial?.equipmentRates || {}).map(
            ([equipment, rate]) =>
              rate && (
                <div key={equipment} className="space-y-1 empty:hidden">
                  <CarrierEquipmentConditions rate={rate} />
                </div>
              ),
          )}
          <QuotationCarrierConditions
            conditions={review.preview.commercial?.conditionsAndExclusions}
            expanded
          />
          {(retryFromUnknown || review.earlier.length > 0) && (
            <Notice tone="warning">
              <div data-testid="review-previous-warning">
                <p>
                  Đã có lần yêu cầu Quotation cho Offer này. Gửi tiếp có thể tạo
                  thêm mã và PDF từ hãng.
                </p>
                {retryFromUnknown &&
                  !review.earlier.some((item) => item.status === "UNKNOWN") && (
                    <p>
                      Kết quả trước chưa xác định · cần đối soát với
                      Hapag-Lloyd.
                    </p>
                  )}
                {review.earlier.map((item, index) => (
                  <p key={index}>
                    {item.status === "UNKNOWN"
                      ? "Kết quả chưa xác định · cần đối soát với Hapag-Lloyd"
                      : quotationStatusLabel[item.status]}
                    {item.quotation?.quotationNumber &&
                      ` · ${item.quotation.quotationNumber}`}
                  </p>
                ))}
              </div>
            </Notice>
          )}
          <p className="text-xs text-slate-500">
            {isLive
              ? "Xác nhận này gửi một yêu cầu Quotation LIVE tại hãng, có thể phát sinh PDF email. Chưa tạo booking."
              : "Xác nhận tạo Quotation mô phỏng; không tạo mã hãng thật."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={phase === "sending"}
              onClick={() => setPhase("form")}
            >
              Quay lại chỉnh sửa
            </Button>
            <Button
              variant="primary"
              disabled={phase === "sending"}
              onClick={() => void confirm()}
            >
              {phase === "sending" ? "Đang gửi một lần…" : confirmLabel}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {error && (
            <div
              role="alert"
              data-testid={
                phase === "rejected" ? "quotation-rejected" : undefined
              }
            >
              <Notice tone="danger">
                {error}{" "}
                {phase === "rejected" &&
                  "Quotation chưa được tạo; xem lại thông tin trước khi gửi yêu cầu khác."}
              </Notice>
            </div>
          )}
          <Field
            label="Email nhận bản sao"
            hint="Tùy chọn · đề nghị hãng gửi PDF, chưa xác nhận giao email"
          >
            <Input
              type="email"
              value={email}
              disabled={phase === "preparing"}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="fixture-contact-06@example.test"
            />
          </Field>
          <ValueAddedServices
            services={valueAddedServices}
            selectedIds={vasIds}
            onChange={setVasIds}
            disabled={phase === "preparing"}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={phase === "preparing"}
              onClick={() => {
                setPhase(retryFromUnknown ? "unknown" : "idle");
                setError("");
              }}
            >
              Hủy
            </Button>
            <Button
              variant="primary"
              disabled={phase === "preparing"}
              onClick={() => void prepare()}
            >
              {phase === "preparing"
                ? "Đang chuẩn bị…"
                : "Tiếp tục: xem lại thông tin"}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
