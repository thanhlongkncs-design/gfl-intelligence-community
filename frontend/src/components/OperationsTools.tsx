import { Button, Field, Input, Select, Textarea, VisibilityFilter, ActionBar, DeleteRestoreButton } from "./ui";
import React, { useEffect, useState } from "react";
import type {
  Customer,
  OperationalRequest,
  OperationalCopilotRefs,
} from "@shared/operations";
import type { OperationsState } from "../useOperationalRequests";
import { api } from "../api/operationsApi";
import { PageHeader, Notice } from "./ui";

/** One controlled selection, rendered in the editor while composing a new RFQ. */
export function RequestCustomerSelection({
  state,
  className = '',
}: {state:OperationsState; className?:string}) {
  return (
    <div className={`grid gap-3 ${className}`}>
      <Field label="Khách hàng cho yêu cầu mới">
        <Select
          id="rfq-customer"
          aria-label="Khách hàng cho yêu cầu mới"
          disabled={state.busy}
          value={state.customerId}
          onChange={e => state.setCustomerId(e.target.value)}
        >
          <option value="">Chưa gán khách hàng (gán sau)</option>
          {state.customers.map(c => <option key={c.id} value={c.id}>{c.name} · {c.dataKind}</option>)}
        </Select>
      </Field>
      <Field label="Liên hệ cho yêu cầu mới">
        <Select
          disabled={state.busy || !state.customerId}
          value={state.contactId}
          onChange={e => state.setContactId(e.target.value)}
        >
          <option value="">Không chọn</option>
          {state.contacts.map(c => <option key={c.id} value={c.id}>{c.name} {c.email}</option>)}
        </Select>
      </Field>
    </div>
  );
}

