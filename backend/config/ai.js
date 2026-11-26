export function readAiConfig(env = process.env) {
  const apiKey = (env.GEMINI_API_KEY || '').trim();
  const model = (env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model)) throw new Error('GEMINI_MODEL contains unsupported characters.');
  return { apiKey, model };
}
