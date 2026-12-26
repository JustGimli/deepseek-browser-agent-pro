'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const browserCache = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), '.cache', 'ms-playwright');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-panel-theme-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache;
const server = require('../src/desktop');
const { createWindow } = require('../src/window');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const root = path.join(__dirname, '..', 'src', 'desktop-ui');

test('panel sources take colours only from tokens.css', () => {
  const literal = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch)\(/i;
  const named = /(?:^|[;{\s])(?:color|background|border[\w-]*|outline[\w-]*|fill|stroke|box-shadow|accent-color|scrollbar-color)\s*:[^;}]*(?<![-\w.])(?:white|black|red|green|blue|yellow|orange|gr[ae]y|silver)(?![-\w])/i;
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!/\.(css|js|html)$/.test(file) || file.endsWith('tokens.css')) continue;
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(source, literal, file);
    if (file.endsWith('.css')) assert.doesNotMatch(source, named, file);
  }
});

test('panel themes, fonts and menu', async t => {
  const agent = { busy: false, ready: true, starting: false, getHistory: () => [], publishStatus() {} };
  const panel = await server.start(agent);
  const window = createWindow(panel, { userDataDir: path.join(home, 'panel-window'), headless: true });
  t.after(async () => { await window.close(); panel.close(); });
  const page = await window.open();
  await page.setViewportSize({ width: 1200, height: 800 });
  const errors = [];
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', err => errors.push(err.message));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForSelector('#conn-chip.ok');
  const background = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const openSettings = async () => {
    await page.locator('#nav [data-view="settings"]').click();
    await page.getByRole('radio', { name: 'Системная' }).waitFor();
  };

  await t.test('bundled fonts load for Cyrillic and Latin text', async () => {
    const result = await page.evaluate(async () => {
      const loaded = [];
      for (const family of ['Golos Text', 'JetBrains Mono']) for (const text of ['Привет', 'Hello']) {
        const faces = await document.fonts.load(`16px "${family}"`, text);
        loaded.push(faces.length > 0 && faces.every(face => face.status === 'loaded') && document.fonts.check(`16px "${family}"`, text));
      }
      const code = document.body.appendChild(document.createElement('code'));
      const families = [document.body, code].map(node => getComputedStyle(node).fontFamily.split(',')[0].replace(/"/g, ''));
      code.remove();
      return { loaded, families };
    });
    assert.deepEqual(result, { loaded: [true, true, true, true], families: ['Golos Text', 'JetBrains Mono'] });
  });

  await t.test('the theme applies at once, survives a reload and can follow the system', async () => {
    await openSettings();
    assert.equal(await page.getByRole('radio', { name: 'Системная' }).isChecked(), true);
    const light = await background();
    await page.getByRole('radio', { name: 'Тёмная' }).check();
    const dark = await background();
    assert.notEqual(dark, light);
    assert.equal(await page.locator('#nav-settings-dot').isHidden(), true, 'the theme is not a setting to save');
    assert.equal(await page.locator('#btn-save').isDisabled(), true);

    await page.reload();
    await page.waitForSelector('#conn-chip.ok');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    assert.equal(await background(), dark);

    await openSettings();
    await page.getByRole('radio', { name: 'Светлая' }).check();
    await page.emulateMedia({ colorScheme: 'dark' });
    assert.equal(await background(), light, 'a forced theme ignores the system');
    await page.getByRole('radio', { name: 'Системная' }).check();
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-theme')), false);
    assert.equal(await background(), dark);
    await page.emulateMedia({ colorScheme: 'light' });
    assert.equal(await background(), light);
  });

  await t.test('token pairs keep their contrast in both themes', async () => {
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const failures = await page.evaluate(() => {
        const probe = document.body.appendChild(document.createElement('i'));
        const luminance = token => {
          probe.style.color = `var(--${token})`;
          const [r, g, b] = getComputedStyle(probe).color.match(/[\d.]+/g).map(Number).map(v => v / 255)
            .map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4));
          return .2126 * r + .7152 * g + .0722 * b;
        };
        const failed = [];
        const check = (fg, bg, min) => {
          const [a, b] = [luminance(fg), luminance(bg)];
          const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
          if (!(ratio >= min)) failed.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
        };
        const texts = ['fg', 'fg-2', 'fg-3', 'accent', 'ok', 'warn', 'err', 'run', 'fail', ...Array.from({ length: 8 }, (_, i) => 'agent-' + i)];
        for (const bg of ['bg', 'bg-side', 'bg-raised', 'bg-code']) for (const fg of texts) check(fg, bg, 4.5);
        for (const fg of ['fg', 'fg-2', 'accent']) check(fg, 'accent-bg', 4.5);
        check('on-accent', 'accent', 4.5);
        for (const bg of ['bg', 'bg-raised']) check('line-strong', bg, 3);
        probe.remove();
        return failed;
      });
      assert.deepEqual(failures, [], colorScheme);
    }
  });

  await t.test('a menu opens at its button, moves with arrows and closes with Escape', async () => {
    await page.locator('#nav [data-view="chat"]').click();
    await page.evaluate(async () => {
      const { menu } = await import(new URL('ui/menu.js', location.href).href);
      const trigger = document.createElement('button');
      trigger.textContent = 'Меню';
      trigger.id = 'test-trigger';
      trigger.style.cssText = 'position:fixed;right:0;bottom:0';
      window.picked = [];
      const items = [{ label: 'Один' }, { label: 'Два', disabled: true }, { label: 'Удалить', danger: true }]
        .map(item => ({ ...item, onclick: () => window.picked.push(item.label) }));
      document.body.append(trigger, menu(trigger, items));
    });
    const trigger = page.locator('#test-trigger');
    const focused = () => page.evaluate(() => document.activeElement.textContent);
    await trigger.click();
    await page.getByRole('menu').waitFor();
    await page.waitForFunction(() => document.activeElement.textContent === 'Один');
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
    const [menuBox, triggerBox] = [await page.getByRole('menu').boundingBox(), await trigger.boundingBox()];
    assert.ok(menuBox.x >= 0 && menuBox.x + menuBox.width <= 1200 && menuBox.y + menuBox.height <= triggerBox.y, 'flipped to stay inside the window');
    assert.ok(triggerBox.y - (menuBox.y + menuBox.height) < 12, 'anchored to its button');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), 'Удалить', 'disabled items are skipped');
    await page.keyboard.press('ArrowDown');
    assert.equal(await focused(), 'Один');
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'hidden' });
    assert.equal(await focused(), 'Меню');
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Удалить' }).click();
    assert.deepEqual(await page.evaluate(() => window.picked), ['Удалить']);
    assert.equal(await focused(), 'Меню');
  });

  await t.test('a field links its error and a touched form dialog ignores the backdrop', async () => {
    const linked = await page.evaluate(async () => {
      const load = file => import(new URL(file, location.href).href);
      const [{ field }, { openDialog }] = await Promise.all([load('ui/field.js'), load('ui/dialog.js')]);
      const input = document.createElement('input');
      const { node, setError } = field({ label: 'Имя', required: true, hint: 'Подсказка', input });
      const dialog = document.body.appendChild(document.createElement('dialog'));
      dialog.id = 'test-dialog';
      dialog.append(node);
      window.reopen = () => openDialog(dialog);
      window.reopen();
      setError('Ошибка');
      const described = input.getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id).textContent);
      return [input.required, input.getAttribute('aria-invalid'), described];
    });
    assert.deepEqual(linked, [true, 'true', ['Подсказка', 'Ошибка']]);
    const open = () => page.evaluate(() => document.querySelector('#test-dialog').open);
    await page.mouse.click(5, 5);
    assert.equal(await open(), false);
    await page.evaluate(() => window.reopen());
    await page.locator('#test-dialog input').fill('draft');
    await page.mouse.click(5, 5);
    assert.equal(await open(), true);
    await page.keyboard.press('Escape');
  });

  assert.deepEqual(errors, []);
});
