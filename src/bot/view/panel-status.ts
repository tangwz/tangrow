import type { ViewHost } from '../host';

export function watchStatusBar(root: HTMLElement, observe: ViewHost['observeStatusBar']) {
  let observer = observe(root);
  const off = root.onWindowMigrated?.(() => {
    observer?.disconnect();
    observer = observe(root);
  });
  return () => {
    off?.();
    observer?.disconnect();
  };
}

export function updateTabBadge(badge: HTMLElement | undefined, count: number) {
  const tab = badge?.parentElement;
  if (!badge || !tab) return;
  const text = count ? String(count) : '';
  if (badge.textContent === text) return;
  badge.textContent = text;
  tab.setAttribute('aria-label', text ? `${tab.title} ${text}` : tab.title);
}
