// Keep this interval aligned with MAX_V1_DURATION on HyperEVM testnet.
export const v1MaxSeconds = 30 * 86400;

export function checkV1Expiry(expiry, now) {
  if (!Number.isSafeInteger(expiry) || !Number.isSafeInteger(now) || expiry<=now || expiry>now+v1MaxSeconds)
    throw Error('V1 expiry must be within 30 days.');
}
