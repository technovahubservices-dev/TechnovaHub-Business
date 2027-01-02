export function createCreativeTestingStageLogger({ logger = console, requestId = null } = {}) {
  const run = async (stage, operation) => {
    const startedAt = Date.now();
    try {
      const value = await operation();
      logger.info?.('Creative Testing stage completed', {
        ...(requestId ? { requestId: String(requestId).slice(0, 100) } : {}),
        stage,
        durationMs: Date.now() - startedAt,
        outcome: 'success',
      });
      return value;
    } catch (error) {
      logger.warn?.('Creative Testing stage failed', {
        ...(requestId ? { requestId: String(requestId).slice(0, 100) } : {}),
        stage,
        durationMs: Date.now() - startedAt,
        outcome: 'failed',
        errorName: error?.name,
        code: error?.code,
        status: error?.status,
      });
      throw error;
    }
  };
  return { run };
}
