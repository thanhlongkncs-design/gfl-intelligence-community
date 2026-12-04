import React, { forwardRef, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  classifyPortCode,
  describeUnlocodeProblem,
  isWellFormedUnlocode,
  normalizeUnlocode,
  PORT_INPUT_MAX_LENGTH,
  searchPortDirectory,
  LOCATION_SEARCH_MIN,
  LOCATION_SEARCH_MAX,
  LOCATION_SEARCH_LIMIT,
  type LocationReference,
  type LocationSearchResult,
} from "@shared/ports";
import type { PortRef } from "@shared/types";
import { searchLocationReferences } from "../api/operationsApi";

/** A known name is a convenience label, never a provider-confirmation claim. */
export function PortCodeStatus({ code, id, className = "" }: {
  code: string;
  id?: string;
  className?: string;
}) {
  const c = classifyPortCode(code);
  if (c.kind !== "KNOWN_DIRECTORY" || !c.port) return null;
  return (
    <span id={id} data-port-status={c.kind}
      className={`block text-[11px] leading-snug text-slate-600 ${className}`}>
      {c.port.name}{c.port.country ? `, ${c.port.country}` : ""}
    </span>
  );
}

type Option =
  | { kind: "port"; port: PortRef }
  | { kind: "reference"; reference: LocationReference }
  | { kind: "custom"; code: string };
const optionCode = (o: Option) =>
  o.kind === "port" ? o.port.unlocode : o.kind === "reference" ? o.reference.code : o.code;

export interface PortPickerProps {
  id?: string;
  /** Committed, normalized code ("" when empty). */
  value: string;
  /** Called only with "" or a well-formed code — never on intermediate keystrokes. */
  onCommit: (code: string) => void;
  /** Accessible name when no visible <label for> points at `id`. */
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  /** Extra classes for the input element. */
  className?: string;
  /** Hide the inline status line (render <PortCodeStatus> elsewhere, e.g. a Field hint). */
  hideStatus?: boolean;
  /** Route-level error, shown only when no draft syntax error takes precedence. */
  validationError?: string;
  /** Demo directory override (tests). */
  directory?: PortRef[];
}

/**
 * Accessible combobox (WAI-ARIA 1.2 list autocomplete) for a POL/POD code.
 * Search the directory by name/code/country, or type a well-formed five-character
 * UN/LOCODE that is not in the directory. Typing never commits; Enter, picking an
 * option, or leaving the field with a well-formed code does.
 * Customs labels are queried on demand; they never supply PortRef metadata.
 */
