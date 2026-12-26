// src/window.js — local Chromium app window for the desktop panel
'use strict';

const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');

const PANEL_URL = pathToFileURL(path.join(__dirname, 'desktop-ui', 'index.html')).href;
const BOOT_URL = pathToFileURL(path.join(__dirname, 'desktop-ui', 'boot.html')).href;

function createWindow(panel, { userDataDir = path.join(os.homedir(), '.deepseek-agent', 'panel-window'), headless = false } = {}) {
  let context;
  let page;
  let opening;
  let closing = Promise.resolve();

  async function launch() {
    await closing;
    // colorScheme: null lets the page follow the system theme instead of Playwright's default light.
    const options = { headless, viewport: null, colorScheme: null, args: ['--window-size=1120,680'] };
    // Chromium blocks ES module scripts on file:// without this flag.
    options.args.push('--allow-file-access-from-files');
    if (!headless) {
      options.args.push('--class=deepseek-agent');
      options.args.push(`--app=${BOOT_URL}`);
      options.ignoreDefaultArgs = ['about:blank'];
    }
    context = await chromium.launchPersistentContext(userDataDir, options);
    const current = context;
    page = current.pages()[0] || await current.newPage();
    const panelPage = page;
    panelPage.on('close', () => {
      if (page !== panelPage) return;
      page = null;
      closing = current.close().catch(() => {});
    });
    panelPage.on('popup', popup => {
      if (!/^https?:\/\//.test(popup.url())) popup.close().catch(() => {});
    });
    panelPage.on('framenavigated', frame => {
      if (frame === panelPage.mainFrame() && !['about:blank', BOOT_URL, PANEL_URL].includes(frame.url())) {
        panelPage.goto(PANEL_URL).catch(() => {});
      }
    });
    await panelPage.exposeBinding('__desktopCall', ({ page: caller, frame }, method, route, body) => {
      if (caller !== panelPage || frame !== panelPage.mainFrame() || panelPage.url() !== PANEL_URL) {
        throw new Error('Desktop command is unavailable outside the panel.');
      }
      return panel.call(method, route, body);
    });
    await panelPage.addInitScript(() => {
      let listener;
      window.desktopBridge = {
        call: (method, route, body) => window.__desktopCall(method, route, body),
        async subscribe(callback) {
          if (listener) window.removeEventListener('desktop-event', listener);
          listener = event => callback(event.detail);
          window.addEventListener('desktop-event', listener);
          try { return await window.__desktopCall('GET', '/api/events'); }
          catch (error) { window.removeEventListener('desktop-event', listener); listener = null; throw error; }
        },
      };
    });
    await panelPage.goto(PANEL_URL);
    return panelPage;
  }

  panel.subscribe(event => {
    if (page && !page.isClosed()) page.evaluate(value => {
      window.dispatchEvent(new CustomEvent('desktop-event', { detail: value }));
    }, event).catch(() => {});
  });

  return {
    open() {
      if (page && !page.isClosed()) return page.bringToFront().then(() => page);
      if (!opening) opening = launch().finally(() => { opening = null; });
      return opening;
    },
    async close() {
      await opening?.catch(() => {});
      if (context) await context.close().catch(() => {});
      await closing;
      page = null;
      context = null;
    },
  };
}

module.exports = { createWindow };
