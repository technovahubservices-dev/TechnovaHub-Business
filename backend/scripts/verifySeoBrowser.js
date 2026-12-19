import fs from 'node:fs';
import { chromium } from 'playwright';

const safeMessage = (error) => String(error?.message || 'Playwright browser verification failed.')
  .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
  .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
  .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
  .replace(/\s+/g, ' ')
  .slice(0, 300);

try {
  const executablePath = chromium.executablePath();
  const runtime = {
    platform: process.platform,
    architecture: process.arch,
    nodeVersion: process.version,
    browserPathMode: process.env.PLAYWRIGHT_BROWSERS_PATH === '0' ? 'hermetic' : (process.env.PLAYWRIGHT_BROWSERS_PATH ? 'configured' : 'default-cache'),
    executablePath,
    executableExists: fs.existsSync(executablePath),
  };
  if (!runtime.executableExists) throw Object.assign(new Error('Playwright Chromium executable is missing.'), { code: 'chromium_executable_missing' });
  const browser = await chromium.launch({ headless: true });
  await browser.close();
  console.info('SEO browser build verification passed', runtime);
} catch (error) {
  console.error('SEO browser build verification failed', { category: error?.code || 'browser_launch_failed', errorName: error?.name, errorCode: error?.code, errorMessage: safeMessage(error) });
  process.exitCode = 1;
}
