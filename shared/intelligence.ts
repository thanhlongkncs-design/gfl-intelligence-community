import { isWellFormedUnlocode, normalizeUnlocode } from './ports.ts';
import { PORT_DIRECTORY } from './oceanDomain.ts';
import { ISO_TO_UI_EQUIPMENT_MAP } from './carrierCore.ts';
import { knownTransitDays, transshipmentCountOf, evaluateEtaDeadline, scheduleDayTime } from "./shipmentInsights.ts";
import type {
  DemoFreightRateOffer,
  EmailFieldCandidate, EmailFieldEvidence, EmailRequirementField,
  EmailHighlightSpan,
  ExtractedEmailFields,
  OptimizationPriority,
  PlannerSearchFilters,
  RouteIntelligenceSummary,
  ScheduleOption,
} from './types.ts';
import {
  actionableRateFor,
  withinUsdBudget,
  commercialPriceBasis,
  eligibleCommercialPrice,
  commercialComparisonIssue,
} from "./shipmentOptions.ts";

export type ConversationIntent =
  | {
      type: 'FOLLOW_UP_SORT';
      priority: OptimizationPriority;
      assistantReply: string;
    }
  | {
      type: 'FOLLOW_UP_DEADLINE';
      latestEta: string;
      onlyCompliant: boolean;
      assistantReply: string;
    }
  | {
      type: 'FOLLOW_UP_COMPARE_TOP2';
      assistantReply: string;
    }
  | {
      type: 'FOLLOW_UP_FEWER_TS';
      assistantReply: string;
    }
  | {
      type: 'MISSING_ORIGIN';
      podCode: string;
      etdFrom: string;
      etdTo: string;
      latestEta: string;
      priority: OptimizationPriority;
      assistantQuestion: string;
    }
  | {
      type: 'COMPLETE_SEARCH';
      filters: PlannerSearchFilters;
    }
  | {
      type: 'UNRECOGNIZED';
      assistantReply: string;
    };

/**
 * Splits "YYYY-MM-DD HH:mm" (schedule local time) or ISO 8601 ("…T23:59:59Z",
 * "…T10:00:00+07:00" from the carrier APIs) into date / time / zone parts.
 * The provider's wall-clock time is kept — no silent timezone conversion.
 */
function splitDateTime(value: string): { date: string; time?: string; zone?: string } {
  const iso = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (iso) {
    return { date: iso[1], time: iso[2], zone: iso[3] === 'Z' ? 'UTC' : iso[3] };
  }
  const [date, time] = value.split(' ');
  return { date, time };
}

function toViDate(date: string, withYear = true): string | undefined {
  const parts = date.split('-');
  if (parts.length !== 3) return undefined;
  return withYear ? `${parts[2]}/${parts[1]}/${parts[0]}` : `${parts[2]}/${parts[1]}`;
}

const isMissing = (v?: string) => !v || v === 'Not provided' || v === 'Chưa cung cấp';

export function formatViDate(dateTimeStr?: string): string {
  if (isMissing(dateTimeStr)) return '—';
  return toViDate(splitDateTime(dateTimeStr!).date) ?? dateTimeStr!;
}

export function formatViDateTime(dateTimeStr?: string): string {
  if (isMissing(dateTimeStr)) return '—';
  const { date, time, zone } = splitDateTime(dateTimeStr!);
  const vi = toViDate(date);
  if (!vi) return dateTimeStr!;
  return `${vi}${time ? ` · ${time}` : ''}${zone ? ` ${zone}` : ''}`;
}

export function formatShortDayMonth(dateTimeStr?: string): string {
  if (isMissing(dateTimeStr)) return '—';
  return toViDate(splitDateTime(dateTimeStr!).date, false) ?? dateTimeStr!;
}

export function formatOceanCurrency(
  amount: number | null | undefined,
  currency: string = 'USD'
): string {
  // Carrier-optional amounts can be absent (null/undefined): never throw while rendering.
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  const formatted = amount.toLocaleString('en-US');
  const normCurr = (currency || 'USD').trim().toUpperCase();
  if (normCurr === 'EUR') return `€${formatted} EUR`;
  if (normCurr === 'VND') return `${formatted} VND`;
  if (normCurr === 'USD') return `$${formatted} USD`;
  return `${formatted} ${normCurr}`;
}

function formatDateVi(isoDate: string): string {
  return formatShortDayMonth(isoDate);
}

/**
 * Evaluates a user message in the AI Assistant Workspace.
 * Supports:
 * - Flow A: Full natural language search (Vietnamese or English)
 * - Flow B: Incomplete request missing origin port ("Tìm chuyến đi Hamburg cuối tháng 10")
 * - Flow D: Conversational follow-ups ("Ưu tiên ETA sớm nhất", "Chỉ hiện các chuyến đến trước ngày 30/11", "So sánh hai chuyến đầu tiên", "Có chuyến nào ít chuyển tải hơn không?")
 */
