import { useEffect, useState } from 'react';
import { Popover } from 'radix-ui';
import { intlLocale } from './locale.mjs';
import { Scope } from './scope.jsx';
import { hasNativeContextUsage } from '../../../providers/context-usage.mjs';

const HARNESS = new Set(['claude', 'codex', 'pi', 'grok', 'kimi', 'opencode', 'antigravity', 'codebuddy', 'devin', 'factory', 'qwen', 'qoder']);
const POLL_MS = 3000;
const RADIUS = 5.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const READING_SLOT = '\u0000';

const STYLE = `
.dudu-contextPill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;max-width:100%;padding:1px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-weight:400;font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px));font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;outline:none}
.dudu-contextPill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
@media (hover:hover){.dudu-contextPill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}
.dudu-contextPill:where(html[data-dudu-tabbing] *):focus-visible{outline:2px solid var(--ring);outline-offset:2px}
.dudu-contextPill svg{width:14px;height:14px;flex:none}
.dudu-contextTrack{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2}
.dudu-contextFill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2;stroke-linecap:round}
.dudu-contextPanel{z-index:1100;box-sizing:border-box;width:min(264px,calc(100vw - 24px));padding:12px;border:0;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:20px;font-variant-numeric:tabular-nums;outline:none}
.dudu-contextHeader{display:flex;align-items:center;flex-wrap:wrap;gap:0 6px}
.dudu-contextHeadline{color:var(--dsw-alias-label-tertiary);font-weight:400}
.dudu-contextFigures{margin-inline-start:auto;white-space:nowrap}
.dudu-contextBar{height:4px;margin:10px 0 12px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}
.dudu-contextBar{display:flex}
.dudu-contextBar>div{height:100%;min-width:2px}
.dudu-contextBar .system{background:#aab0b6}
.dudu-contextBar .tools{background:#a78bfa}
.dudu-contextBar .messages{background:#438eff}
.dudu-contextRows{display:grid;gap:8px;margin:0;padding:0;list-style:none}
.dudu-contextRow{display:flex;align-items:center;justify-content:space-between;gap:12px}
.dudu-contextRow dt{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary)}
.dudu-contextRow dd{margin:0;white-space:nowrap}
.dudu-contextSwatch{width:10px;height:10px;border-radius:3px;flex:none}
.dudu-contextSwatch.system{background:#aab0b6}
.dudu-contextSwatch.tools{background:#a78bfa}
.dudu-contextSwatch.messages{background:#438eff}
`;

const BREAKDOWN_ROWS = [
  { key: 'systemTokens', label: 'context.system', color: 'system' },
  { key: 'toolsTokens', label: 'context.tools', color: 'tools' },
  { key: 'messageTokens', label: 'context.messages', color: 'messages' },
];

function compactTokens(value) {
  if (value < 1_000) return String(value);
  const millions = value >= 1_000_000;
  const scaled = value / (millions ? 1_000_000 : 1_000);
  return `${Number(scaled.toFixed(scaled >= 100 ? 0 : 1))}${millions ? 'M' : 'K'}`;
}

