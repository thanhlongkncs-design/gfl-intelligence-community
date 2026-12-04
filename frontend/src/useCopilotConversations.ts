import { useEffect, useRef, useState } from "react";
import type { OperationalCopilotRefs } from "@shared/operations";
import {
  emptyChatDraft,
  type ChatDraft,
  type ChatMessage,
  type ChatThread,
} from "@shared/conversations";
import type { AiProposal } from "@shared/aiProposals";
import { api, uploadAiFile } from "./api/operationsApi";

type View = {
  thread: ChatThread;
  messages: ChatMessage[];
  next: string | null;
  loaded: boolean;
  dirty: boolean;
  uploading: boolean;
  error: string;
  conflict: boolean;
};
type State = {
  items: ChatThread[];
  views: Record<string, View>;
  active: string;
  namespace: string;
  loading: boolean;
  changing: boolean;
  error: string;
  next: string | null;
  archived: boolean;
};
const initial = (): State => ({
  items: [],
  views: {},
  active: "",
  namespace: "",
  loading: true,
  changing: false,
  error: "",
  next: null,
  archived: false,
});
const path = (id: string) => `copilot/threads/${id}`;
const messageError = (e: unknown) =>
  e instanceof Error ? e.message : "Chưa hoàn tất. Vui lòng thử lại.";
