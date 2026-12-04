import { useCallback, useEffect, useRef, useState } from "react";
import {
  resetChangedConfirmations,
  confirmationsForDraft,
  type Confirmations,
} from "@shared/operations";
import type { Customer, OperationalRequest, Contact } from "@shared/operations";
import type { SmartEmailRequest } from "@shared/types";
import { api, requestPayload, setRecordVisibility } from "./api/operationsApi";

/** Server records are authoritative; the local copy is an explicit unsaved editing draft only. */
export function useOperationalRequests(enabled: boolean) {
  const persisted = useRef(new Map<string, OperationalRequest>());
  const [hidden, setHidden] = useState(false);
  const [visibilityFeedback,setVisibilityFeedback] = useState('');
  const [requests, setRequests] = useState<OperationalRequest[]>([]),
    [customers, setCustomers] = useState<Customer[]>([]);
  const [customerId, setCustomerId] = useState(""),
    [contacts, setContacts] = useState<Contact[]>([]),
    [contactId, setContactId] = useState("");
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [loaded, setLoaded] = useState(false),
    [dirty, setDirty] = useState<string[]>([]);
  const refresh = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const [rows, people] = await Promise.all([
        api<OperationalRequest[]>(`operations/requests?visibility=${hidden ? 'hidden' : 'visible'}`),
        api<Customer[]>("operations/customers"),
      ]);
      persisted.current = new Map(rows.map((row) => [row.id, row]));
      setRequests(rows);
      setCustomers(people);
      setCustomerId((previous) =>
        people.some((c) => c.id === previous) ? previous : people.length === 1 ? people[0].id : "",
      );
      setDirty([]);
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không thể kết nối máy chủ.");
    } finally {
      setBusy(false);
    }
  }, [hidden]);
  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh]);
  useEffect(() => {
    if (!enabled || !customerId) {
      setContacts([]);
      return;
    }
    let active = true;
    setContactId("");
    setContacts([]);
    api<Contact[]>(`operations/customers/${customerId}/contacts`)
      .then((rows) => {
        if (active) setContacts(rows);
      })
      .catch((e) => {
        if (active)
          setError(
            e instanceof Error ? e.message : "Không thể kết nối máy chủ.",
          );
      });
    return () => {
      active = false;
    };
  }, [enabled, customerId]);
  const update = (r: SmartEmailRequest) => {
    setRequests((previous) =>
      previous.map((old) => {
        if (old.id !== r.id) return old;
        const next = r as OperationalRequest;
        const confirmations = resetChangedConfirmations(
          next.confirmations,
          old.extracted,
          next.extracted,
          old.emailBody !== next.emailBody,
        );
        return { ...old, ...r, confirmations };
      }),
    );
    setDirty((previous) => [...new Set([...previous, r.id])]);
  };
  const write = async (
    row: OperationalRequest,
    confirmations: Confirmations,
    reviewed = false,
  ) => {
    setBusy(true);
    setError("");
    try {
      const saved = await api<OperationalRequest>(
        `operations/requests/${row.id}`,
        "PUT",
        { ...requestPayload(row), confirmations, version: row.version, reviewed },
      );
      persisted.current.set(saved.id, saved);
      setRequests((previous) =>
        previous.map((old) => (old.id === saved.id ? saved : old)),
      );
      setDirty((previous) => previous.filter((id) => id !== saved.id));
      return saved;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không thể lưu dữ liệu.");
      throw e;
    } finally {
      setBusy(false);
    }
  };
  const save = (r: SmartEmailRequest) => {
    const row = r as OperationalRequest;
    return write(
      row,
      confirmationsForDraft(persisted.current.get(row.id), row),
    );
  };
  const saveReviewed = (r: SmartEmailRequest, desired: Confirmations) =>
    write(r as OperationalRequest, desired, true);
  const create = async (
    r: SmartEmailRequest,
    confirmations?: Confirmations,
  ) => {
    setBusy(true);
    setError("");
    try {
      const saved = await api<OperationalRequest>(
        "operations/requests",
        "POST",
        {
          id: r.id,
          customerId: customerId || null,
          contactId: customerId ? contactId || null : null,
          subject: r.subject,
          emailBody: r.emailBody,
          attachmentIds:r.attachmentIds || [],
          status: r.status,
          extracted: r.extracted,
          confirmations: confirmations || {},
          reviewed: confirmations !== undefined,
        },
      );
      persisted.current.set(saved.id, saved);
      setRequests((previous) => [saved, ...previous.filter(row => row.id !== saved.id)]);
      if (hidden) setHidden(false);
      return saved;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Không thể lưu dữ liệu.");
      throw e;
    } finally {
      setBusy(false);
    }
  };
  return {
    hidden, setHidden,
    visibilityFeedback,
    changeVisibility: async (ids:string[], value:boolean) => {
      const at=location.hash;
      setError('');setVisibilityFeedback('');setBusy(true);
      try {
        await setRecordVisibility('REQUEST',ids,value);
        if(location.hash===at && ids.includes(new URLSearchParams(at.slice(1)).get('request')||''))history.replaceState(null,'',location.pathname+location.search);
        await refresh();setVisibilityFeedback(value ? 'Đã xóa yêu cầu khỏi danh sách của bạn; liên kết và lịch sử được giữ.' : 'Đã khôi phục yêu cầu.');
      }
      catch(e) { setError(e instanceof Error ? e.message : 'Chưa đổi được hiển thị.'); throw e; }
      finally { setBusy(false); }
    },
    requests,
    customers,
    customerId,
    setCustomerId: (id:string) => {
      // Clear the previous customer's contact immediately, before the next fetch.
      setContactId('');
      setContacts([]);
      setCustomerId(id);
    },
    contacts,
    setContacts,
    contactId,
    setContactId,
    error,
    setError,
    busy,
    loaded,
    dirty,
    refresh,
    update,
    save,
    saveReviewed,
    create,
  };
}
export type OperationsState = ReturnType<typeof useOperationalRequests>;
