// A catalog model's badge, in the one shape every form, menu and phone is given.

const BADGE_TONES = new Set(['neutral', 'info', 'success', 'warning']);

/**
 * DSH's `{ text, tone }` badge as a field for the forms: `text` is the literal (or its English entry) and `zh` the Chinese entry when there is one, so that no form has to know DSH's translation table.
 * Anything else a catalog could hold is left out rather than shown.
 */
export function modelBadge(badge) {
  const text = badge?.text;
  const literal = typeof text === 'string' ? text : typeof text?.en === 'string' ? text.en : '';
  if (!literal.trim()) return {};
  const zh = typeof text === 'object' ? Object.entries(text).find(([key, value]) => /^zh(-|$)/i.test(key) && typeof value === 'string' && value.trim())?.[1] : undefined;
  return { badge: { text: literal.trim(), ...(zh ? { zh: zh.trim() } : {}), tone: BADGE_TONES.has(badge.tone) ? badge.tone : 'neutral' } };
}