function ContextUsagePill({ request, useProjection, sessionId, t }) {
  const nativeReading = hasNativeContextUsage(useProjection('contextPressure'));
  const breakdown = useProjection('contextBreakdown');
  const selection = useProjection('modelSelection');
  const { provider, model } = selection?.lastUsed ?? {};
  const [sample, setSample] = useState(null);

  useEffect(() => {
    if (nativeReading || !sessionId || !HARNESS.has(provider) || !model) return undefined;
    const controller = new AbortController();
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { contextWindow, usedTokens } = await request('context-usage/get', { sessionId, provider, model }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const reading = Number.isSafeInteger(contextWindow) && contextWindow > 0 && contextWindow < Number.MAX_SAFE_INTEGER
          && Number.isFinite(usedTokens) && usedTokens >= 0 ? { contextWindow, usedTokens } : null;
        setSample({ sessionId, provider, model, reading });
      } catch { /* a missed poll just keeps the previous reading until the next tick */ }
      finally { inFlight = false; }
    };
    void poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { controller.abort(); clearInterval(timer); };
  }, [sessionId, provider, model, nativeReading]);

  const reading = sample?.sessionId === sessionId && sample?.provider === provider && sample?.model === model
    ? sample?.reading : null;
  if (nativeReading || !reading) return null;
  const percentage = Math.min(100, Math.round(reading.usedTokens / reading.contextWindow * 100));
  const percent = `${percentage}%`;
  const headline = t?.('context.aria', { percent: READING_SLOT });
  const [before, after] = headline?.includes(READING_SLOT) ? headline.split(READING_SLOT).map(part => part.trim()) : [];
  const locale = intlLocale();
  const exact = `${reading.usedTokens.toLocaleString(locale)} / ${reading.contextWindow.toLocaleString(locale)} tokens`;
  const figures = `${compactTokens(reading.usedTokens)} / ${compactTokens(reading.contextWindow)}`;
  const label = `${[before, percent, after].filter(Boolean).join(' ')} · ${exact}`;
  const validBreakdown = breakdown && BREAKDOWN_ROWS.every(({ key }) => Number.isFinite(breakdown[key]) && breakdown[key] >= 0)
    ? breakdown : null;
  const breakdownTotal = validBreakdown ? BREAKDOWN_ROWS.reduce((total, row) => total + validBreakdown[row.key], 0) : 0;
  return <Scope floating>
    <Popover.Root key={JSON.stringify([sessionId, provider, model])}>
      <Popover.Trigger className="dudu-contextPill" data-composer-stat="dudu-context" aria-label={label}>
        <svg viewBox="0 0 14 14" aria-hidden="true">
          <circle className="dudu-contextTrack" cx="7" cy="7" r={RADIUS} />
          <circle className="dudu-contextFill" cx="7" cy="7" r={RADIUS}
            strokeDasharray={`${CIRCUMFERENCE * percentage / 100} ${CIRCUMFERENCE}`} transform="rotate(-90 7 7)" />
        </svg>
        <span>{percent}</span>
      </Popover.Trigger>
      {/* The embedded composer clips overlays that stay inside its own pane. */}
      <Popover.Portal>
        <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12}
          className="dudu-contextPanel" data-window-drag-exclude="" aria-label={label}
          onOpenAutoFocus={(event) => event.preventDefault()}>
          <div className="dudu-contextHeader">
            {before && <span className="dudu-contextHeadline">{before}</span>}
            <span>{percent}</span>
            {after && <span className="dudu-contextHeadline">{after}</span>}
            <span className="dudu-contextFigures" title={exact}>{figures}</span>
          </div>
          <div className="dudu-contextBar" aria-hidden="true">
            {percentage > 0 && (breakdownTotal > 0
              ? BREAKDOWN_ROWS.map(({ key, color }) => validBreakdown[key] > 0 && <div key={key} className={color} style={{ width: `${percentage * validBreakdown[key] / breakdownTotal}%` }} />)
              : <div style={{ width: percent, background: 'var(--dsw-alias-label-tertiary)' }} />)}
          </div>
          {validBreakdown && <dl className="dudu-contextRows">
            {BREAKDOWN_ROWS.map(({ key, label: rowLabel, color }) => <div className="dudu-contextRow" key={key}>
              <dt><span className={`dudu-contextSwatch ${color}`} aria-hidden="true" />{t?.(rowLabel)}</dt>
              <dd>~{compactTokens(validBreakdown[key])}</dd>
            </div>)}
          </dl>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  </Scope>;
}

export function installContextUsage(ctx, request) {
  const style = document.createElement('style');
  style.textContent = STYLE;
  document.head.appendChild(style);
  const disposeSlot = ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'dudu:context', order: 2, registrant: 'dudu:context-usage',
    locale: 'conversation',
    inject: (sessionId) => ({ sessionId }),
  }, (props) => <ContextUsagePill {...props} request={request} />));
  return () => { disposeSlot(); style.remove(); };
}