function storage(
  action: "get" | "set" | "remove",
  key: string,
  value?: unknown,
) {
  try {
    if (action === "get")
      return JSON.parse(sessionStorage.getItem(key) || "null");
    if (action === "set") sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    /* Private browsing may disable storage. */
  }
}
/** Server owns history and pending turns. Local backup holds only unacknowledged drafts. */
export function useCopilotConversations(scope: string) {
  const [state, setState] = useState<State>(initial),
    live = useRef(state),
    generation = useRef(0);
  const selection = useRef(0),
    listing = useRef(0);
  const scrollPositions = useRef(new Map<string, number>());
  const sending = useRef(new Set<string>());
  const pumps = useRef(new Map<string, Promise<void>>()),
    timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const update = (fn: (s: State) => State) => {
    const next = fn(live.current);
    live.current = next;
    setState(next);
  };
  const changeView = (id: string, fn: (v: View) => View) =>
    update((s) =>
      s.views[id] ? { ...s, views: { ...s.views, [id]: fn(s.views[id]) } } : s,
    );
  const backupKey = (id: string) => `${live.current.namespace}:draft:${id}`;
  const scrollKey = (id: string) => `${live.current.namespace}:scroll:${id}`;
  const getScroll = (id: string) => {
    const key = scrollKey(id),
      saved = scrollPositions.current.get(key) ?? storage("get", key);
    return typeof saved === "number" && Number.isFinite(saved) && saved >= 0
      ? saved
      : 0;
  };
  const setScroll = (id: string, top: number) => {
    if (!live.current.views[id] || !Number.isFinite(top) || top < 0) return;
    const key = scrollKey(id);
    scrollPositions.current.set(key, top);
    storage("set", key, top);
  };
  const remember = (id: string) => {
    const v = live.current.views[id];
    if (v)
      storage("set", backupKey(id), {
        draft: v.thread.draft,
        version: v.thread.draftVersion,
      });
  };
  const acceptThread = (thread: ChatThread) =>
    update((s) => ({
      ...s,
      archived: false,
      items: [
        thread,
        ...s.items.filter((t) => t.id !== thread.id && !t.archived),
      ],
    }));
  const flush = async (id: string): Promise<void> => {
    const running = pumps.current.get(id);
    if (running) {
      await running;
      if (live.current.views[id]?.dirty && !live.current.views[id]?.conflict)
        return flush(id);
      return;
    }
    const gen = generation.current;
    const run = (async () => {
      while (gen === generation.current) {
        const v = live.current.views[id];
        if (!v?.dirty || v.conflict) return;
        const draft = v.thread.draft,
          version = v.thread.draftVersion;
        try {
          const saved = await api<ChatThread>(path(id), "PATCH", {
            draft,
            draftVersion: version,
          });
          if (gen !== generation.current) return;
          changeView(id, (current) => ({
            ...current,
            thread: { ...current.thread, draftVersion: saved.draftVersion },
            dirty: current.thread.draft !== draft,
            error: "",
            conflict: false,
          }));
          if (!live.current.views[id]?.dirty) storage("remove", backupKey(id));
          else remember(id);
        } catch (e) {
          if (gen === generation.current)
            changeView(id, (current) => ({
              ...current,
              error: messageError(e),
              conflict: (e as any)?.status === 409,
            }));
          throw e;
        }
      }
    })();
    pumps.current.set(id, run);
    try {
      await run;
    } finally {
      if (pumps.current.get(id) === run) pumps.current.delete(id);
    }
  };
  const edit = (id: string, patch: Partial<ChatDraft>) => {
    const current = live.current.views[id]?.thread.draft;
    if (
      !current ||
      Object.entries(patch).every(
        ([key, value]) => current[key as keyof ChatDraft] === value,
      )
    )
      return;
    changeView(id, (v) => ({
      ...v,
      thread: { ...v.thread, draft: { ...v.thread.draft, ...patch } },
      dirty: true,
    }));
    remember(id);
    clearTimeout(timers.current.get(id));
    timers.current.set(
      id,
      setTimeout(() => {
        void flush(id).catch(() => {});
      }, 450),
    );
  };
  const open = async (id: string, activate = true) => {
    const gen = generation.current;
    if (activate) {
      selection.current++;
    }
    if (activate)
      update((s) => ({ ...s, active: id, changing: true, error: "" }));
    try {
      if (activate)
        localStorage.setItem(`${live.current.namespace}:active`, id);
    } catch {}
    try {
      const data = await api<{
        thread: ChatThread;
        messages: ChatMessage[];
        next: string | null;
      }>(path(id));
      if (gen !== generation.current) return;
      update((s) => {
        const previous = s.views[id];
        if (previous && previous.thread.draftVersion > data.thread.draftVersion)
          data.thread = {
            ...data.thread,
            draft: previous.thread.draft,
            draftVersion: previous.thread.draftVersion,
          };
        const backup = storage("get", `${s.namespace}:draft:${id}`);
        const local = previous?.dirty ? previous.thread.draft : backup?.draft;
        const conflict = Boolean(
          local &&
          (previous?.thread.draftVersion ?? backup?.version) !==
            data.thread.draftVersion,
        );
        const messages = [
          ...new Map(
            [...(previous?.messages || []), ...data.messages].map((m) => [
              m.id,
              m,
            ]),
          ).values(),
        ].sort((a, b) => a.sequence - b.sequence);
        return {
          ...s,
          changing: s.active === id ? false : s.changing,
          items:
            data.thread.archived !== s.archived
              ? s.items.filter((t) => t.id !== id)
              : s.items.some((t) => t.id === id)
                ? s.items.map((t) => (t.id === id ? data.thread : t))
                : [data.thread, ...s.items],
          views: {
            ...s.views,
            [id]: {
              thread: { ...data.thread, draft: local || data.thread.draft },
              messages,
              next: previous?.loaded ? previous.next : data.next,
              loaded: true,
              dirty: Boolean(local),
              uploading: previous?.uploading || false,
              conflict,
              error: conflict
                ? "Bản nháp khác đã được lưu ở cửa sổ khác. Nội dung của bạn được giữ; đối chiếu trước khi lưu đè."
                : previous?.error || "",
            },
          },
        };
      });
      if (live.current.views[id]?.dirty && !live.current.views[id]?.conflict)
        void flush(id).catch(() => {});
      // A request that never reached the server remains a draft, never an automatic AI retry.
      const pending = storage("get", `${live.current.namespace}:sending:${id}`);
      if (pending && !data.messages.some((m) => m.turnId === pending.id)) {
        const draft = live.current.views[id]?.thread.draft;
        const original = {
          text: pending.text,
          attachmentIds: pending.attachmentIds,
          customInput: pending.customInput || "",
        };
        if (draft) {
          if (
            !draft.text &&
            !draft.attachmentIds.length &&
            (!draft.customInput || draft.customInput === original.customInput)
          )
            edit(id, original);
          else if (
            draft.text !== original.text ||
            draft.customInput !== original.customInput ||
            JSON.stringify(draft.attachmentIds) !==
              JSON.stringify(original.attachmentIds)
          )
            edit(id, { recovery: original });
        }
      }
      if (pending) storage("remove", `${live.current.namespace}:sending:${id}`);
    } catch (e) {
      if (gen === generation.current) {
        if (activate && (e as { status?: number })?.status === 404) {
          try {
            localStorage.removeItem(`${live.current.namespace}:active`);
          } catch {}
          update((s) => ({
            ...s,
            active: s.active === id ? "" : s.active,
            changing: false,
          }));
        }
        update((s) => ({
          ...s,
          changing: s.active === id ? false : s.changing,
          error: messageError(e),
        }));
      }
    }
  };
  const create = async (context: OperationalCopilotRefs = {}) => {
    if (live.current.changing) return;
    const gen = generation.current,
      intent = ++selection.current;
    update((s) => ({ ...s, changing: true }));
    try {
      const thread = await api<ChatThread>("copilot/threads", "POST", {
        id: crypto.randomUUID(),
        context,
      });
      if (gen !== generation.current) return;
      acceptThread(thread);
      await open(thread.id, intent === selection.current);
      return thread.id;
    } catch (e) {
      if (gen === generation.current && intent === selection.current)
        update((s) => ({ ...s, changing: false, error: messageError(e) }));
    }
  };
  const list = async (archived = live.current.archived, more = false) => {
    const gen = generation.current,
      request = ++listing.current;
    const restore = !live.current.namespace;
    if (archived !== live.current.archived) more = false;
    update((s) => ({ ...s, archived, loading: true }));
    try {
      const data = await api<{
        ownerId: string;
        dataKind: string;
        items: ChatThread[];
        next: string | null;
      }>(
        `copilot/threads?archived=${archived ? "1" : "0"}${more && live.current.next ? "&before=" + live.current.next : ""}`,
      );
      if (gen !== generation.current || request !== listing.current) return;
      const namespace = `gfl-chat:${data.ownerId}:${data.dataKind}`;
      update((s) => ({
        ...s,
        namespace,
        items: more ? [...s.items, ...data.items] : data.items,
        next: data.next,
        loading: false,
        error: "",
      }));
      if (
        restore &&
        !live.current.active &&
        !live.current.changing &&
        !archived
      ) {
        let selected = "";
        try {
          selected = localStorage.getItem(`${namespace}:active`) || "";
        } catch {}
        if (selected) await open(selected);
        if (!live.current.active && data.items[0]) await open(data.items[0].id);
      }
    } catch (e) {
      if (gen === generation.current && request === listing.current)
        update((s) => ({ ...s, loading: false, error: messageError(e) }));
    }
  };
  useEffect(() => {
    generation.current++;
    update(() => initial());
    void list();
    const leaving = () => {
      for (const id of Object.keys(live.current.views)) {
        if (live.current.views[id].dirty) remember(id);
      }
    };
    window.addEventListener("pagehide", leaving);
    return () => {
      generation.current++;
      window.removeEventListener("pagehide", leaving);
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
      pumps.current.clear();
      sending.current.clear();
      scrollPositions.current.clear();
      // Unacknowledged drafts remain tab-scoped under the server owner/kind.
      // Another account never opens this namespace; reload/login can recover input.
    };
  }, [scope]);
  useEffect(() => {
    const timer = setInterval(() => {
      for (const [id, v] of Object.entries(live.current.views))
        if (v.messages.some((m) => m.status === "pending")) void refresh(id);
    }, 1800);
    return () => clearInterval(timer);
  }, [scope]);
  const refresh = async (id: string) => {
    const gen = generation.current;
    try {
      const data = await api<{ thread: ChatThread; messages: ChatMessage[] }>(
        path(id),
      );
      if (gen !== generation.current) return;
      changeView(id, (v) => ({
        ...v,
        messages: [
          ...new Map(
            [
              ...v.messages.filter(
                (m) =>
                  !m.id.startsWith("pending:") ||
                  !data.messages.some((saved) => saved.turnId === m.turnId),
              ),
              ...data.messages,
            ].map((m) => [m.id, m]),
          ).values(),
        ].sort((a, b) => a.sequence - b.sequence),
      }));
    } catch {
      if (gen === generation.current)
        changeView(id, (v) => ({
          ...v,
          error:
            "Chưa tải được trạng thái đã lưu. Kiểm tra kết nối rồi tải lại; GFL AI không tự gửi lại tin nhắn.",
        }));
    }
  };
  const send = async (
    id: string,
    options: Record<string, unknown>,
    retry?: ChatMessage,
  ) => {
    const v = live.current.views[id];
    if (
      !v ||
      v.uploading ||
      v.conflict ||
      sending.current.has(id) ||
      v.messages.some((m) => m.status === "pending")
    )
      return;
    const gen = generation.current;
    const user = retry
      ? v.messages.find((m) => m.turnId === retry.turnId && m.sender === "user")
      : undefined;
    const request = retry
      ? {
          id: retry.turnId,
          text: user?.text || "",
          attachmentIds: user?.attachmentIds || [],
          ...user?.response?.request,
          retry: true,
        }
      : {
          id: crypto.randomUUID(),
          text: v.thread.draft.text,
          attachmentIds: v.thread.draft.attachmentIds,
          customInput: v.thread.draft.customInput,
          ...options,
        };
    if (!request.text.trim() && !request.attachmentIds.length) return;
    sending.current.add(id);
    try {
      const now = new Date().toISOString(),
        seq = Math.max(0, ...v.messages.map((m) => m.sequence)) + 1;
      changeView(id, (current) => ({
        ...current,
        error: "",
        messages: retry
          ? current.messages.map((m) =>
              m.id === retry.id ? { ...m, status: "pending" } : m,
            )
          : [
              ...current.messages,
              {
                id: request.id,
                turnId: request.id,
                sequence: seq,
                sender: "user",
                text: request.text,
                attachmentIds: request.attachmentIds,
                status: "complete",
                attempt: 1,
                createdAt: now,
                response: { request: options },
              },
              {
                id: `pending:${request.id}`,
                turnId: request.id,
                sequence: seq + 1,
                sender: "assistant",
                text: "",
                attachmentIds: [],
                status: "pending",
                attempt: 1,
                createdAt: now,
              },
            ],
      }));
      await flush(id);
      if (gen !== generation.current) return;
      if (live.current.views[id]?.dirty)
        throw new Error(
          "Bản nháp chưa lưu xong. Đối chiếu phiên bản trước khi gửi.",
        );
      storage("set", `${live.current.namespace}:sending:${id}`, request);
      if (!retry) {
        const current = live.current.views[id]?.thread.draft;
        if (current)
          edit(id, {
            ...(current.text === request.text ? { text: "" } : {}),
            ...(JSON.stringify(current.attachmentIds) ===
            JSON.stringify(request.attachmentIds)
              ? { attachmentIds: [] }
              : {}),
          });
      }
      const answer = await api<ChatMessage>(
        path(id) + "/messages",
        "POST",
        request,
      );
      if (gen !== generation.current) return;
      storage("remove", `${live.current.namespace}:sending:${id}`);
      changeView(id, (current) => ({
        ...current,
        messages: [
          ...current.messages.filter(
            (m) => !m.id.startsWith("pending:") && m.id !== answer.id,
          ),
          ...(answer.id ? [answer] : []),
        ].sort((a, b) => a.sequence - b.sequence),
      }));
      await refresh(id);
      void list();
    } catch (e) {
      if (gen !== generation.current) return;
      changeView(id, (current) => ({
        ...current,
        error:
          messageError(e) +
          " Nội dung đã được giữ. Kiểm tra trạng thái trước khi thử lại.",
        messages: current.messages.filter(
          (m) => !m.id.startsWith("pending:") && (retry || m.id !== request.id),
        ),
      }));
      await open(id, false);
    } finally {
      if (gen === generation.current) sending.current.delete(id);
    }
  };
  const upload = async (id: string, files: File[]) => {
    const gen = generation.current,
      v = live.current.views[id];
    if (
      !v ||
      v.uploading ||
      v.thread.draft.attachmentIds.length + files.length > 4
    )
      return;
    changeView(id, (current) => ({
      ...current,
      uploading: true,
      error: "",
    }));
    try {
      for (const file of files) {
        const uploaded = await uploadAiFile(file);
        if (gen !== generation.current || !live.current.views[id]) return;
        edit(id, {
          attachmentIds: [
            ...live.current.views[id].thread.draft.attachmentIds,
            uploaded.id,
          ],
        });
      }
    } catch (e) {
      if (gen === generation.current)
        changeView(id, (current) => ({ ...current, error: messageError(e) }));
    } finally {
      if (gen === generation.current)
        changeView(id, (current) => ({ ...current, uploading: false }));
    }
  };
  const manage = async (
    id: string,
    patch: { title?: string; archived?: boolean } | null,
  ) => {
    const gen = generation.current;
    try {
      if (patch) {
        const thread = await api<ChatThread>(path(id), "PATCH", patch);
        if (gen !== generation.current) return;
        changeView(id, (v) => ({
          ...v,
          thread: {
            ...v.thread,
            title: thread.title,
            archived: thread.archived,
            updatedAt: thread.updatedAt,
          },
        }));
      } else {
        await api(path(id), "DELETE");
        if (gen !== generation.current) return;
        storage("remove", backupKey(id));
        storage("remove", scrollKey(id));
        scrollPositions.current.delete(scrollKey(id));
        try {
          if (localStorage.getItem(`${live.current.namespace}:active`) === id)
            localStorage.removeItem(`${live.current.namespace}:active`);
        } catch {}
        update((s) => {
          const views = { ...s.views };
          delete views[id];
          return { ...s, views, active: s.active === id ? "" : s.active };
        });
      }
      await list();
    } catch (e) {
      if (gen === generation.current)
        update((s) => ({ ...s, error: messageError(e) }));
    }
  };
  const older = async (id: string) => {
    const v = live.current.views[id],
      gen = generation.current;
    if (!v?.next) return;
    try {
      const data = await api<{ messages: ChatMessage[]; next: string | null }>(
        `${path(id)}?before=${v.next}`,
      );
      if (gen === generation.current)
        changeView(id, (current) => ({
          ...current,
          next: data.next,
          messages: [
            ...new Map(
              [...data.messages, ...current.messages].map((m) => [m.id, m]),
            ).values(),
          ].sort((a, b) => a.sequence - b.sequence),
        }));
    } catch (e) {
      if (gen === generation.current)
        changeView(id, (current) => ({ ...current, error: messageError(e) }));
    }
  };
  const resolveDraft = async (id: string) => {
    const gen = generation.current;
    try {
      const { thread } = await api<{ thread: ChatThread }>(path(id));
      if (gen !== generation.current) return;
      changeView(id, (v) => ({
        ...v,
        thread: { ...v.thread, draftVersion: thread.draftVersion },
        conflict: false,
      }));
      await flush(id);
    } catch {}
  };
  const reuseFile = (id: string, fileId: string) => {
    const view = live.current.views[id];
    if (
      !view ||
      view.thread.archived ||
      view.uploading ||
      live.current.changing ||
      view.thread.draft.attachmentIds.length >= 4 ||
      view.thread.draft.attachmentIds.includes(fileId) ||
      !view.messages.some(
        (m) => m.sender === "user" && m.attachmentIds.includes(fileId),
      ) ||
      (view.thread.draft.recovery &&
        view.messages.some((m) => m.status === "pending"))
    )
      return;
    edit(id, { attachmentIds: [...view.thread.draft.attachmentIds, fileId] });
  };
  const recoverDraft = (id: string) => {
    const draft = live.current.views[id]?.thread.draft;
    if (!draft?.recovery) return;
    const { text, attachmentIds, customInput } = draft;
    const lastSent = live.current.views[id].messages
      .filter((m) => m.sender === "user")
      .at(-1)?.response?.request?.customInput;
    edit(id, {
      ...draft.recovery,
      recovery:
        text ||
        attachmentIds.length ||
        (customInput && customInput !== lastSent)
          ? { text, attachmentIds, customInput }
          : undefined,
    });
  };
  /** A proposal card changed (edit, confirm, dismiss): replace it in place. */
  const setProposal = (id: string, proposal: AiProposal) =>
    changeView(id, (v) => ({
      ...v,
      messages: v.messages.map((m) => (m.proposal?.id === proposal.id ? { ...m, proposal } : m)),
    }));
  return {
    state,
    view: state.views[state.active],
    setProposal,
    open,
    create,
    list,
    edit,
    send,
    upload,
    manage,
    older,
    refresh,
    resolveDraft,
    getScroll,
    setScroll,
    reuseFile,
    recoverDraft,
  };
}
