import { chromium } from 'playwright';

const executablePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  page.on('pageerror', err => console.log('PAGE ERROR:', err.message));
  await page.goto('http://localhost:8080/?SAM');
  await page.waitForFunction(() => window.store !== undefined && window.store.loadingStatus === 'ready', undefined, { timeout: 30000 });
  await page.evaluate(() => window.store.toggleSolverPanel());
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button')];
    buttons.find(b => b.textContent.includes('开始求解'))?.click();
  });
  const t0 = Date.now();
  let outcome = 'timeout-waiting';
  let scoreText = '';
  while (Date.now() - t0 < 120000) {
    await page.waitForTimeout(2000);
    const state = await page.evaluate(() => {
      const text = document.body.innerText;
      const finished = text.includes('搜索完成') || text.includes('已达时间上限');
      // result rows: look for apply buttons count
      const applyButtons = [...document.querySelectorAll('button')].filter(b => b.textContent.trim() === '应用').length;
      return { finished, applyButtons, timedOut: text.includes('已达时间上限') };
    });
    if (state.finished && state.applyButtons > 0) {
      outcome = state.timedOut ? 'time-limited' : 'completed';
      // read the first row score: find the solver results table text near first 应用 button
      scoreText = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '应用');
        const row = btn?.closest('tr');
        return row ? row.innerText.replace(/\s+/g, ' ').slice(0, 120) : '(no row)';
      });
      break;
    }
  }
  console.log('outcome:', outcome, 'elapsed:', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log('first row:', scoreText);
} finally {
  await browser.close();
}