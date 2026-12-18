// What this machine has spent: the worker's ledger and the director's turns,
// with the filters the two books never had a screen for.
//
// A project on this computer is not billed by a wallet. The rows are the
// record of calls that already happened — dollars where a price was known,
// tokens and credits where that is what the provider counted.

import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, Search, Wallet, X } from "lucide-react";
import { useLiveQuery } from "../../hooks/useLiveQuery";
import { loadSpend } from "../../lib/db/spend";
import {
  CATEGORY_LABEL, filterSpend, optionsOf, spendTotals, type SpendLine,
} from "../../lib/spend";
import "../../styles/redesign.css";

const PERIODS: { days: number | null; label: string }[] = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: null, label: "All" },
];

const usd2 = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const usd4 = new Intl.NumberFormat(undefined, {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4,
});
const num = new Intl.NumberFormat();

function money(n: number | null): string {
  if (n == null) return "—";
  const abs = Math.abs(n);
  return (abs !== 0 && abs < 0.01 ? usd4 : usd2).format(n);
}

/** A chosen value stays in its menu after the other filters drop it from the list. */
function keep(options: string[], current: string): string[] {
  return current && !options.includes(current) ? [current, ...options] : options;
}

function when(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function usage(l: SpendLine): string {
  if (l.tokensIn != null && l.tokensOut != null) {
    return `${num.format(l.tokensIn)} in · ${num.format(l.tokensOut)} out`;
  }
  if (l.tokensOut != null) return `${num.format(l.tokensOut)} tokens`;
  if (l.tokensIn != null) return `${num.format(l.tokensIn)} in`;
  if (l.credits != null) return `${num.format(l.credits)} credits`;
  return "—";
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="pj-sort co-field">
      <span className="ws-mlabel">{label}</span>
      {children}
    </label>
  );
}

