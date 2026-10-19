import React from "react";
import { quoteFor, type QuoteRequest } from "../../lib/quotes";

/** A place for a real price. Renders nothing until the billing service
 *  answers (lib/quotes.ts) — never an estimate. `data-quote-slot` marks the
 *  hook for the integration and for tests. */
export default function QuoteSlot(props: QuoteRequest) {
  const q = quoteFor(props);
  if (!q) return <span data-quote-slot={`${props.scope}:${props.stage}`} hidden />;
  return (
    <span className="sb-quote mono" data-quote-slot={`${props.scope}:${props.stage}`} title={q.basis}>
      {new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(q.amountUsd)}
    </span>
  );
}
