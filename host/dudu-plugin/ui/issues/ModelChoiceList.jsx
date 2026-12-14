import { Check } from 'lucide-react';
import { CommandGroup, CommandItem } from '../components/command.jsx';
import { cn } from '../lib/cn.js';
import { getLocale } from '../lib/locale.mjs';

const TONES = {
  neutral: 'bg-muted text-muted-foreground',
  info: 'bg-ring/15 text-ring',
  success: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning-foreground',
};

/**
 * The label for the active language, from either shape of a badge: the plugin's `{ text, zh?, tone }` (the issue forms) or DSH's own `{ text: string | { en, zh… }, tone }`
 * (the directory the conversation menu and the settings read, as DSH's menu does: the text is chosen for the active locale, English as the fallback).
 */
export function badgeLabel(badge) {
  const text = badge?.text;
  if (typeof text === 'string') return getLocale() === 'zh' && badge.zh ? badge.zh : text;
  if (!text || typeof text !== 'object') return '';
  const zh = Object.entries(text).find(([key]) => /^zh(-|$)/i.test(key))?.[1];
  return (getLocale() === 'zh' && zh) || text.en || '';
}

/** The catalog's short label beside a model's name (the DSH picker's blue pill), coloured by its tone. The one badge for every place that lists models. */
export function ModelBadge({ badge }) {
  const text = badgeLabel(badge);
  if (!text) return null;
  return <span className={cn('inline-flex h-[18px] shrink-0 items-center rounded-full px-[7px] text-[11.5px] leading-none', TONES[badge.tone] ?? TONES.neutral)}>{text}</span>;
}

/** The models in the groups the catalog gives them (account, API key, route), in the catalog's order. A single group needs no heading. */
export function groupedModels(models) {
  const groups = [];
  for (const model of models) {
    const name = model.group ?? '';
    const found = groups.find((group) => group.name === name);
    if (found) found.models.push(model); else groups.push({ name, models: [model] });
  }
  return groups;
}

/** Group headings and model rows for a cmdk list; the search also matches a group's name, and a group with no match goes with its heading. */
export function ModelRows({ models, selectedId, onSelect }) {
  const groups = groupedModels(models);
  const rows = (group) => group.models.map((item) => <CommandItem key={item.id} value={`${item.name} ${item.group ?? ''} ${item.id}`} onSelect={() => onSelect(item)}>
    <span className="min-w-0 truncate">{item.name}</span>
    <ModelBadge badge={item.badge} />
    {selectedId === item.id && <Check className="ml-auto" aria-hidden="true" />}
  </CommandItem>);
  if (groups.length < 2) return groups.map(rows);
  return groups.map((group) => <CommandGroup key={group.name} heading={group.name}>{rows(group)}</CommandGroup>);
}
