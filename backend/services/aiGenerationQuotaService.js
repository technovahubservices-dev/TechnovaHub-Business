import AIGenerationUsage from '../models/AIGenerationUsage.js';

export class AIGenerationQuotaError extends Error {
  constructor(kind, limit) {
    super(`The daily ${String(kind).toLowerCase()} AI generation limit has been reached.`);
    this.name = 'AIGenerationQuotaError';
    this.code = 'ai_generation_quota_exceeded';
    this.status = 429;
    this.kind = kind;
    this.limit = limit;
  }
}

export function generationDay(now = new Date()) {
  return new Date(now).toISOString().slice(0, 10);
}

export async function reserveAIGenerationQuota({ workspace, kind, limit, now = new Date(), usageModel = AIGenerationUsage } = {}) {
  const normalizedKind = String(kind || '').toUpperCase();
  const normalizedLimit = Number(limit);
  if (!workspace || !['TEXT', 'IMAGE'].includes(normalizedKind) || !Number.isInteger(normalizedLimit) || normalizedLimit < 0) {
    throw Object.assign(new Error('Invalid AI generation quota identity.'), { code: 'invalid_ai_generation_quota' });
  }
  if (normalizedLimit === 0) throw new AIGenerationQuotaError(normalizedKind, normalizedLimit);
  const day = generationDay(now);
  let usage;
  try {
    const query = usageModel.findOneAndUpdate(
      { workspace, day, kind: normalizedKind, $or: [{ count: { $lt: normalizedLimit } }, { count: { $exists: false } }] },
      { $inc: { count: 1 }, $setOnInsert: { workspace, day, kind: normalizedKind } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    usage = typeof query?.lean === 'function' ? await query.lean() : await query;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const query = usageModel.findOneAndUpdate(
      { workspace, day, kind: normalizedKind, count: { $lt: normalizedLimit } },
      { $inc: { count: 1 } },
      { new: true },
    );
    usage = typeof query?.lean === 'function' ? await query.lean() : await query;
  }
  if (!usage || Number(usage.count) > normalizedLimit) throw new AIGenerationQuotaError(normalizedKind, normalizedLimit);
  return usage;
}
