import type { Access, AccessResult } from './access';
import type { Locale } from './types';

const errors: Record<string, string> = {
  malformed_code: 'This redemption code is incomplete or mistyped. It should look like TGRW-XXXX-XXXX-XXXX-XXXX.',
  invalid_code: 'This redemption code does not exist. Check it for typos. If the seller sent you a replacement code, use the new one.',
  device_limit: 'Device limit reached.',
  revoked: 'This redemption code has been revoked, for example after a refund, and can no longer be used. Contact the seller if you have questions.',
  released: 'This device is no longer linked to your redemption code. Enter the code to activate it again.',
  rate_limited: 'Too many requests. Try again later.',
  storage: 'Tangrow could not save access on this device.',
  unavailable: 'The trial is unavailable on this device.',
  no_lease: 'There is no activation to renew or release on this device.',
  activation_in_progress: 'An activation is already in progress. Wait for it to finish before trying again.',
  release_first: 'To use a different redemption code, release this device in Activation and updates first.',
  timeout: 'The activation service timed out. Try again.',
  upstream_unavailable: 'The activation service is temporarily unavailable. Try again later.',
  request_failed: 'Could not reach the activation service. Check your connection and try again.',
  invalid_response: 'The activation service returned an unexpected response.',
  bad_request: 'The activation service rejected the request.',
  stale: 'Access changed during the request. Try again.',
  owner_build: 'This owner build does not use activation.'
};

/** Shown from the click until the service answers: one activation needs several slow lookups on the server. */
export const ACTIVATING_MESSAGE = 'Activating this device. This usually takes a few seconds…';

/** Opens the checkout on the official site in the browser. While Alipay sales are off, the page shows its pricing section. */
export function openPurchase(language: Locale): void {
  window.open(`https://tangrow.tangwz.com/${language === 'en' ? 'en/' : ''}?nowpay=buy#pricing`);
}

/** A renewal that the service answers by ending access succeeded as a request, but the user must not read it as success. */
export async function renewAccess(access: Pick<Access, 'renew' | 'ended'>): Promise<AccessResult> {
  const result = await access.renew();
  return result.ok && access.ended ? { ok: false, error: access.ended } : result;
}

export function accessErrorMessage(error: string): string {
  return errors[error] ?? 'Access could not be updated.';
}
