// Wording for AI models, tokens and cost (Group Setup and View Groups). Costs
// are estimates from the server's price list; the provider's bill is exact.

export function formatTokens(tokens) {
  const n = Number(tokens) || 0;
  if (n < 1000) return `${n} tokens`;
  if (n < 999500) return `${Math.round(n / 1000)}k tokens`;
  return `${(n / 1e6).toFixed(1)}M tokens`;
}

export function formatCost(dollars) {
  const n = Number(dollars) || 0;
  return n > 0 && n < 0.01 ? 'under $0.01' : `about $${n.toFixed(2)}`;
}

/** 'Claude Opus 5.6 – about 3¢ a check' */
export function modelOptionLabel({ label, costPerCheck }) {
  if (costPerCheck == null) return label;
  const cents = costPerCheck * 100;
  return `${label} – ${cents < 1 ? 'under 1¢' : `about ${Number(cents.toFixed(1))}¢`} a check`;
}

/** '84 checks · 462k tokens · about $2.50' */
export function usageText(usage) {
  if (!usage || !usage.tokens) return 'No AI use yet';
  const checks = Number(usage.checks) || 0;
  return [
    `${checks} ${checks === 1 ? 'check' : 'checks'}`,
    formatTokens(usage.tokens),
    // Some of it used a model without a known price.
    usage.costIncomplete ? (usage.cost > 0 ? `${formatCost(usage.cost)} or more` : 'cost not known') : formatCost(usage.cost),
  ].join(' · ');
}

/** 'December: $143 of $300', or without a budget 'December: $143'. */
export function monthText(month) {
  if (!month) return '';
  const spent = `$${Math.round(Number(month.cost) || 0)}`;
  return month.budget ? `${month.name}: ${spent} of $${Math.round(month.budget)}` : `${month.name}: ${spent}`;
}
