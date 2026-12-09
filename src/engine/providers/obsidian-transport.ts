// Host transport for OpenAI-compatible services: Obsidian's requestUrl avoids CORS limits on mobile.
import { requestUrl } from 'obsidian';
import type { HttpTransport } from './openai-compatible';

export const obsidianTransport: HttpTransport = async ({ url, method, headers, body }) => {
  const response = await requestUrl({ url, method, headers, body, throw: false });
  return { status: response.status, text: response.text };
};
