/** The only Bot module in production and watch builds. */
export const createBot: typeof import('./entry').createBot = () => null;