export const PortPicker = forwardRef<HTMLInputElement, PortPickerProps>(
  function PortPicker(
    {
      id,
      value,
      onCommit,
      placeholder = "Tên địa điểm hoặc mã 5 ký tự",
      disabled,
      required,
      className = "",
      hideStatus,
      validationError,
      directory,
      ...aria
    },
    ref,
  ) {
    const autoId = useId();
    const inputId = id || `port-${autoId}`;
    const listId = `${inputId}-listbox`;
    // One accessible primary error for this control (draft syntax takes precedence).
    const errorId = `${inputId}-input-error`;
    const statusId = `${inputId}-status`;
    const [draft, setDraft] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    // Identity, rather than position, survives an asynchronous result reorder.
    const [activeCode, setActiveCode] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const previousValue = useRef(value);
    const [lookup, setLookup] = useState<{
      query: string;
      result?: LocationSearchResult;
      failed?: boolean;
    }>({ query: "" });
    const query = draft ?? value;
    const lookupQuery = query.trim();
    const canLookup =
      !directory &&
      !disabled &&
      lookupQuery.length >= LOCATION_SEARCH_MIN &&
      lookupQuery.length <= LOCATION_SEARCH_MAX;
    const currentLookup = lookup.query === lookupQuery ? lookup : undefined;
    const loading = open && canLookup && !currentLookup;

    useEffect(() => {
      if (!open || !canLookup || currentLookup?.result) return;
      const controller = new AbortController();
      let current = true;
      const timer = setTimeout(() => {
        searchLocationReferences(lookupQuery, controller.signal)
          .then((result) => {
            if (current) setLookup({ query: lookupQuery, result });
          })
          .catch(() => {
            if (current) setLookup({ query: lookupQuery, failed: true });
          });
      }, 200);
      return () => {
        current = false;
        clearTimeout(timer);
        controller.abort();
      };
    }, [open, canLookup, lookupQuery]);

    // An external change (swap ports, RFQ load) discards any stale draft/error.
    useEffect(() => {
      if (previousValue.current !== value || disabled) {
        setDraft(null);
        setError(null);
        setOpen(false);
        setActiveCode(null);
      }
      previousValue.current = value;
    }, [value, disabled]);

    const text = draft ?? value;
    const options = useMemo<Option[]>(() => {
      const references = currentLookup?.result?.items ?? [];
      // A successful catalog match owns its labels/order, including broad queries.
      // The tiny demo list remains usable while loading or when it has a legacy alias.
      const matches: Option[] = references.length
        ? references.map((reference) => ({ kind: "reference", reference }))
        : searchPortDirectory(query, directory).map((port) => ({ kind: "port", port }));
      const code = normalizeUnlocode(query);
      const inDirectory = matches.some((m) => optionCode(m) === code);
      return isWellFormedUnlocode(code) && !inDirectory
        ? ([{ kind: "custom", code }, ...matches].slice(0, LOCATION_SEARCH_LIMIT) as Option[])
        : matches.slice(0, LOCATION_SEARCH_LIMIT);
    }, [query, directory, currentLookup]);
    const active = options.findIndex((o) => optionCode(o) === activeCode);

    const commit = (code: string) => {
      if (disabled) return;
      setDraft(null);
      setOpen(false);
      setActiveCode(null);
      setError(null);
      if (code !== value) onCommit(code);
    };
    const choose = (o: Option) => {
      if (disabled) return;
      const code = optionCode(o);
      if (isWellFormedUnlocode(code)) return commit(code);
      setDraft(null);
      setOpen(false);
      setActiveCode(null);
      setError(
        `"${code}": ${describeUnlocodeProblem(code)}`,
      );
    };

    /** Leaving the field: accept a well-formed code or empty; otherwise keep the old value and say why. */
    const settleDraft = () => {
      if (draft === null) {
        setOpen(false);
        return;
      }
      const code = normalizeUnlocode(draft);
      if (!code) return commit("");
      if (isWellFormedUnlocode(code)) return commit(code);
      setDraft(null);
      setOpen(false);
      setActiveCode(null);
      setError(
        `"${draft.trim().slice(0, PORT_INPUT_MAX_LENGTH)}": ${describeUnlocodeProblem(code)}`,
      );
    };

    const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!open) {
          setOpen(true);
          setActiveCode(options.length ? optionCode(options[0]) : null);
          return;
        }
        if (!options.length) return;
        const step = e.key === "ArrowDown" ? 1 : -1;
        const next =
          active < 0
            ? step === 1
              ? 0
              : options.length - 1
            : (active + step + options.length) % options.length;
        setActiveCode(optionCode(options[next]));
      } else if (e.key === "Enter") {
        const pick =
          open && active >= 0
            ? options[active]
            : draft !== null && options.length === 1
              ? options[0]
              : undefined;
        if (pick) {
          e.preventDefault();
          choose(pick);
        } else if (draft !== null) {
          e.preventDefault();
          settleDraft();
        } else if (error && isWellFormedUnlocode(value)) {
          // A rejected edit restored this visible code. Enter explicitly accepts it.
          e.preventDefault();
          commit(value);
        }
      } else if (e.key === "Escape") {
        if (open || draft !== null || error) {
          e.preventDefault();
          setDraft(null);
          setError(null);
          setOpen(false);
          setActiveCode(null);
        }
      }
    };

    const status = classifyPortCode(value);
    const editError = error || (draft === null ? describeUnlocodeProblem(value) : undefined);
    const primaryError = editError || (draft === null ? validationError : undefined);
    const describedBy = [
      aria["aria-describedby"],
      !hideStatus && status.kind === "KNOWN_DIRECTORY" ? statusId : undefined,
      primaryError ? errorId : undefined,
    ]
      .filter(Boolean)
      .join(" ");
    const activeId = open && active >= 0 ? `${inputId}-opt-${active}` : undefined;
    const lookupNotice = !directory && lookupQuery.length > 0 && lookupQuery.length < LOCATION_SEARCH_MIN
      ? "Nhập ít nhất 2 ký tự để tìm địa điểm."
      : loading
      ? "Đang tìm địa điểm…"
      : currentLookup?.failed
        ? "Chưa tải được gợi ý. Thử lại hoặc nhập mã 5 ký tự."
        : currentLookup?.result?.hasMore
          ? "Còn địa điểm khác; nhập thêm để thu hẹp."
          : undefined;

    return (
      <div
        ref={rootRef}
        className="relative flex-1 min-w-0"
        onBlur={(e) => {
          if (!rootRef.current?.contains(e.relatedTarget as Node | null)) settleDraft();
        }}
      >
        <input
          ref={ref}
          id={inputId}
          type="text"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={activeId}
          aria-label={aria["aria-label"]}
          aria-describedby={describedBy || undefined}
          aria-invalid={primaryError ? true : aria["aria-invalid"]}
          data-port-edit-invalid={editError ? true : undefined}
          aria-required={required || undefined}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={PORT_INPUT_MAX_LENGTH * 4}
          disabled={disabled}
          placeholder={placeholder}
          value={text}
          data-port-code={value}
          className={`gfl-input ${className}`}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
            setOpen(true);
            setActiveCode(null);
          }}
          onFocus={(e) => e.currentTarget.select()}
          onClick={() => {
            if (!disabled) setOpen(true);
          }}
          onKeyDown={onKeyDown}
        />
        <ul
          id={listId}
          role="listbox"
          aria-label="Gợi ý cảng"
          hidden={disabled || !open || options.length === 0}
          className="absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 text-xs shadow-lg"
        >
          {options.map((o, i) => {
            const code = optionCode(o);
            const selected = code === value;
            return (
              <li
                key={`${o.kind}-${code}`}
                id={`${inputId}-opt-${i}`}
                role="option"
                aria-selected={selected}
                aria-disabled={!isWellFormedUnlocode(code) || undefined}
                data-port-option={code}
                className={`flex cursor-pointer items-baseline justify-between gap-2 px-3 py-2 ${
                  i === active ? "bg-primary-50 text-primary-900" : "text-slate-800"
                } ${selected ? "font-semibold" : ""}`}
                // Keep focus in the input so blur does not settle the draft first.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(o)}
                onMouseEnter={() => setActiveCode(code)}
              >
                {o.kind === "port" ? (
                  <>
                    <span className="min-w-0 truncate">
                      {o.port.name}
                      {o.port.country ? (
                        <span className="text-slate-400"> · {o.port.country}</span>
                      ) : null}
                    </span>
                    <span className="font-mono-tabular shrink-0 text-slate-500">
                      {o.port.unlocode}
                    </span>
                  </>
                ) : o.kind === "reference" ? (
                  <>
                    <span className="min-w-0 break-words">
                      {o.reference.displayName}
                      {!isWellFormedUnlocode(code) && (
                        <span className="block text-[10px] text-slate-500">
                          Cần mã 5 ký tự hợp lệ
                        </span>
                      )}
                    </span>
                    <span className="font-mono-tabular shrink-0 text-slate-500">{code}</span>
                  </>
                ) : (
                  <>
                    <span className="min-w-0">
                      Dùng mã <strong className="font-mono-tabular">{o.code}</strong>
                    </span>
                  </>
                )}
              </li>
            );
          })}
          {lookupNotice && (
            <li role="presentation" className="px-3 py-2 text-[11px] text-slate-500">
              <span role="status">{lookupNotice}</span>
            </li>
          )}
        </ul>
        {!disabled && open && draft !== null && options.length === 0 && (
          <div
            role="status"
            className="absolute left-0 right-0 top-full z-30 mt-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 shadow-lg"
          >
            {lookupNotice || (
              <>
                Không có địa điểm khớp.{" "}
                {describeUnlocodeProblem(draft) || "Có thể nhập trực tiếp mã UN/LOCODE 5 ký tự."}
              </>
            )}
          </div>
        )}
        {!hideStatus && (
          <PortCodeStatus code={value} id={statusId} className="mt-1" />
        )}
        {primaryError && (
          <p id={errorId} role="alert" className="mt-1 text-[11px] text-red-700">
            {primaryError}
          </p>
        )}
      </div>
    );
  },
);
