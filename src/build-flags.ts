declare const __TANGROW_OWNER_BUILD__: boolean | undefined;

/**
 * True only in bundles made by `npm run build:owner` for the maintainer's own vaults. Such a build never restricts
 * access and never contacts the license service. Release packaging rejects it.
 */
export const OWNER_BUILD = typeof __TANGROW_OWNER_BUILD__ !== 'undefined' && __TANGROW_OWNER_BUILD__ === true;

declare const __TANGROW_DEV_TASKS__: boolean | undefined;

/** True in owner and watch-mode development bundles: registers test-only organizing tasks such as `dev-echo`. */
export const DEV_TASKS = typeof __TANGROW_DEV_TASKS__ !== 'undefined' && __TANGROW_DEV_TASKS__ === true;
