// QUOTE HOOK (COSTU-55): where a per-scene / per-stage price will come from.
//
// There is no billing service yet, so there is no quote — and this module
// returns null for everything rather than estimating one. Surfaces render a
// <QuoteSlot> that shows NOTHING while this answers null; when the billing
// service exists, `setQuoteProvider` is the single place it plugs in, and every
// slot starts showing real numbers without touching the surfaces.

export type QuoteStage = "images" | "video" | "episode";
export interface QuoteRequest { projectId: string; scope: "scene" | "episode"; id: string; stage: QuoteStage }
export interface Quote { amountUsd: number; basis: string }

type Provider = (r: QuoteRequest) => Quote | null;
let provider: Provider = () => null;

export function setQuoteProvider(p: Provider | null): void { provider = p ?? (() => null); }
export function quoteFor(r: QuoteRequest): Quote | null { return provider(r); }
