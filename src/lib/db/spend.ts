// Every dollar and token this machine has written down, as one list.
//
// cost_ledger is the worker's book: plans, hosted images, ElevenLabs credits.
// A director reply never reaches that book — its tokens sit on the chat
// message — so both are read and the screen treats them as one history.
// Capped, and the cap is reported: a sum of a silent prefix is the bug the
// old Costs page shipped.

import { localFrom } from "../localQuery";
import { localStores } from "../localPlane";
import { pageThrough } from "./paging";
import { chatLine, ledgerLine, type SpendLine } from "../spend";

export const SPEND_CAP = 5000;

interface LedgerRow {
  id: string;
  project_id: string | null;
  category: string;
  provider: string | null;
  amount_usd: number | string | null;
  quantity: number | string | null;
  unit: string | null;
  note: string | null;
  estimate: boolean | null;
  occurred_at: string;
}

interface ThreadRow {
  id: string;
  project_id: string | null;
  backend: string | null;
  title: string | null;
}

interface MsgRow {
  id: string;
  thread_id: string;
  role: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | string | null;
  created_at: string;
}

export interface SpendLoad {
  lines: SpendLine[];
  /** true when a table came back full, so older rows are not in the totals */
  truncated: boolean;
}

const asNum = (v: number | string | null | undefined): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Every local project, not the one the URL has open. */
async function across<T>(
  table: string, columns: string, order: string | null,
): Promise<{ rows: T[]; full: boolean }> {
  const parts = await Promise.all(localStores().map(async (store) => {
    const q = () => localFrom(store, table).select(columns);
    if (!order) {
      const res = await q();
      if (res.error) throw new Error(res.error.message);
      return { rows: (res.data ?? []) as T[], full: false };
    }
    const rows = await pageThrough<T>(
      () => q().order(order, { ascending: false }),
      SPEND_CAP,
    );
    return { rows, full: rows.length >= SPEND_CAP };
  }));
  return {
    rows: parts.flatMap((p) => p.rows),
    full: parts.some((p) => p.full),
  };
}

export async function loadSpend(): Promise<SpendLoad> {
  // `supabase.from` answers a project table from whichever project is open.
  // Spend is a fact about the machine, so it is read from every local store.
  const [ledger, projects, threads, messages] = await Promise.all([
    across<LedgerRow>(
      "cost_ledger",
      "id,project_id,category,provider,amount_usd,quantity,unit,note,estimate,occurred_at",
      "occurred_at",
    ),
    across<{ id: string; title: string }>("projects", "id,title", null),
    across<ThreadRow>("chat_threads", "id,project_id,backend,title", null),
    across<MsgRow>(
      "chat_messages",
      "id,thread_id,role,tokens_in,tokens_out,cost_usd,created_at",
      "created_at",
    ),
  ]);

  const title = new Map<string, string>(projects.rows.map((p) => [p.id, p.title]));
  const threadById = new Map<string, ThreadRow>(threads.rows.map((t) => [t.id, t]));

  const lines: SpendLine[] = ledger.rows.map((r) => ledgerLine({
    id: r.id,
    project_id: r.project_id,
    category: r.category,
    provider: r.provider,
    amount_usd: asNum(r.amount_usd) ?? 0,
    quantity: asNum(r.quantity),
    unit: r.unit,
    note: r.note,
    estimate: !!r.estimate,
    occurred_at: r.occurred_at,
  }, r.project_id ? title.get(r.project_id) ?? "Untitled project" : "No project"));

  for (const m of messages.rows) {
    if (m.role !== "assistant") continue;
    if (m.tokens_in == null && m.tokens_out == null && m.cost_usd == null) continue;
    const th = threadById.get(m.thread_id);
    const pid = th?.project_id ?? null;
    lines.push(chatLine({
      id: m.id,
      tokens_in: m.tokens_in,
      tokens_out: m.tokens_out,
      cost_usd: asNum(m.cost_usd),
      created_at: m.created_at,
    }, th, pid ? title.get(pid) ?? "Untitled project" : "No project"));
  }

  lines.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const truncated = ledger.full || messages.full || lines.length > SPEND_CAP;
  return { lines: lines.slice(0, SPEND_CAP), truncated };
}
