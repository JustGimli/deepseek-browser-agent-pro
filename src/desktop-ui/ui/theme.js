/** 'system' | 'light' | 'dark'. theme-init.js applies the same key before the first paint. */
export function getTheme() {
  try {
    const theme = localStorage.getItem('theme');
    return theme === 'light' || theme === 'dark' ? theme : 'system';
  } catch { return 'system'; }
}
export function setTheme(theme) {
  const root = document.documentElement, forced = theme === 'light' || theme === 'dark';
  if (forced) root.dataset.theme = theme; else delete root.dataset.theme;
  try { if (forced) localStorage.setItem('theme', theme); else localStorage.removeItem('theme'); }
  catch { /* storage unavailable: the choice lasts until reload */ }
}
