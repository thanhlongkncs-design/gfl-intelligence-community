import React, { useEffect, useRef, useState } from "react";
import { Paperclip, X, FileText, Loader2, Send } from "lucide-react";
import { Button, Textarea } from "./ui";
import { api } from "../api/operationsApi";
import {
  FILE_LIMITS,
  FILE_TYPES,
  type AiAttachment,
} from "@shared/conversations";

export function AIComposer({
  value,
  onChange,
  attachmentIds,
  onFiles,
  onRemove,
  uploading = false,
  error,
  disabled = false,
  onSubmit,
  submitDisabled = false,
  label = "Tin nhắn GFL AI",
  placeholder = "",
  rows = 3,
  actions,
  maxLength = 8000,
  rfqId,
  inputRef,
  id,
  "aria-describedby": describedBy,
  "aria-invalid": invalid,
}: {
  value: string;
  onChange: (text: string) => void;
  attachmentIds: string[];
  onFiles: (files: File[]) => void;
  onRemove: (id: string) => void;
  uploading?: boolean;
  error?: string;
  disabled?: boolean;
  onSubmit?: () => void;
  submitDisabled?: boolean;
  label?: string;
  placeholder?: string;
  rows?: number;
  /** Extra buttons shown beside "Đính kèm" to save vertical space. */
  actions?: React.ReactNode;
  maxLength?: number;
  rfqId?: string;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null),
    [files, setFiles] = useState<Record<string, AiAttachment>>({}),
    [fileError, setFileError] = useState("");
  useEffect(() => {
    let active = true;
    setFiles({});
    setFileError("");
    void Promise.all(
      attachmentIds.map((id) =>
        api<AiAttachment>(
          `ai/attachments/${id}?metadata=1${rfqId ? "&rfqId=" + encodeURIComponent(rfqId) : ""}`,
        )
          .then((file) => {
            if (active) setFiles((previous) => ({ ...previous, [id]: file }));
          })
          .catch(() => {
            if (active)
              setFileError(
                "Một tệp đã hết hạn hoặc không thể đọc. Xóa và chọn lại tệp trước khi gửi.",
              );
          }),
      ),
    );
    return () => {
      active = false;
    };
  }, [attachmentIds.join(","), rfqId]);
  const receive = (incoming: File[]) => {
    if (disabled || uploading) return;
    setFileError("");
    if (attachmentIds.length + incoming.length > FILE_LIMITS.count) {
      setFileError("Tối đa 4 tệp mỗi lần.");
      return;
    }
    if (
      incoming.some(
        (file) =>
          !FILE_TYPES.includes(file.type as any) ||
          file.size > FILE_LIMITS.bytes ||
          !file.size,
      )
    ) {
      setFileError("Chỉ nhận PNG, JPEG, WebP hoặc PDF, tối đa 5 MB/tệp.");
      return;
    }
    onFiles(incoming);
  };
  const url = (id: string) =>
    `/api/ai/attachments/${id}${rfqId ? "?rfqId=" + encodeURIComponent(rfqId) : ""}`;
  return (
    <div
      className="space-y-2 min-w-0"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length) {
          e.preventDefault();
          receive(Array.from(e.dataTransfer.files));
        }
      }}
    >
      <div className="rounded-xl border border-slate-300 bg-white focus-within:border-primary-600 overflow-hidden">
        <Textarea
          ref={inputRef}
          id={id}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          aria-label={label}
          rows={rows}
          value={value}
          maxLength={maxLength}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className="!border-0 !shadow-none !ring-0 resize-none !min-h-[44px] max-h-40 field-sizing-content"
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData.files);
            if (pasted.length) {
              e.preventDefault();
              receive(pasted);
            }
          }}
          onKeyDown={(e) => {
            if (
              onSubmit &&
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              if (!submitDisabled && !uploading) onSubmit();
            }
          }}
        />
        {attachmentIds.length > 0 && (
          <ul
            aria-label="Tệp đính kèm"
            className="flex flex-wrap gap-2 px-3 pb-2"
          >
            {attachmentIds.map((id) => {
              const file = files[id];
              return (
                <li
                  key={id}
                  className="relative flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 text-xs"
                >
                  {file?.mime.startsWith("image/") ? (
                    <a
                      href={url(id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Xem ${file.name}`}
                    >
                      <img
                        src={url(id)}
                        alt={file.name}
                        className="h-12 w-16 rounded object-cover"
                      />
                    </a>
                  ) : (
                    <FileText className="h-5 w-5 shrink-0 text-slate-500" />
                  )}
                  <a
                    href={url(id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 break-words text-slate-700"
                  >
                    {file?.name || "Tệp nguồn"}
                    {file?.pages ? ` · ${file.pages} trang` : ""}
                  </a>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={disabled}
                    aria-label={`Xóa tệp ${file?.name || id}`}
                    onClick={() => {
                      setFileError("");
                      onRemove(id);
                    }}
                    className="!p-1"
                  >
                    <X size={16} />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <input
            ref={picker}
            type="file"
            accept={FILE_TYPES.join(",")}
            multiple
            hidden
            disabled={disabled || uploading}
            onChange={(e) => {
              receive(Array.from(e.target.files || []));
              e.currentTarget.value = "";
            }}
            aria-label="Chọn tệp cho GFL AI"
          />
          <div className="flex flex-wrap items-center gap-1">
          <Button
              type="button"
              variant="secondary"
              onClick={() => picker.current?.click()}
              disabled={disabled || uploading}
              aria-label="Đính kèm tệp"
              className="inline-flex items-center gap-1 min-h-10"
            >
              {uploading ? (
                <Loader2 size={16} className="animate-spin" />
              ) : (
                <Paperclip size={16} />
              )}
              <span className="text-xs">
                {uploading ? "Đang tải tệp…" : "Đính kèm"}
              </span>
            </Button>
            {actions}
          </div>
          {onSubmit && (
            <Button
              type="button"
              variant="primary"
              disabled={
                disabled ||
                submitDisabled ||
                uploading ||
                (!value.trim() && !attachmentIds.length)
              }
              onClick={onSubmit}
              aria-label="Gửi tin nhắn"
              className="inline-flex min-h-11 min-w-11 items-center justify-center"
            >
              <Send size={17} />
            </Button>
          )}
        </div>
      </div>
      {(error || fileError) && (
        <p role="alert" className="text-xs text-red-700">
          {error || fileError}
        </p>
      )}
      <p className="text-[11px] text-slate-500">
        Dán ảnh hoặc kéo thả · PNG/JPEG/WebP/PDF · 5 MB/tệp, 4 tệp. Tệp chưa gửi
        hết hạn sau 24 giờ.
      </p>
    </div>
  );
}
