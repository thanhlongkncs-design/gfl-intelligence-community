import { useEffect, useState } from "react";
import { Check, LockKeyhole } from "lucide-react";
import type { CarrierIntegrationSettings, CarrierMode, CarrierProductId } from "@shared/carrierCore";
import { api } from "../api/operationsApi";
import { Button, Field, Notice, Select } from "./ui";

type Draft = CarrierMode | "ENV";
const PRODUCT_LABEL: Record<CarrierProductId, string> = {
  SCHEDULES: "Lịch tàu",
  PRICES: "Giá cước",
  TRACKING: "Theo dõi lô hàng",
};
const MODE_LABEL: Record<CarrierMode, string> = { LIVE: "Dữ liệu thật", MOCK: "Dữ liệu mẫu" };

/**
 * Admin-only choice of real or sample data per carrier feature. Saving only changes what the next
 * staff-initiated lookup uses; it never contacts the carrier. Login details are configured on the server.
 */
export function CarrierRuntimeSettings({
  settings,
  onSettings,
}: {
  settings: CarrierIntegrationSettings;
  onSettings: (next: CarrierIntegrationSettings) => void;
}) {
  const runtime = settings.runtime;
  const editable = settings.quotation.canManage && !runtime.locked;
  const fromRuntime = (): Record<CarrierProductId, Draft> => ({
    SCHEDULES: runtime.modes.find((m) => m.id === "SCHEDULES")!.stored ?? "ENV",
    PRICES: runtime.modes.find((m) => m.id === "PRICES")!.stored ?? "ENV",
    TRACKING: runtime.modes.find((m) => m.id === "TRACKING")!.stored ?? "ENV",
  });
  const [modes, setModes] = useState(fromRuntime);
  const storedBackground = (): "ENV" | "ON" | "OFF" =>
    runtime.backgroundMonitoring?.stored === true ? "ON" : runtime.backgroundMonitoring?.stored === false ? "OFF" : "ENV";
  const [background, setBackground] = useState(storedBackground);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  // A newer saved version (another window, or our own save) resets the drafts to what is stored.
  useEffect(() => {
    setModes(fromRuntime());
    setBackground(storedBackground());
  }, [runtime.version]);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setDone("");
    try {
      onSettings(
        await api<CarrierIntegrationSettings>("carriers/HLCU/runtime", "PUT", {
          version: runtime.version,
          schedulesMode: modes.SCHEDULES === "ENV" ? null : modes.SCHEDULES,
          pricesMode: modes.PRICES === "ENV" ? null : modes.PRICES,
          trackingMode: modes.TRACKING === "ENV" ? null : modes.TRACKING,
          accountEmail: runtime.account.stored, // tài khoản khách hàng do server quản lý, giữ nguyên
          backgroundMonitoring: background === "ENV" ? null : background === "ON",
        }),
      );
      setDone("Đã lưu. Việc lưu không gửi yêu cầu nào tới hãng tàu.");
    } catch (e) {
      setError(`${e instanceof Error ? e.message : "Chưa lưu được."} Hãy tải lại trang nếu cửa sổ khác vừa đổi cài đặt.`);
    } finally {
      setBusy(false);
    }
  };
  const modeHelp = (id: CarrierProductId) => {
    const m = runtime.modes.find((x) => x.id === id)!;
    return `Đang dùng: ${MODE_LABEL[m.effective as CarrierMode] ?? m.effective}`;
  };

  return (
    <section
      aria-label="Quản trị cấu hình hãng tàu"
      className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 space-y-4"
    >
      <div>
        <h3 className="font-semibold text-slate-900">Nguồn dữ liệu hãng tàu</h3>
        <p className="mt-1 text-sm text-slate-500">
          Chọn dùng dữ liệu thật hay dữ liệu mẫu cho từng chức năng. Chỉ khi nhân viên chủ động tra cứu thì hệ thống mới hỏi hãng tàu.
        </p>
      </div>
      {runtime.locked && <Notice tone="info">{runtime.lockedReason}</Notice>}
      {!runtime.locked && !settings.quotation.canManage && (
        <p className="flex items-start gap-2 text-sm text-slate-600">
          <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0" />
          Chỉ quản trị viên được chỉ định mới đổi được mục này.
        </p>
      )}
      {!runtime.liveAllowed && runtime.liveBlocker && <Notice tone="warning">{runtime.liveBlocker}</Notice>}
      {error && (
        <div role="alert">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
      {done && (
        <p role="status" className="flex items-start gap-2 text-sm text-emerald-700">
          <Check className="mt-0.5 h-4 w-4 shrink-0" />
          {done}
        </p>
      )}
      <form
        aria-label="Nguồn dữ liệu"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {(Object.keys(PRODUCT_LABEL) as CarrierProductId[]).map((id) => (
            <Field key={id} label={PRODUCT_LABEL[id]} hint={modeHelp(id)}>
              <Select
                aria-label={`Nguồn ${PRODUCT_LABEL[id]}`}
                value={modes[id]}
                disabled={!editable || busy}
                onChange={(e) => setModes({ ...modes, [id]: e.target.value as Draft })}
              >
                <option value="ENV">Theo cấu hình server</option>
                <option value="MOCK">Dữ liệu mẫu</option>
                <option value="LIVE" disabled={!runtime.liveAllowed}>
                  Dữ liệu thật
                </option>
              </Select>
            </Field>
          ))}
          <Field
            label="Tự kiểm tra mục theo dõi"
            help="Bộ chạy nền tự gọi hãng tàu (LIVE) theo chu kỳ của mục theo dõi. Tắt thì nhân viên vẫn kiểm tra khi bấm."
            hint={
              runtime.liveAllowed
                ? `Đang: ${runtime.backgroundMonitoring?.effective ? "bật" : "tắt"}`
                : "Dữ liệu TEST luôn kiểm tra bằng dữ liệu mẫu."
            }
          >
            <Select
              aria-label="Tự kiểm tra mục theo dõi bằng dữ liệu thật"
              value={background}
              disabled={!editable || busy}
              onChange={(e) => setBackground(e.target.value as "ENV" | "ON" | "OFF")}
            >
              <option value="ENV">Theo cấu hình server</option>
              <option value="OFF">Tắt</option>
              <option value="ON" disabled={!runtime.liveAllowed}>
                Bật (gọi hãng tàu)
              </option>
            </Select>
          </Field>
        </div>
        <Button type="submit" variant="primary" disabled={!editable || busy}>
          {busy ? "Đang lưu…" : "Lưu thay đổi"}
        </Button>
      </form>
    </section>
  );
}
