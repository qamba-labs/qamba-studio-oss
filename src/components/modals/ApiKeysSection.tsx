// Your own provider keys — the BYOK tab of the local-engine window.
//
// IT LIVES HERE BECAUSE IT IS THE SAME DECISION as the two tabs beside it:
// where does this render happen and what does it cost. The engine tab answers
// "on this machine, free, bounded by the hardware"; this one answers "on
// someone else's GPU, on my card, with no download". Putting keys in project
// settings would have made them a property of a project, which they are not —
// a key is a property of this machine, like the engine and the Ollama beside
// it, and it outlives every project on it.
//
// THE VALUE IS NEVER DISPLAYED, because it is never READABLE — `secrets.rs`
// has no command that hands one back. So a stored key is shown as its last
// four characters and the date it was stored, which is enough to answer "is
// this the key I rotated" and nothing more. The input is write-only by the
// same construction: what you type can be revealed, what is stored cannot.
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  Check, ExternalLink, Eye, EyeOff, KeyRound, Loader2, Plus, Trash2,
  TriangleAlert, X,
} from "lucide-react";
import {
  keyShapeWarning, visibleProviders, type ByokProvider,
} from "../../lib/byokProviders";
import {
  customId, endpointAlreadyOffered, endpointError,
  type CustomModel,
} from "../../lib/byokCatalog";
import {
  addCustomModel, removeKey, setKey, verifyKey,
} from "../../lib/byok";
import { setGrokCliEnabled, setKlingMcpEnabled, useByok, useGrokCliEnabled, useKlingMcpEnabled } from "../../hooks/useByok";
import {
  grokCliProbed, grokCliRun, grokCliSnapshot, parseGrokResult, refreshGrokCli, subscribeGrokCli,
} from "../../lib/grokCli";
import { openExternal } from "../../lib/desktop";
import {
  klingMcpLogin, klingMcpProbed, klingMcpSnapshot, refreshKlingMcp, subscribeKlingMcp,
} from "../../lib/klingMcp";

const INK = "var(--body-dim)";
const MUTE = "var(--low)";
const OK = "var(--st-generated-ink)";
const WARN = "var(--warn)";
const BAD = "var(--bad)";
const ACCENT = "var(--blue-ink)";

function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  const wash = (pct: number) => `color-mix(in srgb, ${tone} ${pct}%, transparent)`;
  return (
    <span className="mono" style={{
      fontSize: 10.5, padding: "2px 7px", borderRadius: 999, whiteSpace: "nowrap",
      color: tone, background: wash(10), border: `1px solid ${wash(24)}`,
    }}>{children}</span>
  );
}

const UNLOCK_LABEL: Record<string, string> = {
  generate: "image & video models",
  chat: "director + one-shot chats",
  planner: "the storyboard planner",
  speak: "voice, on this machine",
};


const when = (secs: number) => {
  if (!secs) return "";
  const d = new Date(secs * 1000);
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
};

/* ── one provider ───────────────────────────────────────────────────────── */

