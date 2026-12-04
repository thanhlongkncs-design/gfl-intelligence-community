import { useEffect, useRef, useState } from "react";
import type { PlannerSearchFilters } from "@shared/types";
import {
  applyPlannerPreset,
  departurePreferenceLabel,
  capturePresetCargo,
  parsePlannerPreset,
  type PlannerPreset,
} from "@shared/plannerPresets";
import { api } from "../api/operationsApi";
import { Button, Field, FieldRow, Input, Select, Notice, Pill } from "./ui";

export function PlannerPresets({
  filters,
  onChange,
  linked,
}: {
  filters: PlannerSearchFilters;
  onChange: (f: PlannerSearchFilters) => void;
  linked: boolean;
}) {
  const mounted = useRef(true);
  const current = useRef({ filters, onChange, linked });
  current.current = { filters, onChange, linked };
  const [presets, setPresets] = useState<PlannerPreset[]>([]);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [days, setDays] = useState(0);
  const [isDefault, setDefault] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [useCurrentCargo, setUseCurrentCargo] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const chosen = presets.find((p) => p.id === selected);
  const choose = (p?: PlannerPreset) => {
    setConfirmDelete(false);
    setUseCurrentCargo(!p);
    setSelected(p?.id || "");
    setName(p?.name || "");
    setDays(p?.departure.days ?? 0);
    setDefault(p?.isDefault ?? false);
  };
  const load = () => {
    setLoading(true);
    setError("");
    api<PlannerPreset[]>("operations/planner-presets")
      .then((rows) => {
        if (!mounted.current) return;
        setPresets(rows);
        const defaultPreset = rows.find((p) => p.isDefault);
        choose(defaultPreset);
        const {
          filters: latest,
          onChange: apply,
          linked: isLinked,
        } = current.current;
        // Initialize only an empty, unlinked Planner; tab changes never discard overrides.
        if (
          defaultPreset &&
          !isLinked &&
          latest.containerQuantity === undefined &&
          latest.cargoGrossWeightKg === undefined &&
          !latest.etdFrom &&
          !latest.etdTo &&
          !latest.latestEta
        )
          apply(applyPlannerPreset(defaultPreset, latest));
      })
      .catch((e) => {
        if (mounted.current) setError(e.message);
      })
      .finally(() => {
        if (mounted.current) setLoading(false);
      });
  };
  useEffect(() => {
    mounted.current = true;
    load();
    return () => {
      mounted.current = false;
    };
  }, []);
  const mutate = async (action: "create" | "save" | "duplicate" | "delete") => {
    setBusy(true);
    setError("");
    try {
      const deleting = action === "delete";
      const fresh = action === "create" || action === "duplicate";
      let savedName = name.trim();
      if (action === "duplicate" && chosen) {
        const base = chosen.name.slice(0, 60);
        let suffix = 1;
        do {
          savedName = `${base} (bản sao${suffix === 1 ? "" : " " + suffix})`;
          suffix++;
        } while (
          presets.some(
            (p) => p.name.toLocaleLowerCase() === savedName.toLocaleLowerCase(),
          )
        );
      }
      const body = deleting
        ? undefined
        : parsePlannerPreset({
            name: savedName,
            isDefault: fresh && action === "duplicate" ? false : isDefault,
            cargo:
              chosen && (action === "duplicate" || !useCurrentCargo)
                ? chosen.cargo
                : capturePresetCargo(filters),
            departure:
              action === "duplicate" && chosen ? chosen.departure : { days },
          });
      const rows = await api<PlannerPreset[]>(
        "operations/planner-presets" + (fresh ? "" : "/" + selected),
        fresh ? "POST" : deleting ? "DELETE" : "PUT",
        body,
      );
      setPresets(rows);
      choose(
        rows.find((p) => (fresh ? p.name === savedName : p.id === selected)) ||
          rows.find((p) => p.isDefault),
      );
      setEditing(false);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Kiểm tra tên, số lượng, trọng lượng, IMO/UN và ngày khởi hành.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      aria-label="Mẫu tìm kiếm"
      className="rounded-xl border border-slate-200 bg-white p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-semibold text-sm text-slate-900">Mẫu tìm kiếm</h2>
          <p className="text-xs text-slate-500">
            Riêng cho tài khoản · Cảng đi/đến luôn có thể thay đổi
          </p>
        </div>
        {chosen?.isDefault && <Pill tone="brand">Mặc định</Pill>}
      </div>
      {loading ? (
        <p role="status">Đang tải mẫu…</p>
      ) : (
        <FieldRow className="@2xl:grid-cols-[minmax(0,1fr)_auto]">
          <Field label="Mẫu đã lưu">
            <Select
              id="preset-selected"
              value={selected}
              onChange={(e) => {
                choose(presets.find((p) => p.id === e.target.value));
                setEditing(false);
              }}
            >
              <option value="">
                {presets.length ? "Chọn mẫu" : "Chưa có mẫu"}
              </option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.isDefault ? " · Mặc định" : ""}
                </option>
              ))}
            </Select>
          </Field>
          <Field>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={!chosen || linked || busy}
                onClick={() => {
                  try {
                    if (chosen) {
                      onChange(applyPlannerPreset(chosen, filters));
                      setError("");
                    }
                  } catch (error) {
                    setError(
                      error instanceof Error
                        ? error.message
                        : "Kiểm tra lại hàng hóa trong mẫu.",
                    );
                  }
                }}
              >
                Áp dụng
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  choose();
                  setEditing(true);
                }}
              >
                Tạo mẫu
              </Button>
              <Button
                variant="secondary"
                disabled={!chosen || busy}
                onClick={() => setEditing(!editing)}
              >
                Chỉnh sửa
              </Button>
            </div>
          </Field>
        </FieldRow>
      )}
      {linked && (
        <Notice title="Đang dùng yêu cầu khách hàng">
          Bỏ liên kết yêu cầu khách hàng trước khi áp dụng mẫu khác.
        </Notice>
      )}
      {chosen && (
        <p className="text-xs text-slate-500">
          {chosen.cargo.containerQuantity} × {chosen.cargo.equipmentType} ·{" "}
          {chosen.cargo.cargoGrossWeightKg.toLocaleString()}{" "}
          {chosen.cargo.cargoGrossWeightUnit} ·{" "}
          {departurePreferenceLabel(chosen.departure.days)}
        </p>
      )}
      {editing && (
        <div className="space-y-3 border-t border-slate-100 pt-3">
          <p className="text-xs text-slate-600">
            Chỉnh thông tin hàng hóa bên dưới, rồi lưu vào mẫu khi cần.
          </p>
          <FieldRow>
            <Field label="Tên mẫu">
              <Input
                id="preset-name"
                value={name}
                maxLength={80}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="Ngày khởi hành sớm nhất">
              <Select
                id="preset-departure"
                value={days === 0 ? "0" : days === 1 ? "1" : "custom"}
                onChange={(e) =>
                  setDays(
                    e.target.value === "custom" ? 2 : Number(e.target.value),
                  )
                }
              >
                <option value="0">Từ hôm nay</option>
                <option value="1">Từ ngày mai</option>
                <option value="custom">Sau N ngày</option>
              </Select>
            </Field>
            {days !== 0 && days !== 1 && (
              <Field label="Số ngày chờ">
                <Input
                  id="preset-days"
                  type="number"
                  min={2}
                  max={365}
                  value={Number.isNaN(days) ? "" : days}
                  onChange={(e) =>
                    setDays(
                      e.target.value === "" ? NaN : Number(e.target.value),
                    )
                  }
                />
              </Field>
            )}
          </FieldRow>
          <div className="flex flex-wrap gap-x-6">
            <label className="gfl-check">
              <input
                type="checkbox"
                checked={useCurrentCargo}
                onChange={(e) => setUseCurrentCargo(e.target.checked)}
              />
              Dùng thông tin hàng hóa đang nhập
            </label>
            <label className="gfl-check">
              <input
                type="checkbox"
                checked={isDefault}
                disabled={Boolean(chosen?.isDefault)}
                title="Chọn mẫu khác làm mặc định để chuyển mặc định."
                onChange={(e) => setDefault(e.target.checked)}
              />
              Mặc định
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={busy || linked}
              onClick={() => mutate(chosen ? "save" : "create")}
            >
              Lưu mẫu
            </Button>
            {chosen && (
              <>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => mutate("duplicate")}
                >
                  Nhân bản
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  Xóa mẫu
                </Button>
              </>
            )}
            <Button
              variant="secondary"
              onClick={() => {
                setEditing(false);
                setConfirmDelete(false);
              }}
            >
              Hủy
            </Button>
          </div>
        </div>
      )}
      {confirmDelete && chosen && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-xs text-slate-700"
        >
          Xóa mẫu “{chosen.name}”?
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => mutate("delete")}
          >
            Xác nhận xóa
          </Button>
          <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
            Giữ lại
          </Button>
        </div>
      )}
      {error && (
        <div role="alert" className="text-sm text-red-700">
          {error}
          {loading === false && presets.length === 0 && (
            <Button variant="secondary" onClick={load}>
              Thử lại
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
