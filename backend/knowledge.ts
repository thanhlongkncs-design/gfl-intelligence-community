/**
 * RAG-lite knowledge base for the Copilot.
 *
 * - Sources: only documents listed as approved in docs/knowledge/manifest.json
 *   (OpenAPI YAML and SOP markdown). Each chunk keeps doc id, title, version
 *   and section, so every answer can cite exactly what it used.
 * - Retrieval: in-memory BM25 over accent-folded tokens with a small
 *   Vietnamese→English synonym map (users ask in Vietnamese, specs are English).
 *   No vector database — the corpus is a few hundred chunks.
 * - Missing evidence: below a minimum score nothing is returned and the
 *   Copilot must say the approved documents do not cover the question.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface KnowledgeChunk {
  id: string; // "<docId>#<n>"
  docId: string;
  docTitle: string;
  version: string;
  section: string;
  text: string;
  /** DRAFT chunks come from demoOnly documents awaiting Owner approval. */
  status: 'APPROVED' | 'DRAFT';
}

export interface KnowledgeHit extends KnowledgeChunk {
  score: number;
}

interface ManifestDoc {
  id: string;
  path: string;
  title: string;
  version: string;
  approved: boolean;
  /** Draft usable only in DEMO mode until approved. */
  demoOnly?: boolean;
  note?: string;
}

const SYNONYMS: Record<string, string[]> = {
  ngay: ['days', 'date'],
  gia: ['price', 'rate', 'prices'],
  cuoc: ['freight', 'rate'],
  'hieu luc': ['valid', 'validity', 'offervalidto'],
  han: ['deadline', 'cutoff', 'latestarrivaldate'],
  'lich tau': ['schedule', 'schedules', 'vessel'],
  tau: ['vessel'],
  cang: ['port', 'location', 'unlocode'],
  'trong luong': ['weight', 'cargogrossweight'],
  'hang nguy hiem': ['dangerous', 'hazardous', 'imo'],
  'bao gia': ['quotation', 'offer', 'quote'],
  loi: ['error', 'errorreason'],
  'khach hang': ['customer', 'customeridentifier'],
  'chuyen tai': ['transhipment', 'transshipment'],
  'khoi hanh': ['departure', 'earliestdeparturedate'],
  'so luong': ['units', 'quantity', 'requestedequipmentunits'],
  'tang gia': ['gri', 'subjecttogri'],
  'han muc': ['quota', 'limit'],
  'thanh pho lan can': ['twincity', 'twin'],
  'phi huy': ['cancellation'],
};

const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'in', 'for', 'what', 'how', 'does',
  'la', 'va', 'cua', 'co', 'khong', 'cho', 'nao', 'bao', 'nhieu', 'thi', 'duoc', 'hom', 'nay',
  'toi', 'ban', 'gi', 'nhu', 'can', 'mot', 'cac', 'nhung', 'voi', 'trong', 'tu', 'den', 'sau', 'truoc',
]);

