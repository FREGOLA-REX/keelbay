// Explicitly authored controls for invoice-verification tests. No inference
// or mutation of a customer's rules from labelled examples.
export function settlementMethod(currency = false) {
  return {
    kind: "skill",
    instructions: "Reconcile refund value and units with the signed contract before checking wire format.",
    applies: "A refund contract requests decimal amounts as JSON strings.",
    excludes: "Integer minor-unit contracts or incomplete evidence.",
    references: [{ title: "Money", body: "A decimal amount has exactly two fractional digits." }],
    rules: [{ id: "precision", principle: "Keep full precision until presentation.",
      except: "Follow a signed exception for the named customer only.", verify: "Compare original and converted amount.",
      stop: "Hold if currency or conversion basis is unresolved." }],
    verifier: { checks: [{ field: "amount", format: "money" }, ...(currency ? [{ field: "currency", format: "nonempty" }] : [])] },
  };
}