export function interpretUserConversation(
  inputText: string,
  hasActiveResults: boolean,
  currentFilters: PlannerSearchFilters
): ConversationIntent {
  const lower = inputText.trim().toLowerCase();

  // 1. Check for Follow-up Intents when results are already displayed
  if (hasActiveResults) {
    if (
      lower.includes('so sánh hai chuyến') ||
      lower.includes('so sánh 2 chuyến') ||
      lower.includes('so sánh phương án') ||
      lower.includes('compare')
    ) {
      return {
        type: 'FOLLOW_UP_COMPARE_TOP2',
        assistantReply:
          'Tôi đã mở bảng so sánh chi tiết cho hai phương án phù hợp nhất.',
      };
    }

    if (
      lower.includes('ít chuyển tải hơn') ||
      lower.includes('đi thẳng') ||
      lower.includes('direct') ||
      lower.includes('fewer transshipment')
    ) {
      return {
        type: 'FOLLOW_UP_FEWER_TS',
        assistantReply:
          'Tôi đã ưu tiên hiển thị các chuyến đi thẳng hoặc có số lần chuyển tải ít nhất.',
      };
    }

    if (
      (lower.includes('ưu tiên eta') ||
        lower.includes('đến sớm nhất') ||
        lower.includes('earliest eta') ||
        lower.includes('giao hàng sớm')) &&
      !lower.includes('tìm chuyến') &&
      !lower.includes('hải phòng') &&
      !lower.includes('hamburg')
    ) {
      return {
        type: 'FOLLOW_UP_SORT',
        priority: 'EARLIEST_ETA',
        assistantReply:
          'Tôi đã sắp xếp lại danh sách theo thứ tự ngày đến (ETA) sớm nhất.',
      };
    }

    if (
      (lower.includes('transit ngắn') ||
        lower.includes('nhanh nhất') ||
        lower.includes('shortest transit')) &&
      !lower.includes('tìm chuyến') &&
      !lower.includes('hải phòng')
    ) {
      return {
        type: 'FOLLOW_UP_SORT',
        priority: 'SHORTEST_TRANSIT',
        assistantReply:
          'Tôi đã sắp xếp lại danh sách ưu tiên thời gian vận chuyển (Transit) ngắn nhất.',
      };
    }

    if (
      lower.includes('chỉ hiện') ||
      lower.includes('trước ngày 30/11') ||
      lower.includes('trước 30/11') ||
      lower.includes('before 30 nov') ||
      lower.includes('trước ngày 05/12') ||
      lower.includes('trước 05/12')
    ) {
      let targetEta = currentFilters.latestEta || '';
      const dated=inputText.match(/\b\d{4}-\d{2}-\d{2}\b/);
      if(dated)targetEta=normalizeDateString(dated[0]);
      return {
        type: 'FOLLOW_UP_DEADLINE',
        latestEta: targetEta,
        onlyCompliant: true,
        assistantReply: `Đã lọc danh sách: chỉ hiển thị các chuyến cập cảng trước ngày ${formatDateVi(
          targetEta
        )}.`,
      };
    }
  }

  // 2. Detect Origin & Destination explicitly mentioned in text
  let detectedPol: string | null = null;
  if (
    lower.includes('hải phòng') ||
    lower.includes('hai phong') ||
    lower.includes('vnhph')
  ) {
    detectedPol = 'VNHPH';
  } else if (
    lower.includes('hồ chí minh') ||
    lower.includes('ho chi minh') ||
    lower.includes('hcm') ||
    lower.includes('cát lái') ||
    lower.includes('cat lai') ||
    lower.includes('cái mép') ||
    lower.includes('cai mep') ||
    lower.includes('vnsgn')
  ) {
    detectedPol = 'VNSGN';
  } else if (
    lower.includes('đà nẵng') ||
    lower.includes('da nang') ||
    lower.includes('vndad')
  ) {
    detectedPol = 'VNDAD';
  }

  let detectedPod: string | null = null;
  if (lower.includes('hamburg') || lower.includes('deham')) {
    detectedPod = 'DEHAM';
  } else if (lower.includes('rotterdam') || lower.includes('nlrtm')) {
    detectedPod = 'NLRTM';
  } else if (
    lower.includes('los angeles') ||
    lower.includes('uslax') ||
    lower.includes('đi la') ||
    lower.endsWith(' la')
  ) {
    detectedPod = 'USLAX';
  } else if (lower.includes('antwerp') || lower.includes('beanr')) {
    detectedPod = 'BEANR';
  }

  // Dates come from the current saved request or explicit, fully dated input.
  const explicit=lower.match(/\b\d{4}-\d{2}-\d{2}\b/g)||[];
  const etdFrom=explicit[0]||currentFilters.etdFrom||'';
  const etdTo=explicit[1]||currentFilters.etdTo||'';
  const latestEta=currentFilters.latestEta||'';
  let priority: OptimizationPriority = 'SHORTEST_TRANSIT';
  if (
    lower.includes('eta sớm') ||
    lower.includes('đến sớm') ||
    lower.includes('earliest eta')
  ) {
    priority = 'EARLIEST_ETA';
  } else if (lower.includes('ít chuyển tải') || lower.includes('đi thẳng')) {
    priority = 'FEWEST_TRANSSHIPMENTS';
  }

  let maxTransshipments = 99; // default: Tất cả
  if (lower.includes('đi thẳng') || lower.includes('không chuyển tải')) {
    maxTransshipments = 0;
  }

  // Flow B: User specified destination (e.g. "Tìm chuyến đi Hamburg cuối tháng 10") but omitted Origin!
  if (!detectedPol && detectedPod) {
    return {
      type: 'MISSING_ORIGIN',
      podCode: detectedPod,
      etdFrom,
      etdTo,
      latestEta,
      priority,
      assistantQuestion: 'Bạn muốn xuất hàng từ cảng nào?',
    };
  }

  // If neither origin nor destination was recognized and it's a random phrase
  if (!detectedPol && !detectedPod && !lower.includes('tìm chuyến')) {
    return {
      type: 'UNRECOGNIZED',
      assistantReply:
        'Tôi chưa nhận diện được cảng đi và cảng đến trong yêu cầu của bạn. Bạn có thể chọn nhanh cảng bên dưới hoặc nhập rõ hơn (ví dụ: Hải Phòng đi Hamburg).',
    };
  }

  // Flow A: Complete Search
  return {
    type: 'COMPLETE_SEARCH',
    filters: {
      polCode: detectedPol || '',
      podCode: detectedPod || '',
      etdFrom,
      etdTo,
      latestEta,
      maxTransshipments,
      serviceMode: 'CY/CY',
      priority,
    },
  };
}

export function parseNaturalLanguageRequest(promptText: string): {
  filters: PlannerSearchFilters;
  matchedRules: string[];
} {
  const intent = interpretUserConversation(promptText, false, {
    polCode: '',
    podCode: '',
    etdFrom: '',
    etdTo: '',
    latestEta: '',
    maxTransshipments: 99,
    serviceMode: 'CY/CY',
    priority: 'SHORTEST_TRANSIT',
  });

  if (intent.type === 'COMPLETE_SEARCH') {
    return { filters: intent.filters, matchedRules: [] };
  }

  return {
    filters: {
      polCode: '',
      podCode: intent.type === 'MISSING_ORIGIN' ? intent.podCode : '',
      etdFrom: '',
      etdTo: '',
      latestEta: '',
      maxTransshipments: 99,
      serviceMode: 'CY/CY',
      priority: 'SHORTEST_TRANSIT',
    },
    matchedRules: [],
  };
}

