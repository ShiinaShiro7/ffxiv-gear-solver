import { chromium } from 'playwright';
const executablePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  await page.goto('https://shiinashiro7.github.io/ffxiv-gear-solver/?SAM');
  await page.waitForFunction(() => window.store !== undefined && window.store.loadingStatus === 'ready', undefined, { timeout: 40000 });
  await page.evaluate(() => window.store.toggleSolverPanel());
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    [...document.querySelectorAll('button')].find(b => b.textContent.includes('开始求解'))?.click();
  });
  const t0 = Date.now();
  let outcome = 'waiting';
  let row = '';
  while (Date.now() - t0 < 120000) {
    await page.waitForTimeout(2500);
    const state = await page.evaluate(() => {
      const text = document.body.innerText;
      const finished = text.includes('搜索完成') || text.includes('已达时间上限');
      const applyButtons = [...document.querySelectorAll('button')].filter(b => b.textContent.trim() === '应用').length;
      return { finished, applyButtons };
    });
    if (state.finished && state.applyButtons > 0) {
      outcome = 'done';
      row = await page.evaluate(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '应用');
        const tr = btn?.closest('tr');
        return tr ? tr.innerText.replace(/\s+/g, ' ').slice(0, 100) : '(none)';
      });
      break;
    }
  }
  console.log('production:', outcome, ((Date.now() - t0) / 1000).toFixed(1) + 's', '|', row);
} finally {
  await browser.close();
}