export default function CostsView({ projectId, projectTitle }: {
  projectId: string | null;
  projectTitle?: string | null;
}) {
  const { data, loading, error, reload } = useLiveQuery(
    () => loadSpend(),
    ["cost_ledger", "chat_messages", "chat_threads", "projects"],
  );
  const lines = data?.lines ?? [];

  const [days, setDays] = useState<number | null>(30);
  const [project, setProject] = useState(projectId ?? "");
  const [category, setCategory] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [text, setText] = useState("");

  // Opening the page from a project starts on that project. Changing project
  // in the top bar follows; picking All is a filter, and it stays until the
  // project itself changes.
  useEffect(() => { setProject(projectId ?? ""); }, [projectId]);

  const periodScoped = useMemo(
    () => filterSpend(lines, { days, projectId: "", category: "", provider: "", model: "", text: "" }),
    [lines, days],
  );
  const shown = useMemo(
    () => filterSpend(lines, { days, projectId: project, category, provider, model, text }),
    [lines, days, project, category, provider, model, text],
  );
  const totals = useMemo(() => spendTotals(shown), [shown]);

  const projects = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of periodScoped) if (l.projectId) map.set(l.projectId, l.projectTitle);
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [periodScoped]);
  const providers = useMemo(() => keep(optionsOf(periodScoped, "provider"), provider), [periodScoped, provider]);
  const models = useMemo(() => keep(optionsOf(periodScoped, "model"), model), [periodScoped, model]);
  const categories = useMemo(() => keep(optionsOf(periodScoped, "category"), category), [periodScoped, category]);

  const filtered = days !== 30 || project !== (projectId ?? "") || !!category || !!provider || !!model || !!text.trim();
  const clear = () => {
    setDays(30); setProject(projectId ?? ""); setCategory(""); setProvider(""); setModel(""); setText("");
  };

  return (
    <div className="pj co">
      <header className="pj-head">
        <div className="pj-title">
          <h1 className="ws-h1">Costs</h1>
          <span className="mono" style={{ color: "var(--low)", fontSize: 12 }}>
            {loading && !lines.length ? "Loading…" : `${num.format(totals.rows)} row${totals.rows === 1 ? "" : "s"}`}
          </span>
        </div>
      </header>

      <div className="co-stats" aria-label="Totals for the current filters">
        <div className="co-stat">
          <div className="k">Spent</div>
          <div className="v">{money(totals.usd)}</div>
          <div className="s">{totals.unpriced
            ? `${num.format(totals.unpriced)} unpriced`
            : "priced calls"}</div>
        </div>
        <div className="co-stat">
          <div className="k">Tokens</div>
          <div className="v">{num.format(totals.tokens)}</div>
          <div className="s">in and out, where counted</div>
        </div>
        <div className="co-stat">
          <div className="k">Credits</div>
          <div className="v">{num.format(totals.credits)}</div>
          <div className="s">provider credits, not dollars</div>
        </div>
      </div>

      <div className="co-filters">
        <div className="pj-seg" role="group" aria-label="Time range">
          {PERIODS.map((p) => (
            <button key={p.label} type="button" className={days === p.days ? "on" : ""}
                    aria-pressed={days === p.days} onClick={() => setDays(p.days)}>
              {p.label}
            </button>
          ))}
        </div>
        <Field label="Project">
          <select aria-label="Project" value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">All projects</option>
            {project && !projects.some(([id]) => id === project) && (
              <option value={project}>{projectTitle || "This project"}</option>
            )}
            {projects.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        </Field>
        <Field label="Kind">
          <select aria-label="Kind" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All kinds</option>
            {categories.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c] ?? c}</option>)}
          </select>
        </Field>
        <Field label="Provider">
          <select aria-label="Provider" value={provider} onChange={(e) => setProvider(e.target.value)}>
            <option value="">All providers</option>
            {providers.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </Field>
        <Field label="Model">
          <select aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">All models</option>
            {models.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </Field>
        <label className="pj-search">
          <Search size={14} aria-hidden="true" />
          <input value={text} onChange={(e) => setText(e.target.value)}
                 placeholder="Search notes, models, providers" aria-label="Search spend" />
          {text && (
            <button type="button" aria-label="Clear search" onClick={() => setText("")}>
              <X size={13} />
            </button>
          )}
        </label>
        {filtered && (
          <button type="button" className="ws-ghost" onClick={clear}>Clear filters</button>
        )}
      </div>

      {data?.truncated && (
        <div className="pj-state">
          Showing the latest 5,000 ledger rows and 5,000 chat turns. Older spend is not in these totals.
        </div>
      )}

      {error && !lines.length && (
        <div className="pj-state err" role="alert">
          <AlertTriangle size={16} />
          <span>Couldn't load spend — {error.message}</span>
          <button className="ws-ghost" onClick={reload}>Try again</button>
        </div>
      )}

      {!loading && !error && !lines.length && (
        <div className="pj-empty">
          <Wallet size={22} aria-hidden="true" />
          <div className="t">Nothing spent yet</div>
          <div className="d">
            Plans, hosted images and voice credits land here after they run.
            A director turn lands here when its token count was written down.
            A local render is electricity, so it is not a row.
          </div>
        </div>
      )}

      {!!lines.length && !shown.length && (
        <div className="pj-state">Nothing matches these filters.</div>
      )}

      {!!shown.length && (
        <div className="co-wrap">
          <table className="co-table">
            <caption className="ws-sr-only">Spend for the current filters</caption>
            <thead>
              <tr>
                <th>When</th>
                <th>Project</th>
                <th>Kind</th>
                <th className="num">Amount</th>
                <th>Provider</th>
                <th>Model</th>
                <th>Usage</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((l) => (
                <tr key={l.id}>
                  <td className="mono">{when(l.at)}</td>
                  <td>{l.projectTitle}</td>
                  <td>{CATEGORY_LABEL[l.category] ?? l.category}</td>
                  <td className="num">
                    {money(l.amountUsd)}
                    {l.estimate && <span className="co-est"> estimate</span>}
                  </td>
                  <td>{l.provider}</td>
                  <td>{l.model || "—"}</td>
                  <td className="mono">{usage(l)}</td>
                  <td className="note" title={l.note}>{l.note || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