/** Missing values stay missing; this is shared by offline extraction and AI grounding. */
export function emptyEmailFields(): ExtractedEmailFields {
  return {
    customerName: "Not provided",
    originRaw: "Not provided",
    originLocode: "",
    destinationRaw: "Not provided",
    destinationLocode: "",
    equipment: "Not provided",
    quantity: "Not provided",
    cargoWeightBasis: "UNSPECIFIED",
    commodity: "Not provided",
    cargoReadyDate: "Not provided",
    etdFrom: "Not provided",
    etdTo: "Not provided",
    latestEta: "Not provided",
    maxTransshipments: "Not provided",
    priority: "Not provided",
    serviceMode: "Not provided",
  };
}

/** A label only: this never supplies or confirms missing shipment requirements. */
export function suggestRfqSubject(email: string, fields?: ExtractedEmailFields): string {
  const subject = email.match(/^\s*(?:subject|tiêu đề|主题|主旨)\s*[:：]\s*(.+)$/im)?.[1]?.trim();
  if (subject) return subject.slice(0, 500);
  const ext = fields ?? analyzeCustomEmailText(email).extracted;
  const present = (s?: string) => s && !/^(Not provided|Chưa cung cấp)$/i.test(s) ? s : '';
  const route = [present(ext.originLocode), present(ext.destinationLocode)].filter(Boolean).join(' → ');
  const equipment = present(ext.equipment);
  const quantity = present(ext.quantity);
  return [route, equipment && `${quantity ? quantity + ' × ' : ''}${equipment}`].filter(Boolean).join(' · ') || 'Yêu cầu vận chuyển mới';
}