/** Lowercase, strip Vietnamese diacritics, split camelCase. */
export function foldText(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

function tokenize(text: string): string[] {
  return foldText(text)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function expandQuery(query: string): string[] {
  const folded = foldText(query);
  const tokens = tokenize(query);
  for (const [vi, en] of Object.entries(SYNONYMS)) {
    if (folded.includes(vi)) tokens.push(...en);
  }
  return [...new Set(tokens)];
}

function chunkMarkdown(doc: ManifestDoc, text: string): KnowledgeChunk[] {
  const body = text.replace(/^---[\s\S]*?---\s*/, '');
  const parts = body.split(/\n(?=#{1,3} )/);
  return parts
    .map((p, i) => ({
      id: `${doc.id}#${i}`,
      docId: doc.id,
      docTitle: doc.title,
      version: doc.version,
      section: (p.match(/^#{1,3} (.+)/)?.[1] || doc.title).trim(),
      text: p.trim(),
      status: (doc.approved ? 'APPROVED' : 'DRAFT') as KnowledgeChunk['status'],
    }))
    .filter((c) => c.text.length > 20);
}

/** Splits OpenAPI YAML at paths, schemas and FAQ <summary> blocks, keeping the key path as section. */
function chunkYaml(doc: ManifestDoc, text: string): KnowledgeChunk[] {
  const lines = text.split('\n');
  const chunks: KnowledgeChunk[] = [];
  let current: string[] = [];
  let section = 'info';
  let parents: string[] = [];
  const flush = () => {
    const body = current.join('\n').trim();
    if (body.length > 40) {
      // Long blocks are split further so one hit stays readable.
      for (let i = 0; i < body.length; i += 2400) {
        chunks.push({
          id: `${doc.id}#${chunks.length}`,
          docId: doc.id,
          docTitle: doc.title,
          version: doc.version,
          section,
          text: body.slice(i, i + 2400),
          status: (doc.approved ? 'APPROVED' : 'DRAFT') as KnowledgeChunk['status'],
        });
      }
    }
    current = [];
  };
  for (const line of lines) {
    const key = line.match(/^( {0,4})([A-Za-z/{}][\w/{}.-]*):\s*$/);
    const faq = line.match(/<summary>(.+?)<\/summary>/);
    if (key) {
      const depth = key[1].length / 2;
      parents = [...parents.slice(0, depth), key[2]];
      if (depth <= 2) {
        flush();
        section = parents.join(' › ');
      }
    } else if (faq) {
      flush();
      section = `FAQ › ${faq[1].trim()}`;
    }
    current.push(line);
  }
  flush();
  return chunks;
}

export class KnowledgeBase {
  private chunks: KnowledgeChunk[] = [];
  private tokens: string[][] = [];
  private df = new Map<string, number>();
  private avgLen = 1;
  readonly documents: Array<
    Pick<ManifestDoc, 'id' | 'title' | 'version' | 'note'> & { chunks: number; status: 'APPROVED' | 'DRAFT' }
  > = [];

  constructor(private readonly rootDir: string) {
    this.load();
  }

  private load(): void {
    const manifestPath = path.join(this.rootDir, 'docs/knowledge/manifest.json');
    let manifest: { documents?: ManifestDoc[] } = {};
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      return; // no manifest → no knowledge (Copilot reports missing evidence)
    }
    for (const doc of manifest.documents || []) {
      // Unapproved documents are skipped unless explicitly marked as a DEMO draft.
      if (!doc.approved && !doc.demoOnly) continue;
      let text: string;
      try {
        text = fs.readFileSync(path.join(this.rootDir, doc.path), 'utf8');
      } catch {
        continue;
      }
      const docChunks = doc.path.endsWith('.md') ? chunkMarkdown(doc, text) : chunkYaml(doc, text);
      this.chunks.push(...docChunks);
      this.documents.push({
        id: doc.id,
        title: doc.title,
        version: doc.version,
        note: doc.note,
        chunks: docChunks.length,
        status: (doc.approved ? 'APPROVED' : 'DRAFT') as KnowledgeChunk['status'],
      });
    }
    this.tokens = this.chunks.map((c) => tokenize(`${c.section} ${c.text}`));
    for (const toks of this.tokens) for (const t of new Set(toks)) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.avgLen = this.tokens.reduce((s, t) => s + t.length, 0) / Math.max(1, this.tokens.length);
  }

  /**
   * BM25 search; returns at most `k` hits scoring at least `minScore`.
   * Draft (demoOnly) chunks are excluded unless `includeDrafts` is true.
   */
  search(query: string, k = 4, minScore = 4, options: { includeDrafts?: boolean } = {}): KnowledgeHit[] {
    const q = expandQuery(query);
    if (q.length === 0) return [];
    const N = this.chunks.length;
    const scored = this.tokens.map((toks, i) => {
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      let score = 0;
      for (const term of q) {
        const f = tf.get(term);
        if (!f) continue;
        const idf = Math.log(1 + (N - (this.df.get(term) || 0) + 0.5) / ((this.df.get(term) || 0) + 0.5));
        score += (idf * f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (toks.length / this.avgLen)));
      }
      return { i, score };
    });
    return scored
      .filter((s) => s.score >= minScore && (options.includeDrafts || this.chunks[s.i].status === 'APPROVED'))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map((s) => ({ ...this.chunks[s.i], score: Math.round(s.score * 100) / 100 }));
  }

  size(): number {
    return this.chunks.length;
  }
}
