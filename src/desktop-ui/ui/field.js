export function proxyToggle(input, button) {
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  button.setAttribute('aria-pressed', String(show));
  button.querySelector('span').textContent = show ? 'Скрыть' : 'Показать';
}
export function validProxy(value) {
  if (!value) return true;
  try { const u = new URL(value); return ['http:', 'https:', 'socks5:'].includes(u.protocol) && !!u.hostname; }
  catch { return false; }
}