// Only named aliases of the existing directory; never a new port/carrier authority.
const emailPortAliases: Record<string, string[]> = {
  VNHPH: ["Hai Phong", "Hải Phòng", "海防"],
  VNSGN: ["Ho Chi Minh", "Hồ Chí Minh", "Cat Lai", "Cát Lái", "胡志明"],
  VNDAD: ["Da Nang", "Đà Nẵng", "岘港"],
  DEHAM: ["Hamburg", "汉堡", "漢堡"],
  NLRTM: ["Rotterdam", "鹿特丹"],
  CNSHA: ["Shanghai", "上海"],
  SGSIN: ["Singapore", "新加坡"],
  SAJED: ["Jeddah", "吉达"],
  USLAX: ["Los Angeles", "洛杉矶"],
  BEANR: ["Antwerp", "安特卫普"],
};
function emailPort(
  text: string,
): { code: string; quote: string; inferred: boolean } | undefined {
  const codes = [...text.matchAll(/\b[A-Z]{2}[A-Z2-9]{3}\b/g)].filter((m) =>
    isWellFormedUnlocode(m[0].toUpperCase()),
  );
  const unique = [...new Set(codes.map((m) => m[0].toUpperCase()))];
  if (unique.length === 1)
    return { code: unique[0], quote: codes[0][0], inferred: false };
  if (unique.length > 1) return;
  const matches = PORT_DIRECTORY.flatMap((port) => {
    const aliases = [...(emailPortAliases[port.unlocode] || []), port.name];
    const found = aliases
      .map((alias) => {
        const match = new RegExp(
          alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "iu",
        ).exec(text);
        return match
          ? { code: port.unlocode, quote: match[0], inferred: true }
          : undefined;
      })
      .find(Boolean);
    return found ? [found] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

const EMAIL_DATE = String.raw`(?:\d{4}-\d{2}-\d{2}|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}\s+tháng\s+\d{1,2}\s+năm\s+\d{4}|\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}|\d{1,2}/\d{1,2}/\d{4})`;
function emailDate(quote: string): string {
  const matches = [...quote.matchAll(new RegExp(EMAIL_DATE, "gi"))];
  if (matches.length !== 1) return "";
  let text = matches[0][0];
  const chinese = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(text);
  const vietnamese = /^(\d{1,2})\s+tháng\s+(\d{1,2})\s+năm\s+(\d{4})$/i.exec(
    text,
  );
  if (chinese)
    text = `${chinese[1]}-${chinese[2].padStart(2, "0")}-${chinese[3].padStart(2, "0")}`;
  if (vietnamese)
    text = `${vietnamese[3]}-${vietnamese[2].padStart(2, "0")}-${vietnamese[1].padStart(2, "0")}`;
  const slash = /^(\d+)\/(\d+)\/(\d+)$/.exec(text);
  if (slash && Number(slash[1]) <= 12 && Number(slash[2]) <= 12) return ""; // ambiguous day/month
  return normalizeDateString(text);
}
/** IMDG class tokens cannot be a vessel's seven-digit IMO identifier. */
const EMAIL_IMO_CLASS =
  /\b(?:IMO|IMDG)\s*(?:class)?\s*[:：]?\s*([1-9](?:\.[1-9])?)(?!\d|\.\d)\b/i;
function emailImoClass(text: string): string {
  return EMAIL_IMO_CLASS.exec(text)?.[1] || "";
}
function emailHazard(text: string): "" | "YES" | "NO" {
  const negative =
    /non[-\s]?dg|non[-\s]?hazardous|(?:no|not)\s+(?:dangerous(?: goods)?|hazardous(?: cargo| goods)?|dg)\b|không\s+(?:(?:phải|có)\s+)?(?:hàng\s+)?(?:nguy hiểm|dg)|hàng thường|普货|(?:非|无|無|不是|不属于|不屬於)\s*危[险險]品|危[险險]品\s*[:：]\s*否|\bDG\s*[:：]\s*NO/gi;
  const no = negative.test(text);
  const rest = text.replace(negative, "");
  const yes =
    Boolean(emailImoClass(rest)) ||
    /\bUN\s*[:\-]?\s*\d{4}\b|\bDG\s*[:：]?\s*(?:YES|TRUE)\b|\bDG\s+(?:cargo|goods)\b|\b(?:is|hàng)\s+DG\b|dangerous goods|hazardous(?: cargo| goods)?|hàng nguy hiểm|危[险險]品/i.test(
      rest,
    );
  if (
    /(?:\bDG|dangerous goods|hazardous(?: cargo| goods)?|hàng nguy hiểm|危[险險]品)\s*[?？]|是否[^.;\n]{0,12}危[险險]品/i.test(
      text,
    )
  )
    return "";
  return no && yes ? "" : yes ? "YES" : no ? "NO" : "";
}
export function emailWeightBasis(
  quote: string,
): "PER_CONTAINER" | "TOTAL" | "UNSPECIFIED" {
  const per =
    /per\s+(?:container|box|cont)|each|\/\s*(?:cont|box)|mỗi\s*(?:cont|container)|每(?:柜|箱|个集装箱)/i.test(
      quote,
    );
  const total = /total|tổng|总重|合计|共计/i.test(quote);
  return per && !total
    ? "PER_CONTAINER"
    : total && !per
      ? "TOTAL"
      : "UNSPECIFIED";
}
const EMAIL_WEIGHT =
  /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(kgs?\b|kilograms?\b|tấn\b|t\b|tons?\b|tonnes?\b|mt\b|公斤|千克|吨)/gi;
const quantityWords: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  một: 1,
  hai: 2,
  ba: 3,
  bốn: 4,
  năm: 5,
  sáu: 6,
  bảy: 7,
  tám: 8,
  chín: 9,
  mười: 10,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};
function emailQuantity(quote: string): string {
  const text = quote.normalize("NFKC").trim();
  // A quantity quote needs a quantity label or container/equipment context.
  // In particular, Vietnamese "hai" in Hai Phong is not two containers.
  const digit =
    /(?:qty|quantity|số lượng|数量)\s*[:：]?\s*(\d+)(?!\d|[.,]\d)|(?<![\d.,])(\d+)(?!\d|[.,]\d)\s*(?:[x×*]\s*(?:20|22|40|42|45)|containers?|cont\b|柜|箱)/i.exec(
      text,
    );
  const word = Object.entries(quantityWords).find(([w]) =>
    new RegExp(
      `(?:(?:qty|quantity|số lượng|数量)\\s*[:：]?\\s*${w}(?:\\s|$)|(?:^|\\s)${w}\\s*(?:containers?|cont\\b|(?:20|40)(?:GP|HC|HQ)\\b|(?:个)?(?:集装箱|柜|箱)))`,
      "i",
    ).test(text),
  );
  const value = digit ? Number(digit[1] || digit[2]) : word?.[1];
  return value && Number.isInteger(value) && value >= 1 && value <= 20
    ? String(value)
    : "";
}
const priorityPhrases: [RegExp, OptimizationPriority][] = [
  [/earliest departure|etd sớm|最早开船/i, "EARLIEST_ETD"],
  [/earliest (?:arrival|eta)|đến sớm|最早到港/i, "EARLIEST_ETA"],
  [/fewest transshipments|ít chuyển tải|少中转/i, "FEWEST_TRANSSHIPMENTS"],
  [/cheapest|lowest price|giá (?:thấp|tốt)|最低价|最便宜/i, "LOWEST_PRICE"],
  [/balance|cân bằng|均衡/i, "BEST_BALANCE"],
  [/shortest transit|transit ngắn|最短航程/i, "SHORTEST_TRANSIT"],
];
function emailMaxTransshipments(quote: string): string {
  const maximum =
    /(?:max(?:imum)?|tối đa|最多)\s*(\d+)(?!\d|[.,]\d)\s*(?:transshipments?|t\/s|(?:lần\s*)?(?:chuyển tải|trung chuyển)|(?:次)?中转)/i.exec(
      quote,
    )?.[1] ||
    /(?:max(?:imum)?\s+transshipments?|chuyển tải tối đa|最多中转)\s*[:：]?\s*(\d+)(?!\d|[.,]\d)/i.exec(
      quote,
    )?.[1];
  if (maximum !== undefined) return maximum;
  if (
    /\bindirect\b|(?:no|not)[^.;\n]{0,20}\bdirect\b|không[^.;\n]{0,30}đi thẳng|(?:非|不|无|無)[^.;\n]{0,12}直航/i.test(
      quote,
    )
  )
    return "";
  // "Direct phone" in a signature does not constrain the sailing route.
  return /\bdirect\s+(?:service|routing|sailing|shipment|vessel|only)\b|\b(?:service|routing)\s*:\s*direct\b|đi thẳng|直航/i.test(
    quote,
  )
    ? "0"
    : "";
}
const EMAIL_ROLE_FIELDS = [
  "originLocode",
  "destinationLocode",
  "cargoReadyDate",
  "etdFrom",
  "etdTo",
  "latestEta",
] as const;
type EmailRoleField = (typeof EMAIL_ROLE_FIELDS)[number];
type EmailRoleFact = {
  field: EmailRoleField;
  value: string;
  quote: string;
  start: number;
  end: number;
  valueStart?: number;
};

/** Resolve field roles from source syntax, independently of the model's field name. */
function emailRoleFacts(email: string): EmailRoleFact[] {
  const facts: EmailRoleFact[] = [];
  const negated = (start: number) =>
    /(?:\bnot|\bno|không|不是|非)\s*(?:(?:the|là)\s*)?$/i.test(
      email.slice(
        Math.max(email.lastIndexOf("\n", start - 1) + 1, start - 40),
        start,
      ),
    );
  const add = (
    field: EmailRoleField,
    value: string | undefined,
    start: number,
    end: number,
    valueStart?: number,
  ) => {
    if (value && end > start && end - start <= 500 && !negated(start))
      facts.push({
        field,
        value,
        start,
        end,
        valueStart,
        quote: email.slice(start, end).trim(),
      });
  };
  const portValue = (source: string) => {
    const port = emailPort(source);
    if (!port) return;
    // A labelled or directional value can still be explicitly ruled out.
    if (
      /\b(?:not|no)\b|không|不是|非/i.test(
        source.slice(0, source.indexOf(port.quote)),
      )
    )
      return;
    return port.code;
  };
  const labels = [
    ...email.matchAll(
      /(?:(\bPOL\b|\borigin\b|port of loading|cảng đi|cảng xuất|起运港|装货港)|(\bPOD\b|\bdestination\b|port of discharge|cảng đến|cảng đích|目的港|卸货港))\s*[:：]\s*/giu,
    ),
  ];
  for (let i = 0; i < labels.length; i++) {
    const m = labels[i],
      valueStart = m.index! + m[0].length;
    const stop = email.slice(valueStart).search(/[\n.;,|]/);
    const end = Math.min(
      labels[i + 1]?.index ?? email.length,
      stop < 0 ? email.length : valueStart + stop,
      m.index! + 500,
    );
    add(
      m[1] ? "originLocode" : "destinationLocode",
      portValue(email.slice(valueStart, end)),
      m.index!,
      end,
    );
  }
  const directions = [
    /(?:\bfrom\b|từ|从|從)\s*(.{1,160}?)\s*(?:\bto\b|đi|đến|至|到|→|->)\s*([^\n.;]{1,160})/dgiu,
    /(?:^|[\n.;])\s*([^\n.;:]{1,160}?)\s+(?:\bto\b|đi|đến|→|->|至|到)\s*([^\n.;]{1,160})/dgiu,
    /(?:^|[\n.;])\s*([^\n.;:]{1,60}?)(?:至|到|→)([^\n.;]{1,60})/dgu,
  ];
  for (const pattern of directions)
    for (const m of email.matchAll(pattern)) {
      // Bare-route grammars must not reinterpret a negated explicit direction.
      if (
        negated(m.index!) ||
        /^(?:\s*)(?:not\b|no\b|không|不是|非)/i.test(m[1])
      )
        continue;
      const originEnd = m.indices![1]![1],
        destinationEnd = m.indices![2]![1];
      add("originLocode", portValue(m[1]), m.index!, originEnd);
      add("destinationLocode", portValue(m[2]), originEnd, destinationEnd);
    }
  for (const [field, prefix] of [
    [
      "cargoReadyDate",
      "(?:cargo\\s+(?:can be\\s+)?ready(?: date)?|CRD|hàng sẵn sàng(?: ngày)?|备货日期|货好日期)\\s*(?:on|is|[:：])?\\s*",
    ],
    ["etdFrom", "(?:ETD|departure|khởi hành)\\s*(?:from|từ|[:：])\\s*"],
    ["etdTo", "(?:ETD|departure|khởi hành)[^\\n.;]{0,70}?(?:to|đến|至)\\s*"],
    [
      "latestEta",
      "(?:arriv[^\\n.;]{0,15}?(?:by|before)|ETA\\s*(?:by|before)|đến trước|ETA muộn nhất|最晚到港|不晚于)\\s*[:：]?\\s*",
    ],
  ] as const)
    for (const m of email.matchAll(
      new RegExp(`${prefix}(${EMAIL_DATE})`, "dgi"),
    ))
      add(
        field,
        emailDate(m[1]),
        m.index!,
        m.indices![1]![1],
        m.indices![1]![0],
      );
  return facts;
}

function supportsEmailRole(
  email: string,
  facts: EmailRoleFact[],
  item: EmailFieldCandidate,
  value: string,
): boolean {
  const relevant = facts.filter((f) => f.field === item.field);
  if (
    !relevant.length ||
    new Set(relevant.map((f) => f.value)).size !== 1 ||
    relevant[0].value !== value
  )
    return false;
  for (
    let start = email.indexOf(item.quote);
    start >= 0;
    start = email.indexOf(item.quote, start + 1)
  )
    if (
      relevant.some(
        (f) =>
          (start >= f.start &&
            start + item.quote.length <= f.end &&
            (f.valueStart === undefined ||
              (start <= f.valueStart && start + item.quote.length >= f.end))) ||
          (start <= f.start && start + item.quote.length >= f.end),
      )
    )
      return true;
  return false;
}

/** Canonicalize only facts supported by an exact source excerpt, not model assertions. */
export function groundEmailCandidates(
  email: string,
  candidates: EmailFieldCandidate[],
) {
  const extracted = emptyEmailFields();
  const roles = emailRoleFacts(email);
  const evidence: EmailFieldEvidence[] = [];
  const warnings: string[] = [];
  const accepted = new Map<EmailRequirementField, EmailFieldEvidence[]>();
  const uncertain = new Set<EmailRequirementField>();
  const flag = (item: EmailFieldCandidate) => {
    uncertain.add(item.field);
    evidence.push({
      field: item.field,
      value: "",
      quote: item.quote,
      certainty: "UNCERTAIN",
    });
  };
  for (const item of candidates) {
    if (!item.quote || item.quote.length > 500 || !email.includes(item.quote)) {
      warnings.push(
        "Một thông tin thiếu bằng chứng rõ ràng; đã để trống để kiểm tra.",
      );
      continue;
    }
    if (item.certainty === "UNCERTAIN") {
      flag(item);
      warnings.push(
        "Có thông tin chưa rõ; kiểm tra bằng chứng tại trường tương ứng.",
      );
      continue;
    }
    const quote = item.quote.normalize("NFKC");
    let value = "",
      inferred = false;
    if (item.field === "originLocode" || item.field === "destinationLocode") {
      const port = emailPort(item.quote);
      if (port && port.code === normalizeUnlocode(item.value)) {
        value = port.code;
        inferred = port.inferred;
      }
    } else if (item.field === "quantity") value = emailQuantity(quote);
    else if (item.field === "equipment") {
      const m =
        /(?:^|[^A-Z0-9]|[x×*])(20GP|40GP|40HC|40HQ|22GP|42GP|45GP)(?![A-Z0-9])/i.exec(
          quote,
        );
      const raw = m?.[1].toUpperCase();
      value = raw
        ? ISO_TO_UI_EQUIPMENT_MAP[raw] || (raw === "40HQ" ? "40HC" : raw)
        : "";
    } else if (item.field === "cargoWeightKg") {
      const weight =
        [...quote.matchAll(EMAIL_WEIGHT)].length === 1
          ? parseEmailCargoWeightKg(quote)
          : undefined;
      value =
        weight === undefined || /\bnet\b|tịnh|净重/i.test(quote)
          ? ""
          : String(weight);
    } else if (
      ["cargoReadyDate", "etdFrom", "etdTo", "latestEta"].includes(item.field)
    ) {
      const dates = [...quote.matchAll(new RegExp(EMAIL_DATE, "gi"))].map((m) =>
        emailDate(m[0]),
      );
      value = dates.includes(item.value) ? item.value : "";
    } else if (item.field === "isHazardous") value = emailHazard(quote);
    else if (item.field === "unNumber")
      value = /\bUN\s*[:\-]?\s*(\d{4})\b/i.exec(quote)?.[1] || "";
    else if (item.field === "imoClass") value = emailImoClass(quote);
    else if (item.field === "serviceMode")
      value = /\b(?:CY|SD)\/(?:CY|SD)\b/i.exec(quote)?.[0].toUpperCase() || "";
    else if (item.field === "maxTransshipments")
      value = emailMaxTransshipments(quote);
    else if (item.field === "priority")
      value =
        priorityPhrases.find(([pattern]) => pattern.test(quote))?.[1] || "";
    else if (item.field === "commodity") value = item.quote.trim(); // preserve source language; no invented translation
    // Model numeric/date/enum output must agree with independently normalized evidence.
    if (!value || (item.field !== "commodity" && value !== item.value)) {
      flag(item);
      warnings.push(
        "Một giá trị chưa khớp bằng chứng hoặc chưa rõ nghĩa; cần nhân viên bổ sung.",
      );
      continue;
    }
    if (
      (EMAIL_ROLE_FIELDS as readonly string[]).includes(item.field) &&
      !supportsEmailRole(email, roles, item, value)
    ) {
      flag(item);
      warnings.push(
        "Chưa xác định đúng vai trò của thông tin trong email; vui lòng kiểm tra nguồn.",
      );
      continue;
    }
    if (item.field === "originLocode" || item.field === "destinationLocode")
      extracted[
        item.field === "originLocode" ? "originRaw" : "destinationRaw"
      ] = (emailPort(item.quote)?.quote || item.quote).slice(0, 300);
    const row: EmailFieldEvidence = {
      field: item.field,
      value,
      quote: item.quote,
      certainty: inferred ? "INFERRED" : "EXPLICIT",
    };
    accepted.set(item.field, [...(accepted.get(item.field) || []), row]);
  }
  for (const [field, rows] of accepted) {
    if (
      new Set(rows.map((row) => row.value)).size > 1 ||
      uncertain.has(field)
    ) {
      warnings.push("Email có thông tin mâu thuẫn; phần chưa rõ đã để trống.");
      evidence.push(
        ...rows.map((row) => ({
          ...row,
          value: "",
          certainty: "UNCERTAIN" as const,
        })),
      );
      continue;
    }
    Object.assign(extracted, { [field]: rows[0].value });
    evidence.push(rows[0]);
  }
  const equipmentGroups = [
    ...email.matchAll(/\b(\d+)\s*[x×*]\s*(20GP|40GP|40HC|40HQ|45HC|45GP)\b/gi),
  ];
  if (equipmentGroups.length > 1) {
    extracted.quantity = extracted.equipment = "Not provided";
    warnings.push(
      "Email có nhiều dòng container; kiểm tra và tách từng yêu cầu trước khi tìm chuyến.",
    );
    for (const row of evidence)
      if (["quantity", "equipment"].includes(row.field)) {
        row.value = "";
        row.certainty = "UNCERTAIN";
      }
  }
  if (extracted.cargoWeightKg) {
    extracted.cargoWeightBasis = emailWeightBasis(
      evidence.find((e) => e.field === "cargoWeightKg")!.quote,
    );
    if (
      extracted.cargoWeightBasis !== "PER_CONTAINER" &&
      extracted.quantity !== "1"
    )
      warnings.push(
        "Chưa xác định kg/container; tổng trọng lượng không được tự chia cho số container.",
      );
  }
  if (
    (extracted.isHazardous || extracted.imoClass || extracted.unNumber) &&
    (!emailHazard(email) ||
      (extracted.isHazardous && emailHazard(email) !== extracted.isHazardous))
  ) {
    extracted.isHazardous = "";
    for (const row of evidence)
      if (row.field === "isHazardous") {
        row.value = "";
        row.certainty = "UNCERTAIN";
      }
    warnings.push("Trạng thái hàng nguy hiểm cần được xác minh cùng IMO/UN.");
  }
  const highlights: EmailHighlightSpan[] = evidence.flatMap((e, i) => {
    if (e.certainty === "UNCERTAIN") return [];
    const key =
      e.field === "originLocode"
        ? "origin"
        : e.field === "destinationLocode"
          ? "destination"
          : e.field;
    if (
      [
        "cargoWeightKg",
        "isHazardous",
        "imoClass",
        "unNumber",
        "etdFrom",
        "etdTo",
      ].includes(key)
    )
      return [];
    return [
      {
        id: `email-${i}`,
        fieldKey: key as EmailHighlightSpan["fieldKey"],
        matchedText: e.quote,
        label: key,
        category: /Date|Eta/.test(key)
          ? ("TIMING" as const)
          : ("CARGO" as const),
      },
    ];
  });
  return { extracted, highlights, evidence, warnings: [...new Set(warnings)] };
}

/** Clearly labelled offline fallback. No network and no route/cargo/date defaults. */
export function analyzeCustomEmailText(emailBody: string) {
  const candidates: EmailFieldCandidate[] = [];
  const add = (field: EmailRequirementField, value: string, quote: string) => {
    if (value && quote)
      candidates.push({ field, value, quote, certainty: "EXPLICIT" });
  };
  for (const fact of emailRoleFacts(emailBody))
    add(fact.field, fact.value, fact.quote);
  for (const match of emailBody.matchAll(
    /\b(\d+)\s*[x×*]\s*(20GP|40GP|40HC|40HQ|45HC|45GP)\b/gi,
  )) {
    const raw = match[2].toUpperCase();
    add("quantity", match[1], match[0]);
    add(
      "equipment",
      ISO_TO_UI_EQUIPMENT_MAP[raw] || raw.replace("40HQ", "40HC"),
      match[0],
    );
  }
  for (const qty of emailBody.matchAll(
    /(?:qty|quantity|số lượng|数量)\s*[:：]?\s*(\d+)/gi,
  ))
    add("quantity", qty[1], qty[0]);
  for (const line of emailBody.split(/[\n;]/)) {
    const n = parseEmailCargoWeightKg(line);
    if (n !== undefined) add("cargoWeightKg", String(n), line);
  }
  const commodity =
    /(?:commodity|cargo description|hàng hóa|mặt hàng|品名|货物)\s*[:：]\s*([^\n.;]+)/i.exec(
      emailBody,
    );
  if (commodity) add("commodity", commodity[1].trim(), commodity[1]);
  for (const mode of emailBody.matchAll(/\b(?:CY|SD)\/(?:CY|SD)\b/gi))
    add("serviceMode", mode[0].toUpperCase(), mode[0]);
  const dg = emailHazard(emailBody);
  const dgLine = emailBody
    .split(/\n/)
    .find((line) => emailHazard(line) === dg && dg);
  if (dg && dgLine) add("isHazardous", dg, dgLine.slice(0, 500));
  const un = /\bUN\s*[:\-]?\s*(\d{4})\b/i.exec(emailBody);
  if (un) add("unNumber", un[1], un[0]);
  const imoQuote = EMAIL_IMO_CLASS.exec(emailBody)?.[0];
  if (imoQuote) add("imoClass", emailImoClass(imoQuote), imoQuote);
  for (const line of emailBody.split(/[\n;]/)) {
    const maximum = emailMaxTransshipments(line);
    if (maximum) add("maxTransshipments", maximum, line);
  }
  for (const [pattern, priority] of priorityPhrases) {
    const match = pattern.exec(emailBody);
    if (match) add("priority", priority, match[0]);
  }
  if (candidates.length > 32)
    return {
      extracted: emptyEmailFields(),
      highlights: [],
      evidence: [],
      warnings: [
        "Email có nhiều thông tin; hãy tách từng lô hoặc rút gọn để phân tích.",
      ],
    };
  return groundEmailCandidates(emailBody, candidates);
}

/** Leading container count from values like "2x40HC (2 containers)", "3", "3 cont". */
export function parseExtractedQuantity(value?: string): number | undefined {
  if (!value || value === 'Not provided') return undefined;
  const m = value.trim().match(/^(\d{1,3})/);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/** Gross weight in kg from text such as "18,500 kg", "12.5 tấn", "20 MT", "22 tons". */
export function parseEmailCargoWeightKg(text: string): number | undefined {
  const m = [...text.matchAll(EMAIL_WEIGHT)][0];
  if (!m) return undefined;
  const raw = m[1];
  // "18,500" / "18.500" = thousands separator; "12.5" / "12,5" = decimal
  const isThousands = /^\d{1,3}([.,]\d{3})+$/.test(raw);
  const num = isThousands ? Number(raw.replace(/[.,]/g, '')) : Number(raw.replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const kg = /^kg|^kilo|公斤|千克/i.test(m[2]) ? num : num * 1000;
  return kg;
}

export function normalizeDateString(input: string): string {
  const value = input.trim();
  let year: number, month: number, day: number;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else if ((match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value))) {
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
  } else if ((match = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(value))) {
    day = Number(match[1]);
    month =
      [
        'jan',
        'feb',
        'mar',
        'apr',
        'may',
        'jun',
        'jul',
        'aug',
        'sep',
        'oct',
        'nov',
        'dec',
      ].indexOf(match[2].slice(0, 3).toLowerCase()) + 1;
    year = Number(match[3]);
  } else return '';
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    return '';
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Generates concise, colleague-like Vietnamese Route Intelligence advice
 * based strictly on the available schedule data.
 */
/** One ordering and scoring policy for Planner, comparison and server recommendations. */
export function computeRouteIntelligence(
  schedules: ScheduleOption[],
  filters: PlannerSearchFilters,
  rateOffers: DemoFreightRateOffer[] = [],
  now: number = Date.now(),
  candidateSchedules: ScheduleOption[] = schedules,
): RouteIntelligenceSummary {
  const etaDay = (s: ScheduleOption) => s.eta.split(' ')[0];
  const hasEtd = (s: ScheduleOption) => scheduleDayTime(s.etd) !== undefined;
  const hasEta = (s: ScheduleOption) => scheduleDayTime(s.eta) !== undefined;
  const hasTransit = (s: ScheduleOption) => knownTransitDays(s.transitDays);
  const hasDeadline = evaluateEtaDeadline('', filters.latestEta).state !== 'NO_DEADLINE';
  const compliantOptions = schedules.filter(
    s => !hasDeadline || evaluateEtaDeadline(s.eta, filters.latestEta).state === 'ON_TIME',
  );
  const nonCompliantOptions = schedules.flatMap(option => {
    const assessment = evaluateEtaDeadline(option.eta, filters.latestEta);
    return assessment.state === 'LATE' ? [{ option, daysOverdue: assessment.daysLate! }] : [];
  });
  const pool = compliantOptions.length ? compliantOptions : schedules;
  const byEta = (a: ScheduleOption, b: ScheduleOption) =>
    Number(hasEta(b)) - Number(hasEta(a)) ||
    a.eta.localeCompare(b.eta) ||
    a.id.localeCompare(b.id);
  const byTransit = (a: ScheduleOption, b: ScheduleOption) =>
    Number(hasTransit(b)) - Number(hasTransit(a)) ||
    (a.transitDays ?? Infinity) - (b.transitDays ?? Infinity) ||
    byEta(a, b);
  const byTransfers = (a: ScheduleOption, b: ScheduleOption) =>
    (transshipmentCountOf(a) ?? Infinity) -
      (transshipmentCountOf(b) ?? Infinity) || byTransit(a, b);
  const earliestEtaOption = pool.filter(hasEta).sort(byEta)[0] || null;
  const shortestTransitOption =
    pool.filter(hasTransit).sort(byTransit)[0] || null;
  const fewestTransshipmentOption =
    pool
      .filter((s) => transshipmentCountOf(s) !== undefined)
      .sort(byTransfers)[0] || null;
  const priced = pool.flatMap((opt) => {
    const rate = actionableRateFor(
      opt,
      filters,
      rateOffers,
      candidateSchedules,
      now,
    );
    if (!rate) return [];
    const basis = commercialPriceBasis(rate);
    return eligibleCommercialPrice(basis, now) ? [{ opt, rate, basis }] : [];
  });
  // LIVE evidence is ranked separately; MOCK remains visible without competing with it.
  const live = priced.filter((x) => x.basis.sourceMode === 'LIVE');
  const primary = live.length ? live : priced;
  const priceComparisonIssue = primary.length
    ? primary
        .map((x) => commercialComparisonIssue(primary[0].basis, x.basis, now))
        .find(Boolean)
    : 'Chưa đủ giá còn hiệu lực và phạm vi phí xác định để so sánh.';
  // Never pick an arbitrary fee scope as the cheapest group. Preserve every row,
  // explain incompatibility, and use ETA ordering until a comparison is supported.
  const comparable = priceComparisonIssue ? [] : primary;
  const priceOrder = [...comparable].sort(
    (a, b) => a.rate.unitPrice - b.rate.unitPrice || byEta(a.opt, b.opt),
  );
  const lowestPriceOption = priceOrder[0]?.opt || null;
  const scores = new Map<string, number>();
  const balanceCandidates = comparable.filter((x) => hasEta(x.opt));
  if (balanceCandidates.length) {
    const prices = balanceCandidates.map((x) => x.rate.unitPrice);
    const dates = balanceCandidates.map((x) => Date.parse(etaDay(x.opt)));
    const minPrice = Math.min(...prices),
      maxPrice = Math.max(...prices);
    const minEta = Math.min(...dates),
      maxEta = Math.max(...dates);
    for (const x of balanceCandidates) {
      const priceNorm =
        maxPrice > minPrice
          ? (x.rate.unitPrice - minPrice) / (maxPrice - minPrice)
          : 0;
      const etaNorm =
        maxEta > minEta
          ? (Date.parse(etaDay(x.opt)) - minEta) / (maxEta - minEta)
          : 0;
      scores.set(x.opt.id, etaNorm * 0.55 + priceNorm * 0.45);
    }
  }
  const balanceOrder = [...balanceCandidates].sort(
    (a, b) =>
      scores.get(a.opt.id)! - scores.get(b.opt.id)! || byEta(a.opt, b.opt),
  );
  const bestBalanceOption = balanceOrder[0]?.opt || null;
  const ranked =
    filters.priority === 'LOWEST_PRICE' ? priceOrder : balanceOrder;
  const costPosition = new Map(ranked.map((x, i) => [x.opt.id, i]));
  const order = (rows: ScheduleOption[]) =>
    [...rows].sort((a, b) => {
      if (filters.priority === 'SHORTEST_TRANSIT') return byTransit(a, b);
      if (filters.priority === 'FEWEST_TRANSSHIPMENTS')
        return byTransfers(a, b);
      if (filters.priority === 'EARLIEST_ETD')
        return Number(hasEtd(b)) - Number(hasEtd(a)) || a.etd.localeCompare(b.etd) || byEta(a, b);
      if (
        filters.priority === 'LOWEST_PRICE' ||
        filters.priority === 'BEST_BALANCE'
      ) {
        const pa = costPosition.get(a.id),
          pb = costPosition.get(b.id);
        if (pa !== undefined || pb !== undefined)
          return (pa ?? Infinity) - (pb ?? Infinity);
      }
      return byEta(a, b);
    });
  const orderedOptions = [
    ...order(pool),
    ...(compliantOptions.length
      ? order(schedules.filter((x) => !compliantOptions.includes(x)))
      : []),
  ];
  const recommendedOption = orderedOptions[0] || null;
  const explanationText = !recommendedOption
    ? 'Chưa có phương án phù hợp với điều kiện đang chọn.'
    : filters.priority === 'BEST_BALANCE' && bestBalanceOption
      ? `Đề xuất ${recommendedOption.motherVessel}: cân bằng 55% thời gian đến và 45% giá, chuẩn hóa trong nhóm cùng điều kiện.`
      : `Đề xuất ${recommendedOption.motherVessel} theo tiêu chí ưu tiên đang chọn.`;
  return {
    earliestEtaOption,
    shortestTransitOption,
    fewestTransshipmentOption,
    lowestPriceOption,
    bestBalanceOption,
    compliantOptions,
    nonCompliantOptions,
    recommendedOption,
    orderedOptions,
    priceComparisonIssue:
      priceComparisonIssue ||
      (filters.priority === 'BEST_BALANCE' && !balanceCandidates.length
        ? 'Chưa có ETA xác định để chấm điểm cân bằng.'
        : undefined),
    explanationText,
    priority: filters.priority,
    hasEtaDeadline: hasDeadline,
  };
}

const VN_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * Staff-facing time of an option. Only an itinerary derived from Prices offer
 * legs (`pricesDerived`) is converted: the offer states UTC instants and no port
 * offset, so it is shown in Vietnam time ("giờ VN", IANA Asia/Ho_Chi_Minh) —
 * never with a guessed port offset. Schedules times keep their stated
 * presentation, including a legitimate "UTC" port offset. Display only: data,
 * filtering, matching and saved evidence keep the original instants.
 */
export function formatOptionTime(
  wallClock: string | undefined,
  zone: string | undefined,
  pricesDerived: boolean,
): { text: string; zone: string } {
  if (!pricesDerived || zone !== 'UTC' || isMissing(wallClock))
    return { text: formatViDateTime(wallClock), zone: zone || '' };
  const t = Date.parse(`${wallClock!.trim().replace(' ', 'T')}:00Z`);
  if (!Number.isFinite(t)) return { text: formatViDateTime(wallClock), zone: 'UTC' };
  const p = Object.fromEntries(VN_PARTS.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { text: `${p.day}/${p.month}/${p.year} · ${p.hour}:${p.minute}`, zone: 'giờ VN' };
}

/** Shared user-selection policy; unknown route metrics stay visible as unknown. */
export type PlannerDecisionSelection = Pick<PlannerSearchFilters,
  'polCode' | 'podCode' | 'etdFrom' | 'etdTo' | 'latestEta' |
  'maxTransshipments' | 'carrierFilter' | 'maxBudgetPerContainerUsd'>;

export function plannerDecisionSelection(filters: PlannerSearchFilters): PlannerDecisionSelection {
  const { polCode, podCode, etdFrom, etdTo, latestEta, maxTransshipments, carrierFilter, maxBudgetPerContainerUsd } = filters;
  return { polCode, podCode, etdFrom: etdFrom || '', etdTo: etdTo || '', latestEta: latestEta || '',
    maxTransshipments, carrierFilter: carrierFilter || 'ALL', maxBudgetPerContainerUsd: maxBudgetPerContainerUsd ?? null };
}

export function filterPlannerOptions(
  schedules: ScheduleOption[],
  filters: PlannerSearchFilters,
  offers: DemoFreightRateOffer[],
  now = Date.now(),
  candidates = schedules,
): ScheduleOption[] {
  return schedules.filter(opt => {
    if (opt.pol.unlocode !== filters.polCode || opt.pod.unlocode !== filters.podCode) return false;
    const transfers = transshipmentCountOf(opt);
    if (transfers !== undefined && transfers > filters.maxTransshipments) return false;
    if (filters.carrierFilter && filters.carrierFilter !== 'ALL' && opt.carrierCode.toUpperCase() !== filters.carrierFilter) return false;
    const etd = opt.etd.split(' ')[0];
    if (Number.isFinite(Date.parse(etd)) && (
      (filters.etdFrom && etd < filters.etdFrom) || (filters.etdTo && etd > filters.etdTo)
    )) return false;
    if (filters.maxBudgetPerContainerUsd != null && !withinUsdBudget(
      actionableRateFor(opt, filters, offers, candidates, now), filters.maxBudgetPerContainerUsd, now,
    )) return false;
    return true;
  });
}
