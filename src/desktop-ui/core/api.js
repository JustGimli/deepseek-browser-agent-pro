export const api = (method, path, body) => window.desktopBridge.call(method, path, body);
