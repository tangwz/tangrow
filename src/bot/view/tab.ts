export function singleTab<T>(host: {
  existing(): T | undefined;
  create(): Promise<T>;
  reveal(leaf: T): Promise<void>;
}) {
  let opening: Promise<T> | undefined;
  async function open() {
    const leaf = host.existing() ?? await host.create();
    await host.reveal(leaf);
    return leaf;
  }
  return () => opening ??= open().finally(() => { opening = undefined; });
}
