import { z } from 'zod';

const eventType = 'plugin:dudu/codex-speed';
const choice = z.object({ model: z.string(), tier: z.enum(['standard', 'priority', 'ultrafast']) });
export const codexSpeedProjection = {
  key: 'duduCodexSpeed', stateVersion: 1, stateSchema: choice.nullable(),
  init: () => null,
  apply(state, event) {
    if (event.type !== eventType) return state;
    const value = choice.safeParse(event.data);
    return value.success ? value.data : state;
  },
  wire: { summary: false, viewSchema: choice.nullable(), view: state => state },
};

function codexSpeed(state, model) {
  return state && state.model === model ? state.tier : 'standard';
}

// An untouched thread inherits the Codex configuration. Once a choice is recorded,
// "default" explicitly clears a previous override on thread/resume.
export function codexServiceTier(state, model) {
  if (!state) return undefined;
  const tier = codexSpeed(state, model);
  return tier === 'standard' ? 'default' : tier;
}

export function codexSpeedOptions(model, tiers, state) {
  const offered = ['priority', 'ultrafast'].filter(value => tiers.includes(value));
  const selected = codexSpeed(state, model);
  return { tiers: offered, tier: offered.includes(selected) ? selected : 'standard' };
}

/** The menu and dudu_execute both use the same validated, session-owned choice. */
export function sessionSpeed({ session, model, tier }, { agent, selection, tiers, state, appendRecord }) {
  if (!agent || session !== 'dsh:' + agent.id || agent.session.header?.origin === 'subagent'
    || selection?.provider !== 'codex' || selection.model !== model || typeof model !== 'string') {
    return { outcome: 'needs_clarification', code: 'invalid_session' };
  }
  const { tiers: offered, tier: current } = codexSpeedOptions(model, tiers, state);
  if (tier === undefined) return { outcome: 'success', tiers: offered, tier: current };
  if (tier !== 'standard' && !offered.includes(tier)) return { outcome: 'needs_clarification', code: 'invalid_tier' };
  if (codexSpeed(state, model) !== tier) appendRecord(agent.session, eventType, { model, tier });
  return { outcome: 'success', tiers: offered, tier };
}
