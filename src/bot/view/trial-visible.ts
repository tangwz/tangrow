import type { Trial } from '../trial';

/** A single receipt for any visible part of the body, not the heading or badge. */
export function whenSeen(body: HTMLElement | HTMLElement[], trial: Trial, event: Parameters<NonNullable<Trial>['seen']>[0]) {
  const elements = Array.isArray(body) ? body : [body];
  const doc = elements[0]?.ownerDocument;
  const Observer = doc?.defaultView?.IntersectionObserver;
  if (!trial || !doc || !Observer) return;
  const visible = new Set<HTMLElement>();
  const observer = new Observer(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (entry.isIntersecting && entry.intersectionRect.width && entry.intersectionRect.height) visible.add(node);
      else visible.delete(node);
    }
    check();
  }, { threshold: Number.EPSILON });
  const check = () => {
    doc.removeEventListener('visibilitychange', check);
    if (!elements.some(e => e.isConnected)) { observer.disconnect(); return; }
    if (!visible.size) return;
    if (doc.hidden) { doc.addEventListener('visibilitychange', check); return; }
    if (![...visible].some(el => el.isConnected && el.getClientRects().length && el.checkVisibility?.({ visibilityProperty: true }) !== false)) return;
    observer.disconnect();
    trial.seen(event);
  };
  for (const element of elements) observer.observe(element);
}
