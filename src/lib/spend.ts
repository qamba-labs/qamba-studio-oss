// One line of spend, whether it came from cost_ledger or from a director turn.
//
// The ledger books dollars (and, for ElevenLabs, a credit count). A director
// reply books tokens on the chat message and often no dollars at all — a
// priced turn and an unpriced one have to stay distinguishable, so a missing
// amount stays null rather than becoming $0.

export const SPEND_CATEGORIES = [
  "llm", "chat", "api_generation", "gpu_time", "storage", "higgsfield",
] as const;

export type SpendCategory = (typeof SPEND_CATEGORIES)[number];

export const CATEGORY_LABEL: Record<string, string> = {
  llm: "LLM",
  chat: "Director",
  api_generation: "API",
  gpu_time: "GPU",
  storage: "Storage",
  higgsfield: "Higgsfield",
};

export interface SpendLine {
  id: string;
  at: string;
  projectId: string | null;
  projectTitle: string;
  category: string;
  provider: string;
  model: string;
  /** null: the call happened and nobody priced it. 0: it was free. */
  amountUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  credits: number | null;
  note: string;
  estimate: boolean;
}

export interface SpendQuery {
  /** null is all time */
  days: number | null;
  projectId: string;
  category: string;
  provider: string;
  model: string;
  text: string;
}

export interface SpendTotals {
  usd: number;
  tokens: number;
  credits: number;
  /** rows whose dollar figure was never reported */
  unpriced: number;
  rows: number;
}

const num = (s: string) => Number(s.replace(/,/g, ""));

/** "12,400 in / 3,000 out" as the planner writes it into the ledger note. */
export function tokensFromNote(note: string | null): { inn: number; out: number } | null {
  const m = /([\d,]+)\s+in\b[^/]*\/\s*([\d,]+)\s+out\b/.exec(note ?? "");
  if (!m) return null;
  const inn = num(m[1]);
  const out = num(m[2]);
  if (!Number.isFinite(inn) || !Number.isFinite(out)) return null;
  return { inn, out };
}

/**
 * Provider and model off one stored string.
 *
 * `byok:openai:gpt-6-luna` is provider openai, model gpt-6-luna. The model
 * may itself contain a colon (`local/qwen3:27b` does), so only the first
 * colon after the provider splits it. `elevenlabs:eleven_v3` is the same
 * shape without the byok prefix. A bare id is the provider, and for an API
 * generation it is also the model — hosted images are booked that way.
 */
export function splitSpend(
  provider: string | null,
  note: string | null,
  category: string,
): { provider: string; model: string } {
  const raw = (provider ?? "").trim();
  const plan = /^plan_storyboard\s+(\S+)/.exec(note ?? "");
  const planned = plan?.[1] ?? "";
  if (raw.startsWith("byok:")) {
    const rest = raw.slice(5);
    const i = rest.indexOf(":");
    if (i < 0) return { provider: rest || "unknown", model: planned };
    return { provider: rest.slice(0, i) || "unknown", model: planned || rest.slice(i + 1) };
  }
  const colon = raw.indexOf(":");
  if (colon > 0) {
    return {
      provider: raw.slice(0, colon),
      model: planned || raw.slice(colon + 1),
    };
  }
  if (planned) return { provider: raw || "unknown", model: planned };
  if (raw) return { provider: raw, model: category === "api_generation" ? raw : "" };
  return { provider: "unknown", model: planned };
}

export function ledgerLine(row: {
  id: string;
  project_id: string | null;
  category: string;
  provider: string | null;
  amount_usd: number;
  quantity: number | null;
  unit: string | null;
  note: string | null;
  estimate: boolean;
  occurred_at: string;
}, projectTitle: string): SpendLine {
  const who = splitSpend(row.provider, row.note, row.category);
  const parsed = tokensFromNote(row.note);
  const qty = row.quantity == null || !Number.isFinite(row.quantity) ? null : row.quantity;
  const tokens = parsed
    ? { tokensIn: parsed.inn, tokensOut: parsed.out, credits: null as number | null }
    : row.unit === "credits"
      ? { tokensIn: null, tokensOut: null, credits: qty }
      : row.unit === "tokens"
        ? { tokensIn: null, tokensOut: qty, credits: null }
        : { tokensIn: null, tokensOut: null, credits: null };
  // A model nobody has a price for is booked as $0 with the estimate flag,
  // which is not the same thing as a call that was free.
  const amount = Number.isFinite(row.amount_usd) ? row.amount_usd : null;
  return {
    id: row.id,
    at: row.occurred_at,
    projectId: row.project_id,
    projectTitle: projectTitle || "No project",
    category: row.category,
    provider: who.provider,
    model: who.model,
    amountUsd: amount === 0 && row.estimate ? null : amount,
    ...tokens,
    note: row.note ?? "",
    estimate: row.estimate,
  };
}

export function chatLine(row: {
  id: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  created_at: string;
}, thread: { project_id: string | null; backend: string | null; title: string | null } | undefined,
  projectTitle: string): SpendLine {
  const who = splitSpend(thread?.backend ?? null, null, "chat");
  return {
    id: `chat:${row.id}`,
    at: row.created_at,
    projectId: thread?.project_id ?? null,
    projectTitle: projectTitle || "No project",
    category: "chat",
    provider: who.provider,
    model: who.model,
    amountUsd: row.cost_usd == null || !Number.isFinite(row.cost_usd) ? null : row.cost_usd,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    credits: null,
    note: thread?.title ? `Director · ${thread.title}` : "Director",
    estimate: false,
  };
}

export function filterSpend(lines: SpendLine[], q: SpendQuery, now = Date.now()): SpendLine[] {
  const text = q.text.trim().toLowerCase();
  const since = q.days == null ? null : now - q.days * 86_400_000;
  return lines.filter((l) => {
    if (since != null) {
      const t = Date.parse(l.at);
      if (!Number.isFinite(t) || t < since) return false;
    }
    if (q.projectId && l.projectId !== q.projectId) return false;
    if (q.category && l.category !== q.category) return false;
    if (q.provider && l.provider !== q.provider) return false;
    if (q.model && l.model !== q.model) return false;
    if (text) {
      const hay = `${l.projectTitle} ${l.provider} ${l.model} ${l.note} ${CATEGORY_LABEL[l.category] ?? l.category}`.toLowerCase();
      if (!hay.includes(text)) return false;
    }
    return true;
  });
}

export function spendTotals(lines: SpendLine[]): SpendTotals {
  let usd = 0;
  let tokens = 0;
  let credits = 0;
  let unpriced = 0;
  for (const l of lines) {
    if (l.amountUsd == null) unpriced += 1;
    else usd += l.amountUsd;
    tokens += (l.tokensIn ?? 0) + (l.tokensOut ?? 0);
    credits += l.credits ?? 0;
  }
  return { usd, tokens, credits, unpriced, rows: lines.length };
}

/** Distinct non-empty values, sorted, for a filter menu. */
export function optionsOf(lines: SpendLine[], key: "provider" | "model" | "category"): string[] {
  const set = new Set<string>();
  for (const l of lines) {
    const v = l[key];
    if (v) set.add(v);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}
