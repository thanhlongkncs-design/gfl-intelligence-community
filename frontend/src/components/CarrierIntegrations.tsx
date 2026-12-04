import { useEffect, useState } from "react";
import { Check, LockKeyhole, RefreshCw, Ship } from "lucide-react";
import type { CarrierIntegrationSettings } from "@shared/carrierCore";
import {
  fetchCarrierStatus,
  type CarrierRuntimeStatus,
} from "../api/carrierApi";
import { api } from "../api/operationsApi";
import { Button, Notice, Pill } from "./ui";
import { CarrierRuntimeSettings } from "./CarrierRuntimeSettings";

const stateLabel: Record<
  CarrierIntegrationSettings["products"][number]["state"],
  string
> = {
  MOCK: "Dữ liệu mô phỏng",
  UNCONFIGURED: "Chưa cấu hình",
  UNVERIFIED: "Đã cấu hình · Chưa xác minh",
  VERIFIED: "Đã xác minh phản hồi",
  UNAVAILABLE: "Hiện không khả dụng",
};
const dateLabel = (value: string) => new Date(value).toLocaleString("vi-VN");

/** Local status/configuration only. Carrier operations stay in their reviewed workflows. */
export function CarrierIntegrations({
  status,
  onStatusChange,
  onOpenTracking,
}: {
  status: CarrierRuntimeStatus | null;
  onStatusChange: (status: CarrierRuntimeStatus) => void;
  onOpenTracking: () => void;
}) {
  const settings = status?.settings || null;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const load = async () => {
    setLoading(true);
    setError("");
    setSaved(false);
    const status = await fetchCarrierStatus();
    if (status?.settings) {
      onStatusChange(status);
    } else
      setError(
        "Chưa tải được trạng thái từ server. Tải lại để kiểm tra; chưa có yêu cầu nào gửi tới hãng.",
      );
    setLoading(false);
  };
  useEffect(() => {
    let mounted = true;
    void fetchCarrierStatus().then((status) => {
      if (!mounted) return;
      if (status?.settings) {
        onStatusChange(status);
      } else
        setError(
          "Chưa tải được trạng thái từ server. Tải lại để kiểm tra; chưa có yêu cầu nào gửi tới hãng.",
        );
      setLoading(false);
    });
    return () => {
      mounted = false;
    };
  }, []);
  /** One place that turns a settings response into the shared carrier status (modes, quota, consent). */
  const applySettings = (next: CarrierIntegrationSettings) =>
    onStatusChange({
      schedulesMode: next.products.find((product) => product.id === "SCHEDULES")!.mode,
      pricesMode: next.products.find((product) => product.id === "PRICES")!.mode,
      liveQuota: {
        schedules: next.products.find((product) => product.id === "SCHEDULES")!.quota,
        prices: next.products.find((product) => product.id === "PRICES")!.quota,
      },
      liveQuotationsEnabled: next.quotation.effectiveEnabled,
      settings: next,
    });
  const save = async () => {
    if (!settings || saving) return;
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const next = await api<CarrierIntegrationSettings>(
        "carriers/HLCU/settings",
        "PATCH",
        {
          enabled: !settings.quotation.storedEnabled,
          version: settings.quotation.version,
        },
      );
      applySettings(next);
      setSaved(true);
    } catch (e) {
      setError(
        `${e instanceof Error ? e.message : "Chưa lưu được cài đặt."} Trạng thái hiển thị là lần đọc gần nhất; tải lại trạng thái trước khi thử lại.`,
      );
    } finally {
      setSaving(false);
    }
  };
  const quotation = settings?.quotation;
  return (
    <section
      aria-label="Tích hợp hãng tàu"
      className="mx-auto max-w-6xl p-4 sm:p-6 space-y-5"
    >
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs text-slate-500">Cài đặt</p>
          <h1 className="font-display text-xl font-semibold text-slate-900">
            Tích hợp hãng tàu
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            Nguồn dữ liệu, trạng thái kết nối và quyền thực hiện thao tác tại
            hãng.
          </p>
        </div>
        <Button
          variant="secondary"
          className="inline-flex items-center justify-center gap-2"
          onClick={() => void load()}
          disabled={loading || saving}
        >
          <RefreshCw className="h-4 w-4" />
          {loading ? "Đang tải…" : "Tải lại trạng thái"}
        </Button>
      </header>
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-[210px_minmax(0,1fr)]">
        <nav
          aria-label="Hãng tàu"
          className="self-start rounded-xl border border-slate-200 bg-white p-2"
        >
          <Button
            aria-current="page"
            className="flex w-full items-center justify-start gap-3 rounded-lg bg-brand-50 px-3 py-3 text-brand-800"
          >
            <Ship className="h-5 w-5" />
            <span className="text-left">
              <span className="block font-semibold">Hapag-Lloyd</span>
              <span className="text-xs font-normal">
                Lịch tàu · Giá · Tracking
              </span>
            </span>
          </Button>
        </nav>
        <div className="min-w-0 space-y-4" aria-busy={loading || saving}>
          {!settings || !quotation ? (
            <div
              className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-500"
              role="status"
            >
              {loading
                ? "Đang đọc cấu hình từ server…"
                : "Chưa có trạng thái. Vui lòng tải lại."}
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-lg font-semibold text-slate-900">
                    {settings.carrierName}
                  </h2>
                  <Pill
                    tone={settings.dataKind === "TEST" ? "neutral" : "info"}
                  >
                    Dữ liệu nghiệp vụ: {settings.dataKind}
                  </Pill>
                </div>
                <p className="mt-2 text-sm text-slate-600">
                  Thông tin truy cập trên server chưa chứng minh kết nối. Chỉ
                  phản hồi hợp lệ từ hãng mới xác minh quyền truy cập.
                </p>
                <dl className="mt-4 text-sm">
                  <dt className="text-xs text-slate-500">
                    Tài khoản Hapag-Lloyd trên server
                  </dt>
                  <dd className="mt-1 break-all font-medium text-slate-800">
                    {settings.quotation.canManage ? settings.account.identifier || "Chưa cấu hình" : settings.account.configured ? "Đã cấu hình trên server" : "Chưa cấu hình"}
                  </dd>
                </dl>
                {!settings.account.configured && (
                  <p className="mt-1 text-xs text-amber-700">
                    Cần email tài khoản hợp lệ trước khi tạo Quotation LIVE.
                  </p>
                )}
              </div>
              <CarrierRuntimeSettings settings={settings} onSettings={applySettings} />
              <div className="grid gap-3 xl:grid-cols-3">
                {settings.products.map((product) => (
                  <article
                    key={product.id}
                    aria-label={product.label}
                    className="min-w-0 rounded-xl border border-slate-200 bg-white p-4 space-y-3"
                  >
                    <h3 className="font-semibold text-slate-900">
                      {product.label}
                    </h3>
                    <div className="flex flex-wrap gap-2">
                      <Pill>Nguồn cấu hình: {product.mode}</Pill>
                      <Pill
                        tone={
                          product.state === "VERIFIED"
                            ? "success"
                            : product.state === "UNAVAILABLE"
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {stateLabel[product.state]}
                      </Pill>
                    </div>
                    <p className="text-xs text-slate-600">
                      Thông tin truy cập:{" "}
                      {product.credentialsConfigured
                        ? "đã cấu hình trên server"
                        : "chưa đủ cấu hình"}
                    </p>
                    <dl className="grid grid-cols-2 gap-2 border-t border-slate-100 pt-3 text-sm">
                      <div>
                        <dt className="text-xs text-slate-500">
                          Đã dùng / 24h
                        </dt>
                        <dd className="mt-1 font-semibold">
                          {product.quota.usedLast24h} /{" "}
                          {product.quota.dailyLimit ?? "Không giới hạn"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs text-slate-500">Còn lại</dt>
                        <dd className="mt-1 font-semibold">
                          {product.quota.remainingLast24h ?? "—"}
                        </dd>
                      </div>
                    </dl>
                    {product.quota.nextAllowedAt && (
                      <p className="text-xs text-slate-500">
                        Lượt tiếp theo: {dateLabel(product.quota.nextAllowedAt)}
                      </p>
                    )}
                    {product.quota.carrierReported && (
                      <p className="text-xs text-slate-500">
                        Hãng báo còn{" "}
                        {product.quota.carrierReported.remainingNow} lượt trong
                        cửa sổ giới hạn đã nhận.
                      </p>
                    )}
                    {product.lastVerifiedAt && (
                      <p className="text-xs text-slate-500">
                        Xác minh: {dateLabel(product.lastVerifiedAt)}
                      </p>
                    )}
                  </article>
                ))}
              </div>
              <section
                aria-label="Quotation chính thức"
                className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3"
              >
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h3 className="font-semibold text-slate-900">
                      Quotation chính thức Hapag-Lloyd
                    </h3>
                    <p className="mt-1 text-sm text-slate-500">
                      Cho phép nhân viên chuẩn bị và xác nhận riêng từng yêu
                      cầu. Có thể tạo Quotation và gửi PDF từ hãng; không tạo
                      booking.
                    </p>
                  </div>
                  <Button
                    role="switch"
                    aria-label="Cho phép Quotation LIVE"
                    aria-checked={quotation.storedEnabled}
                    onClick={() => void save()}
                    disabled={
                      saving ||
                      loading ||
                      !quotation.canManage ||
                      (!quotation.storedEnabled &&
                        quotation.blockers.length > 0)
                    }
                    variant={quotation.storedEnabled ? "primary" : "secondary"}
                    className="shrink-0 min-w-16"
                  >
                    {saving
                      ? "Đang lưu…"
                      : quotation.storedEnabled
                        ? "Bật"
                        : "Tắt"}
                  </Button>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Pill
                    tone={quotation.effectiveEnabled ? "success" : "neutral"}
                  >
                    {quotation.effectiveEnabled
                      ? "Được phép theo môi trường hiện tại"
                      : "Đang khóa thao tác LIVE"}
                  </Pill>
                  <Pill
                    tone={
                      quotation.entitlement === "VERIFIED"
                        ? "success"
                        : "neutral"
                    }
                  >
                    Quyền tạo Quotation:{" "}
                    {quotation.entitlement === "VERIFIED"
                      ? "đã xác minh"
                      : quotation.entitlement === "UNAVAILABLE"
                        ? "hãng chưa cấp quyền / không khả dụng"
                        : "chưa xác minh"}
                  </Pill>
                </div>
                <p className="text-xs text-slate-500">
                  Quyền Prices không tự chứng minh quyền tạo Quotation. Quyền
                  tạo Quotation chỉ được xác minh sau một Quotation thành công
                  trong cùng cấu hình, ở lần chạy server hiện tại.
                </p>
                {!quotation.canManage && (
                  <p className="flex items-start gap-2 text-sm text-slate-600">
                    <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0" />
                    Chỉ quản trị nằm trong danh sách được Owner chỉ định mới
                    được đổi cài đặt này.
                  </p>
                )}
                {quotation.blockers.length > 0 && (
                  <div className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
                    <p className="font-medium">Điều kiện còn thiếu</p>
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      {quotation.blockers.map((blocker) => (
                        <li key={blocker}>{blocker}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {saved && (
                  <p
                    role="status"
                    className="flex items-center gap-2 text-sm text-emerald-700"
                  >
                    <Check className="h-4 w-4" />
                    Đã lưu trên server. Không có yêu cầu nào gửi tới hãng.
                  </p>
                )}
                {quotation.updatedAt && (
                  <p className="text-xs text-slate-500">
                    Cài đặt lưu lúc {dateLabel(quotation.updatedAt)}.
                  </p>
                )}
                <p className="text-xs text-slate-500">
                  Bật/tắt không đổi TEST sang LIVE, không gọi API hãng và không
                  tự gửi Quotation. Mỗi lần tạo vẫn cần offer hợp lệ và nhân
                  viên xem lại, xác nhận.
                </p>
              </section>
              <section
                className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-3"
                aria-label="Truy cập tracking thực"
              >
                <h3 className="font-semibold text-slate-900">
                  Dữ liệu tracking thực
                </h3>
                <p className="text-sm text-slate-600">
                  Vào Booking &amp; lô hàng, gắn mã booking, B/L hoặc container,
                  rồi chọn cập nhật từ hãng. Chỉ thao tác cập nhật chủ động mới
                  gọi Track &amp; Trace; xem cài đặt không tiêu quota.
                </p>
                <p className="text-xs text-slate-500">
                  Nguồn thực cần dữ liệu nghiệp vụ LIVE,
                  HAPAG_LLOYD_TRACKING_MODE=LIVE và thông tin truy cập Track
                  &amp; Trace được hãng cấp quyền. Owner cấu hình các điều kiện
                  này trên server; TEST luôn giữ cách ly. Tracking không phụ
                  thuộc công tắc Quotation.
                </p>
                <Button variant="secondary" onClick={onOpenTracking}>
                  Đến Booking &amp; lô hàng
                </Button>
              </section>
              <p className="text-xs text-slate-400">
                Đọc trạng thái: {dateLabel(settings.observedAt)}. Quota dùng
                chung trên server, theo 24 giờ gần nhất.
              </p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
