export const unit = 100000000n;
function scaled(v, decimals) {
  if (typeof v !== 'string' || v.length > 32 || !/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v))
    throw Error('Check numeric format.');
  const [a, b = ''] = v.replace('-', '').split('.');
  if (b.length > decimals) throw Error('Check decimal precision.');
  const n = BigInt(a + b.padEnd(decimals, '0'));
  return v.startsWith('-') ? -n : n;
}
export function fixed(v, decimals = 8) {
  const n = scaled(v, decimals);
  if (n > 9223372036854775807n || n < -9223372036854775807n) throw Error('Value too large.');
  return n;
}
// L1Read.spotBalance encodes total and hold as uint64 in the token's native unit.
export function spotUnits(v, weiDecimals) {
  const n = scaled(v, weiDecimals);
  if (n < 0n || n >= 2n ** 64n) throw Error('Check spot quantity.');
  return n;
}
export function display(v) {
  return (
    (v < 0n ? '-' : '') +
    ((v < 0n ? -v : v) / unit).toString() +
    ('.' + ((v < 0n ? -v : v) % unit).toString().padStart(8, '0')).replace(/0+$/, '').replace(/\.$/, '')
  );
}
