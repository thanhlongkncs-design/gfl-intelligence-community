import { readFile } from "node:fs/promises";
import {
  foldPortSearch,
  normalizeUnlocode,
  LOCATION_SEARCH_LIMIT,
  LOCATION_SEARCH_MIN,
  LOCATION_SEARCH_MAX,
  type LocationReference,
  type LocationSearchResult,
} from "../shared/ports.ts";

const source = new URL("./data/community-locations.csv", import.meta.url);

/** RFC 4180 fields, quoted commas/newlines/escaped quotes, BOM and CRLF. */
export function parseLocationCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    closed = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === '"') {
      if (field || closed) throw new Error("Invalid catalog CSV quoting");
      quoted = true;
    } else if (c === "," || c === "\n" || c === "\r") {
      row.push(field);
      field = "";
      closed = false;
      if (c !== ",") {
        rows.push(row);
        row = [];
        if (c === "\r" && text[i + 1] === "\n") i++;
      }
    } else {
      if (closed) throw new Error("Invalid catalog CSV field");
      field += c;
    }
  }
  if (quoted) throw new Error("Unclosed catalog CSV field");
  if (field || row.length || closed) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function createLocationCatalog(csv: string) {
  const [header, ...rows] = parseLocationCsv(csv);
  const expected = [
    "code",
    "display_name",
    "source_name_trong_nuoc",
    "source_name_ngoai_nuoc",
    "source_sheets",
    "code_length",
    "classification",
    "import_status",
    "flags",
  ];
  if (JSON.stringify(header) !== JSON.stringify(expected) || rows.length === 0)
    throw new Error("Invalid catalog columns");
  const codes = new Set<string>();
  const entries = rows.map((r) => {
    if (
      r.length !== expected.length ||
      !r[0] ||
      !r[1] ||
      codes.has(r[0]) ||
      ![5, 6].includes(r[0].length) ||
      Number(r[5]) !== r[0].length ||
      r[1] !== (r[2] || r[3])
    )
      throw new Error("Invalid or duplicate catalog record");
    codes.add(r[0]);
    const item: LocationReference = Object.freeze({ code: r[0], displayName: r[1] });
    return {
      item,
      code: foldPortSearch(r[0]),
      names: [...new Set([r[1], r[2], r[3]].filter(Boolean).map(foldPortSearch))],
    };
  });
  return {
    size: entries.length,
    search(query: string, includeTotal = false): LocationSearchResult & { totalMatches?: number } {
      if (query.trim().length < LOCATION_SEARCH_MIN || query.trim().length > LOCATION_SEARCH_MAX)
        return { source: "GFL_CUSTOMS_REFERENCE", items: [], hasMore: false, ...(includeTotal ? { totalMatches: 0 } : {}) };
      const q = foldPortSearch(query),
        code = normalizeUnlocode(query).toLowerCase();
      const buckets: LocationReference[][] = [[], [], [], []];
      let matched = 0;
      for (const entry of entries) {
        const rank =
          entry.code === code
            ? 0
            : entry.code.startsWith(code)
              ? 1
              : entry.names.some((n) => n.startsWith(q))
                ? 2
                : entry.names.some((n) => n.includes(q))
                  ? 3
                  : -1;
        if (rank < 0) continue;
        matched++;
        if (buckets[rank].length < LOCATION_SEARCH_LIMIT) buckets[rank].push(entry.item);
      }
      return {
        source: "GFL_CUSTOMS_REFERENCE",
        items: buckets.flat().slice(0, LOCATION_SEARCH_LIMIT),
        hasMore: matched > LOCATION_SEARCH_LIMIT,
        ...(includeTotal ? { totalMatches: matched } : {}),
      };
    },
  };
}

let catalog: Promise<ReturnType<typeof createLocationCatalog>> | undefined;
export function loadLocationCatalog() {
  return (catalog ??= readFile(source, "utf8").then(createLocationCatalog));
}
