import type { App } from 'obsidian';
import type { BriefClock } from './scheduler';

export interface PlatformClock {
  app: App;
  desktop: boolean;
  quiet(): boolean;
}

export function briefClock({ app, desktop, quiet }: PlatformClock): BriefClock {
  const composing = new Set<Document>();
  let typing = 0;
  return {
    desktop,
    now: () => Date.now(),
    quiet: () => composing.size > 0 || Date.now() - typing < 5000 || quiet(),
    listen(wake) {
      const documents = new Map<Document, () => void>();
      const listen = (doc: Document) => {
        if (!doc || documents.has(doc)) return;
        const change = (event: Event) => {
          typing = Date.now();
          if (event.type === 'compositionstart') composing.add(doc);
          if (event.type === 'compositionend') composing.delete(doc);
        };
        const events = ['beforeinput', 'input', 'compositionstart', 'compositionend'];
        for (const type of events) doc.addEventListener(type, change, true);
        doc.addEventListener('visibilitychange', wake);
        doc.defaultView?.addEventListener('focus', wake);
        documents.set(doc, () => {
          for (const type of events) doc.removeEventListener(type, change, true);
          doc.removeEventListener('visibilitychange', wake);
          doc.defaultView?.removeEventListener('focus', wake);
          composing.delete(doc);
          documents.delete(doc);
        });
      };
      listen(window.document);
      app.workspace.iterateAllLeaves(leaf => listen(leaf.view.containerEl?.ownerDocument));
      const open = app.workspace.on('window-open', (_, win) => listen(win.document));
      const close = app.workspace.on('window-close', (_, win) => documents.get(win.document)?.());
      const indexed = app.metadataCache.on('resolved', wake);
      const timer = window.setInterval(wake, 5000);
      return () => {
        window.clearInterval(timer);
        app.workspace.offref(open);
        app.workspace.offref(close);
        app.metadataCache.offref(indexed);
        for (const dispose of documents.values()) dispose();
      };
    }
  };
}
