export function registerPrompt(agentCtx, name, text, prepare) {
  const prompt = agentCtx.systemPrompt;
  if (prepare) {
    agentCtx.on('agent/pre-step', async (_decision, next) => {
      await prepare();
      return next();
    });
  }
  if (typeof prompt?.section === 'function') {
    return prompt.section({
      name,
      order: 0,
      text,
      interpolate: false,
      retirement: 'These instructions no longer apply.',
    });
  }
  agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembly = await next();
    return { ...assembly, sections: [{ name, text: typeof text === 'function' ? await text() : text, interpolate: false }], contexts: [] };
  }, { prepend: true });
  return undefined;
}