function ProviderCard({ p, onChanged }: {
  p: ByokProvider; onChanged: () => void;
}) {
  const { keys } = useByok();
  const stored = keys.find((k) => k.provider === p.id);
  const [draft, setDraft] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState<null | "save" | "verify" | "remove">(null);
  const [msg, setMsg] = useState<{ tone: string; text: string } | null>(null);

  const warn = draft ? keyShapeWarning(p.id, draft) : null;

  const run = async (kind: "save" | "verify" | "remove",
                     fn: () => Promise<string | null>) => {
    setBusy(kind); setMsg(null);
    try {
      const text = await fn();
      if (text) setMsg({ tone: OK, text });
    } catch (e) {
      setMsg({ tone: BAD, text: String((e as Error)?.message ?? e) });
    } finally {
      setBusy(null); onChanged();
    }
  };

  const save = () => run("save", async () => {
    await setKey(p.id, draft);
    setDraft(""); setShow(false);
    // Verify straight after storing rather than as a separate press: the key
    // was just pasted, so this is the moment a typo is cheapest to find. The
    // store already succeeded, so a failed verify is a warning and not a
    // rollback — a key that stored and could not be checked is still stored.
    const v = await verifyKey(p.id);
    if (!v.ok) { setMsg({ tone: WARN, text: `Saved, but ${p.label} did not accept it — ${v.detail}` }); return null; }
    return `Saved and verified. ${v.detail}`;
  });

  return (
    <div className="ws-card" style={{ padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>{p.label}</span>
        {stored?.present && <Pill tone={OK}><Check size={9} /> key stored</Pill>}
        {stored?.present && stored.tail && (
          <span className="mono" style={{ fontSize: 10.5, color: MUTE }}>
            ····{stored.tail}{stored.set_at ? ` · ${when(stored.set_at)}` : ""}
          </span>
        )}
        {stored?.account && <Pill tone={MUTE}>{stored.account}</Pill>}
        {stored?.orphaned && <Pill tone={WARN}>gone from the keychain</Pill>}
        <div style={{ flex: 1 }} />
        {p.unlocks.map((u) => <Pill key={u} tone={MUTE}>{UNLOCK_LABEL[u]}</Pill>)}
      </div>

      <p style={{ fontSize: 11, color: MUTE, margin: "6px 0 8px", lineHeight: 1.55 }}>
        {p.blurb}{" "}
        <button className="ws-link" style={{ color: ACCENT }}
                onClick={() => void openExternal(p.keysUrl)}>
          get a key <ExternalLink size={9} />
        </button>
      </p>

      {stored?.orphaned && (
        <div style={{ display: "flex", gap: 7, alignItems: "flex-start", marginBottom: 8,
                      fontSize: 11, color: WARN, lineHeight: 1.5 }}>
          <TriangleAlert size={12} style={{ flex: "none", marginTop: 2 }} />
          {/* Reported rather than silently repaired: clearing the record would
              erase the only evidence a key used to be here. */}
          <span>
            This app has a record of a {p.label} key and the keychain does not —
            it was probably removed in Keychain Access. Paste it again to restore it.
          </span>
        </div>
      )}

      <div style={{ display: "flex", gap: 7, alignItems: "center" }}>
        <div style={{ position: "relative", flex: 1, minWidth: 0 }}>
          <input
            className="ws-input"
            style={{ width: "100%", height: 36, fontFamily: "var(--mono, monospace)", fontSize: 11.5,
                     padding: "0 34px 0 11px", boxSizing: "border-box" }}
            type={show ? "text" : "password"}
            autoComplete="off" spellCheck={false}
            placeholder={stored?.present ? "Paste a new key to replace the stored one" : `Paste your ${p.label} key`}
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setMsg(null); }}
            onKeyDown={(e) => { if (e.key === "Enter" && draft.trim() && !busy) void save(); }}
          />
          <button type="button" className="ws-link"
                  aria-label={show ? "Hide key" : "Show key"}
                  title={show ? "Hide" : "Show what you typed"}
                  style={{ position: "absolute", right: 4, top: "50%", width: 26, height: 26,
                           display: "inline-flex", alignItems: "center", justifyContent: "center",
                           transform: "translateY(-50%)", color: MUTE }}
                  onClick={() => setShow((v) => !v)}>
            {show ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        </div>
        <button type="button" className="ws-btn primary h36"
                disabled={!draft.trim() || !!busy} onClick={() => void save()}>
          {busy === "save"
            ? <><Loader2 size={13} className="ns-spin" /> Saving…</>
            : <><Check size={13} /> Save</>}
        </button>
        {stored?.present && (
          <>
            <button type="button" className="ws-btn h36" disabled={!!busy}
                    title="Ask the provider whether this key still works. Costs nothing."
                    onClick={() => void run("verify", async () => {
                      const v = await verifyKey(p.id);
                      if (!v.ok) throw new Error(v.detail);
                      return v.detail;
                    })}>
              {busy === "verify" ? <><Loader2 size={13} className="ns-spin" /> Checking…</> : "Check"}
            </button>
            <button type="button" className="ws-btn icon danger h36" disabled={!!busy}
                    aria-label={`Remove the ${p.label} key`}
                    title={`Remove the ${p.label} key`}
                    onClick={() => void run("remove", async () => {
                      await removeKey(p.id); return "Removed.";
                    })}>
              {busy === "remove" ? <Loader2 size={13} className="ns-spin" /> : <Trash2 size={13} />}
            </button>
          </>
        )}
      </div>

      {warn && (
        <div style={{ fontSize: 10.5, color: WARN, marginTop: 6, lineHeight: 1.5 }}>{warn}</div>
      )}
      {msg && (
        <div style={{ fontSize: 10.5, color: msg.tone, marginTop: 6, lineHeight: 1.5 }}>
          {msg.text}
        </div>
      )}
    </div>
  );
}

/* ── Grok CLI, as its own switch ────────────────────────────────────────── */

function GrokCliCard() {
  const on = useGrokCliEnabled();
  const st = useSyncExternalStore(subscribeGrokCli, grokCliSnapshot, grokCliSnapshot);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: string; text: string } | null>(null);

  useEffect(() => { void refreshGrokCli(); }, []);

  const status = !grokCliProbed()
    ? "Checking…"
    : !st.installed
      ? "Not installed"
      : st.loggedIn
        ? `Installed${st.version ? ` · ${st.version}` : ""} · signed in${st.account ? ` with ${st.account}` : ""}`
        : `Installed${st.version ? ` · ${st.version}` : ""} · not signed in`;

  const test = async () => {
    setBusy(true); setMsg(null);
    try {
      const s = await refreshGrokCli(true);
      if (!s.installed) {
        setMsg({ tone: BAD, text: "The grok command is not installed." });
        return;
      }
      if (!s.loggedIn) {
        setMsg({
          tone: WARN,
          text: `Found ${s.version || "grok"}${s.path ? ` at ${s.path}` : ""}, but it is not signed in. Run grok login.`,
        });
        return;
      }
      const run = await grokCliRun({
        kind: "chat",
        prompt: "Reply with exactly the word pong and nothing else.",
        model: s.defaultModel || "grok-4.7",
        timeoutSecs: 90,
        downloads: [],
      });
      const parsed = parseGrokResult(run.stdout);
      const text = (parsed.text || parsed.structured?.content || "").trim();
      if (parsed.error) {
        setMsg({ tone: BAD, text: parsed.error });
        return;
      }
      if (run.code !== 0 && !text) {
        setMsg({ tone: BAD, text: run.stderr.trim() || `grok exited ${run.code}` });
        return;
      }
      const cost = parsed.costUsd != null ? ` · $${parsed.costUsd.toFixed(4)}` : "";
      setMsg({
        tone: OK,
        text: `Working. ${s.version || "grok"}, signed in${s.account ? ` with ${s.account}` : ""}. Replied “${text.slice(0, 80) || "ok"}”${cost}.`,
      });
    } catch (e) {
      setMsg({ tone: BAD, text: String((e as Error)?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ws-card" style={{ padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>Grok CLI</span>
        <Pill tone={on ? OK : MUTE}>{on ? "enabled" : "disabled"}</Pill>
        <div style={{ flex: 1 }} />
        <Pill tone={MUTE}>director</Pill>
        <Pill tone={MUTE}>image</Pill>
        <Pill tone={MUTE}>video</Pill>
      </div>
      <p style={{ fontSize: 11, color: MUTE, margin: "6px 0 8px", lineHeight: 1.55 }}>
        The grok command on this machine. Turn it on to pick Grok CLI for the
        director, for stills, and for video. A clip from the CLI needs the S3
        bucket in ~/.grok/config.toml under [tools.zdr_video_output_s3].
      </p>
      <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap" }}>
        <div role="group" aria-label="Grok CLI" style={{ display: "flex", gap: 6 }}>
          <button type="button" className={"ws-btn h36" + (on ? " primary" : "")}
                  aria-pressed={on} onClick={() => setGrokCliEnabled(true)}>
            Enabled
          </button>
          <button type="button" className={"ws-btn h36" + (!on ? " primary" : "")}
                  aria-pressed={!on} onClick={() => setGrokCliEnabled(false)}>
            Disabled
          </button>
        </div>
        <button type="button" className="ws-btn h36" disabled={busy}
                title="Checks that grok is installed, signed in, and answers. A working check spends one short turn on your grok.com session."
                onClick={() => void test()}>
          {busy ? <><Loader2 size={13} className="ns-spin" /> Testing…</> : "Test"}
        </button>
        <span className="mono" style={{ fontSize: 10.5, color: MUTE }}>{status}</span>
      </div>
      {msg && (
        <div style={{ fontSize: 10.5, color: msg.tone, marginTop: 6, lineHeight: 1.5 }}>
          {msg.text}
        </div>
      )}
    </div>
  );
}

/* ── Kling subscription, beside the API key ────────────────────────────── */

function KlingSubscriptionCard() {
  const on = useKlingMcpEnabled();
  const st = useSyncExternalStore(subscribeKlingMcp, klingMcpSnapshot, klingMcpSnapshot);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: string; text: string } | null>(null);

  useEffect(() => { void refreshKlingMcp(); }, []);

  const status = !klingMcpProbed()
    ? "Checking…"
    : !st.installed
      ? "Not installed"
      : st.loggedIn
        ? `Signed in${st.account ? ` · ${st.account}` : ""}`
        : "Not signed in";

  const connect = async () => {
    setBusy(true); setMsg(null);
    try {
      const s = await refreshKlingMcp(true);
      if (!s.installed) {
        setMsg({
          tone: WARN,
          text: "Install the Kling MCP client first: npm i -g @klingai/plugin-global",
        });
        return;
      }
      const run = await klingMcpLogin();
      if (run.code !== 0) {
        setMsg({ tone: BAD, text: run.stderr.trim() || run.stdout.trim() || `kling-plugin login exited ${run.code}` });
        return;
      }
      const next = await refreshKlingMcp(true);
      if (!next.loggedIn) {
        setMsg({ tone: WARN, text: "The browser login finished, but the account is not signed in yet." });
        return;
      }
      setKlingMcpEnabled(true);
      setMsg({ tone: OK, text: `Connected${next.account ? ` as ${next.account}` : ""}. Kling subscription models are in the menus.` });
    } catch (e) {
      setMsg({ tone: BAD, text: String((e as Error)?.message ?? e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ws-card" style={{ padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>Kling subscription</span>
        <Pill tone={on ? OK : MUTE}>{on ? "enabled" : "disabled"}</Pill>
        <div style={{ flex: 1 }} />
        <Pill tone={MUTE}>image</Pill>
        <Pill tone={MUTE}>video</Pill>
      </div>
      <p style={{ fontSize: 11, color: MUTE, margin: "6px 0 8px", lineHeight: 1.55 }}>
        Your Kling account, through Kling&rsquo;s MCP. This spends the subscription&rsquo;s
        credits. The API key above spends the developer balance, and either one
        is enough to pick Kling.
      </p>
      <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap" }}>
        <div role="group" aria-label="Kling subscription" style={{ display: "flex", gap: 6 }}>
          <button type="button" className={"ws-btn h36" + (on ? " primary" : "")}
                  aria-pressed={on} onClick={() => setKlingMcpEnabled(true)}>
            Enabled
          </button>
          <button type="button" className={"ws-btn h36" + (!on ? " primary" : "")}
                  aria-pressed={!on} onClick={() => setKlingMcpEnabled(false)}>
            Disabled
          </button>
        </div>
        <button type="button" className="ws-btn h36" disabled={busy}
                onClick={() => void connect()}>
          {busy ? <><Loader2 size={13} className="ns-spin" /> Connecting…</> : "Connect"}
        </button>
        <button type="button" className="ws-link" style={{ fontSize: 11 }}
                onClick={() => void openExternal("https://kling.ai/app/mcp/guide")}>
          setup guide
        </button>
        <span className="mono" style={{ fontSize: 10.5, color: MUTE }}>{status}</span>
      </div>
      {msg && (
        <div style={{ fontSize: 10.5, color: msg.tone, marginTop: 6, lineHeight: 1.5 }}>
          {msg.text}
        </div>
      )}
    </div>
  );
}

/* ── the models a key turns on ──────────────────────────────────────────── */

function AddFalModel({ onAdd, existing }: {
  onAdd: (m: CustomModel) => void;
  /** endpoints already in this user's list, so the form can refuse a second
   *  copy rather than silently replacing the first */
  existing: Set<string>;
}) {
  const [open, setOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<"image" | "video">("image");
  const [usd, setUsd] = useState("");
  const covered = endpoint ? endpointAlreadyOffered(endpoint) : null;
  const bad = endpoint
    ? endpointError(endpoint)
      // Both duplicates, and they read differently: one is a model the picker
      // already offers with a MEASURED price beside your guessed one, the
      // other is your own row twice.
      ?? (covered ? "That model is already in your pickers — this build has a "
                  + "priced row for it." : null)
      ?? (existing.has(endpoint.trim()) ? "You have already added that endpoint." : null)
    : null;

  const add = () => {
    const ep = endpoint.trim();
    if (endpointError(ep) || endpointAlreadyOffered(ep) || existing.has(ep)) return;
    const price = Number(usd);
    onAdd({
      id: customId(ep), endpoint: ep,
      label: label.trim() || ep.split("/").slice(1).join(" ") || ep,
      kind,
      modes: kind === "video" ? ["t2v", "i2v"] : ["t2i", "edit"],
      ...(kind === "video" ? { maxSeconds: 10 } : {}),
      // Absent is honest: the composer prints no figure rather than $0.00,
      // which would be a claim about the bill.
      ...(Number.isFinite(price) && price > 0
        ? { usd: price, unit: kind === "video" ? "second" as const : "image" as const }
        : {}),
    });
    setEndpoint(""); setLabel(""); setUsd(""); setOpen(false);
  };

  if (!open) {
    return (
      <button type="button" className="ws-btn" style={{ alignSelf: "flex-start" }} onClick={() => setOpen(true)}>
        <Plus size={13} /> Add a fal model
      </button>
    );
  }
  return (
    <div className="ws-card" style={{ padding: "10px 12px", display: "flex",
                                      flexDirection: "column", gap: 7 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: INK }}>Add a fal model</span>
        <div style={{ flex: 1 }} />
        <button className="ws-link" style={{ color: MUTE }} onClick={() => setOpen(false)}>
          <X size={12} />
        </button>
      </div>
      <p style={{ fontSize: 10.5, color: MUTE, margin: 0, lineHeight: 1.55 }}>
        Paste the endpoint id from the model&rsquo;s page on fal.ai — the part after
        <span className="mono"> fal.run/</span>, e.g. <span className="mono">fal-ai/flux/dev</span>.
        There are thousands and they change weekly, so this list is yours rather than ours.
      </p>
      <input className="ws-input" placeholder="fal-ai/flux/dev" value={endpoint}
             spellCheck={false} autoComplete="off"
             style={{ fontFamily: "var(--mono, monospace)", fontSize: 11.5 }}
             onChange={(e) => setEndpoint(e.target.value)} />
      {bad && <div style={{ fontSize: 10.5, color: WARN, lineHeight: 1.5 }}>{bad}</div>}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <input className="ws-input" placeholder="Name it (optional)" value={label}
               style={{ flex: "1 1 160px", fontSize: 11.5 }}
               onChange={(e) => setLabel(e.target.value)} />
        <select className="ws-input" value={kind} style={{ fontSize: 11.5 }}
                onChange={(e) => setKind(e.target.value as "image" | "video")}>
          <option value="image">Image</option>
          <option value="video">Video</option>
        </select>
        <input className="ws-input" value={usd} inputMode="decimal"
               style={{ width: 130, fontSize: 11.5 }}
               placeholder={kind === "video" ? "rate / second — optional" : "rate / image — optional"}
               onChange={(e) => setUsd(e.target.value)} />
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" className="ws-btn primary" disabled={!!bad || !endpoint.trim()} onClick={add}>
          <Plus size={13} /> Add model
        </button>
      </div>
    </div>
  );
}

/* ── the tab ────────────────────────────────────────────────────────────── */

export default function ApiKeysSection() {
  const { reload, keyed, loaded, config } = useByok();
  const providers = useMemo(() => visibleProviders(), []);
  const onChanged = useCallback(() => reload(), [reload]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="ws-card" style={{ fontSize: 11.5, color: INK, lineHeight: 1.6 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
          <KeyRound size={13} style={{ color: ACCENT }} />
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Your keys, on your machine</span>
        </div>
        Keys go into this computer&rsquo;s keychain — macOS Keychain, Windows Credential
        Manager — and are never handed back to the app. Requests are made in the
        app&rsquo;s native layer and can only ever reach that provider&rsquo;s own hosts.
        {" "}Nothing is copied anywhere else: the pipeline&rsquo;s Python runs on this
        computer too, and reads the key out of the keychain when it starts.
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {providers.map((p) => (
          <React.Fragment key={p.id}>
            <ProviderCard p={p} onChanged={onChanged} />
            {p.id === "xai" && <GrokCliCard />}
            {p.id === "kling" && <KlingSubscriptionCard />}
          </React.Fragment>
        ))}
      </div>

      {loaded && keyed.has("fal") && (
        <AddFalModel onAdd={addCustomModel}
                     existing={new Set(config.custom.map((c) => c.endpoint))} />
      )}

      <p style={{ fontSize: 10.5, color: MUTE, margin: "0 2px", lineHeight: 1.55 }}>
        Which of these models a menu lists is chosen under Preferences.
        {" "}
        A key here also decides which backends the director and the one-shot interview
        offer: an Anthropic, OpenAI, Google or xAI key runs those chats on this machine.
        Grok CLI is the switch on the Grok card. Turn it on to pick the CLI for the
        director, stills, and video. Kling is either the API key or the subscription
        connection on that card. Anthropic, OpenAI and Google also run the
        storyboard planner. With no key, and with Grok CLI off, the director uses a
        local model through Ollama — see the Local LLM tab.
      </p>
    </div>
  );
}
