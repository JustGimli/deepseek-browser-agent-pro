import { api } from '../core/api.js';
import { toast } from './toast.js';

/** api() that reports failures as a toast; resolves null on failure so callers can `if (await act(...))` */
export async function act(method, path, body, okMsg) {
  try {
    const r = await api(method, path, body);
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) { toast(e.message, 'bad'); return null; }
}
