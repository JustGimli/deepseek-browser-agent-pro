'use strict';

const { chromium } = require('playwright');

// One isolated page, with commands serialized so clicks and screenshots describe the same state.
function createTestBrowser() {
  let browser, page;
  let pending = Promise.resolve();
  const viewport = { width: 1100, height: 720 };

  async function run(command = {}) {
    const operation = pending.then(async () => {
      if (!page) {
        browser = await chromium.launch({ headless: true });
        const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
        page = await context.newPage();
        page.setDefaultTimeout(10000);
      }
      const { action = 'capture' } = command;
      if (action === 'navigate') {
        let url;
        try { url = new URL(command.url); } catch { throw new Error('Укажите полный адрес http:// или https://.'); }
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Допустимы только адреса http:// и https://.');
        await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
      } else if (action === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
      else if (action === 'forward') await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });
      else if (action === 'reload') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
      else if (action === 'click') {
        const { x, y } = command;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw new Error('Клик за пределами снимка.');
        await page.mouse.click(x, y);
      } else if (action === 'type') {
        if (typeof command.text !== 'string' || !command.text || command.text.length > 10000) throw new Error('Введите текст длиной до 10 000 символов.');
        await page.keyboard.insertText(command.text);
      } else if (action === 'key') {
        if (!['Enter', 'Tab', 'Shift+Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(command.key)) throw new Error('Неизвестная клавиша.');
        await page.keyboard.press(command.key);
      } else if (action === 'scroll') {
        if (!Number.isFinite(command.dy) || Math.abs(command.dy) > viewport.height) throw new Error('Некорректная прокрутка.');
        await page.mouse.wheel(0, command.dy);
      } else if (action !== 'capture') throw new Error('Неизвестная команда браузера.');
      const image = await page.screenshot({ fullPage: false, timeout: 10000 });
      return { url: page.url(), title: await page.title(), image: `data:image/png;base64,${image.toString('base64')}`, ...viewport };
    });
    pending = operation.catch(() => {});
    return operation;
  }

  async function close() {
    await pending;
    await browser?.close();
    browser = page = null;
  }
  return { run, close };
}

module.exports = { createTestBrowser };