export function OperationsTools({
  state,
  selected,
  composing = false,
  onCopilot,
}: {
  state: OperationsState;
  selected?: OperationalRequest;
  composing?: boolean;
  onCopilot?: (refs: OperationalCopilotRefs, open?: boolean) => void;
}) {
  const [editing, setEditing] = useState<Customer | null>(null),
    [history, setHistory] = useState<any[] | null>(null);
  useEffect(() => {
    setHistory(null);
  }, [selected?.id]);
  const perform = async (fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      state.setError(
        e instanceof Error ? e.message : "Không thể kết nối máy chủ.",
      );
    }
  };
  return (
    <section className="gfl-workspace !pb-0 space-y-3">
      <PageHeader
        title="Yêu cầu khách hàng"
        description="Khách hàng, email nguồn và thông tin hàng hóa đã được nhân viên rà soát."
      />
      {state.error && (
        <div role="alert">
          <Notice
            tone="danger"
            action={
              <Button
                onClick={() => {
                  if (
                    !state.dirty.length ||
                    confirm("Tải lại sẽ bỏ các thay đổi chưa lưu. Tiếp tục?")
                  )
                    void state.refresh();
                }}
              >
                Tải lại bản mới
              </Button>
            }
          >
            {state.error}
          </Notice>
        </div>
      )}
      {!state.loaded && !state.error && <p role="status">Đang tải dữ liệu…</p>}
      {state.visibilityFeedback && <p role="status" className="text-sm text-slate-600">{state.visibilityFeedback}</p>}
      <div className="flex flex-wrap justify-between items-center gap-2 text-sm">
        <VisibilityFilter hidden={state.hidden} disabled={state.busy} onChange={value=>{
          if (!state.dirty.length || confirm('Đổi danh sách sẽ bỏ chỉnh sửa chưa lưu. Tiếp tục?')) {
            window.history.replaceState(null,'',location.pathname+location.search);state.setHidden(value);
          }
        }} />
        <span>
          {state.customers.length} khách hàng · {state.requests.length} yêu cầu{" "}
          {state.dirty.length > 0 && "· Có thay đổi chưa lưu"}
        </span>
        <Button
          disabled={state.busy}
          
          onClick={() => {
            if (
              !state.dirty.length ||
              confirm("Tải lại sẽ bỏ các thay đổi chưa lưu. Tiếp tục?")
            )
              void state.refresh();
          }}
        >
          Làm mới danh sách
        </Button>
      </div>
      {(selected || (onCopilot && state.customerId)) && (
        <ActionBar
          end={
            selected && (
              <DeleteRestoreButton
                hidden={state.hidden}
                disabled={state.busy}
                onClick={() => {
                  if (state.dirty.length && !confirm("Đổi hiển thị sẽ bỏ chỉnh sửa chưa lưu. Tiếp tục?")) return;
                  void perform(() => state.changeVisibility([selected.id], !state.hidden));
                }}
              />
            )
          }
        >
          {onCopilot && selected && (
            <Button variant="ai" onClick={() => onCopilot({ rfqId: selected.id, rfqVersion: selected.version })}>
              Hỏi GFL AI về yêu cầu
            </Button>
          )}
          {onCopilot && state.customerId && (
            <Button variant="ai" onClick={() => onCopilot({ customerId: state.customerId })}>
              Hỏi GFL AI về khách hàng
            </Button>
          )}
        </ActionBar>
      )}
      <details className="gfl-card !p-3">
        <summary className="cursor-pointer font-semibold text-sm">
          Khách hàng & liên hệ
        </summary>
        <div className="grid gap-4 md:grid-cols-2 mt-3">
          <div className="space-y-3">
            {!composing && <RequestCustomerSelection state={state} />}
            <Button
              
              disabled={!state.customerId}
              onClick={() =>
                setEditing(
                  state.customers.find((c) => c.id === state.customerId) ||
                    null,
                )
              }
            >
              Sửa khách hàng đã chọn
            </Button>
            <form
              className="space-y-2"
              key={state.customerId}
              onSubmit={(e) => {
                e.preventDefault();
                const form = e.currentTarget,
                  data = new FormData(form);
                void perform(async () => {
                  await api(
                    `operations/customers/${state.customerId}/contacts`,
                    "POST",
                    { name: data.get("name"), email: data.get("email") },
                  );
                  state.setContacts(
                    await api(
                      `operations/customers/${state.customerId}/contacts`,
                    ),
                  );
                  form.reset();
                });
              }}
            >
              <Field label="Tên liên hệ">
                <Input
                  name="name"
                  required
                  maxLength={200}
                />
              </Field>
              <Field label="Email liên hệ">
                <Input name="email" type="email" />
              </Field>
              <Button
                disabled={!state.customerId || state.busy} >
                Thêm liên hệ
              </Button>
            </form>
          </div>
          <form
            key={editing?.id || "new"}
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget,
                data = new FormData(form);
              void perform(async () => {
                if (state.dirty.length)
                  throw new Error(
                    "Lưu yêu cầu đang sửa trước khi cập nhật danh sách khách hàng.",
                  );
                const result = await api<Customer>(
                  editing
                    ? `operations/customers/${editing.id}`
                    : "operations/customers",
                  editing ? "PUT" : "POST",
                  {
                    name: data.get("name"),
                    notes: data.get("notes"),
                    ...(editing ? { version: editing.version } : {}),
                  },
                );
                setEditing(null);
                form.reset();
                await state.refresh();
                state.setCustomerId(result.id);
              });
            }}
          >
            <h3 className="font-semibold text-sm">
              {editing ? "Sửa khách hàng" : "Tạo khách hàng"}
            </h3>
            <Field label="Tên khách hàng">
              <Input
                name="name"
                required
                maxLength={200}
                defaultValue={editing?.name || ""}
              />
            </Field>
            <Field label="Ghi chú">
              <Textarea
                name="notes"
                maxLength={4000}
                defaultValue={editing?.notes || ""}
              />
            </Field>
            <Button variant="primary">
              {editing ? "Lưu khách hàng" : "Tạo khách hàng"}
            </Button>
            {editing && (
              <Button
                type="button"
                className="p-2 text-sm"
                onClick={() => setEditing(null)}
              >
                Hủy
              </Button>
            )}
          </form>
        </div>
      </details>
      {selected && (
        <details className="gfl-card !p-3 space-y-3">
          <summary className="cursor-pointer text-sm font-semibold">Thông tin & lịch sử yêu cầu</summary>
          <p className="text-xs text-slate-500">
            {selected.dataKind} ·{" "}
            {selected.fixtureOrigin
              ? `Nguồn mẫu: ${selected.fixtureOrigin}`
              : "Nhân viên tạo"}{" "}
            · Phiên bản {selected.version}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              
              onClick={() =>
                void perform(async () => {
                  setHistory(
                    await api(`operations/requests/${selected.id}/history`),
                  );
                })
              }
            >
              Xem lịch sử
            </Button>
          </div>
          {history && (
            <div className="max-h-48 overflow-auto text-xs space-y-2">
              <Button onClick={() => setHistory(null)}>Đóng lịch sử</Button>
              {history.map((h) => (
                <div key={h.version}>
                  Phiên bản {h.version} ·{" "}
                  {new Date(h.occurred_at).toLocaleString("vi-VN")} ·{" "}
                  {h.actor || "Dữ liệu TEST"} · {h.snapshot.subject}
                </div>
              ))}
            </div>
          )}
        </details>
      )}
    </section>
  );
}
