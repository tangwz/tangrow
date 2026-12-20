// Host transport for OpenAI-compatible services: Obsidian's requestUrl avoids CORS limits on mobile.
// requestUrl follows redirects itself (desktop: `net.request({ redirect: 'follow' })` in the main process), takes no
// option to stop that, and does not report the final URL, so `url` stays unset here and the adapter's redirect check
// only sees a 3xx that reaches it. A redirect the host follows cannot be refused (docs/AI-ENGINE.md, endpoint rules).
import { requestUrl } from 'obsidian';
import type { HttpTransport } from './openai-compatible';

export const obsidianTransport: HttpTransport = async ({ url, method, headers, body }) => {
  const response = await requestUrl({ url, method, headers, body, throw: false });
  return { status: response.status, text: response.text };
};
