/**
 * Rate-limit keying. This is the one place that has to trust the proxy in
 * front, because only the holder of the socket knows the peer — so the rule
 * about which headers count is a security control, not a convenience.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Context } from 'hono';
import { clientIp, createRateLimiter } from '../src/http.ts';

/** Just enough Context for `clientIp`, which only ever reads headers. */
function ctx(headers: Record<string, string>): Context {
  return {
    req: { header: (name: string): string | undefined => headers[name.toLowerCase()] },
  } as unknown as Context;
}

test('cf-connecting-ip wins, as the edge always overwrites it', () => {
  assert.equal(clientIp(ctx({ 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(
    clientIp(ctx({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '192.168.1.5' })),
    '203.0.113.7',
  );
});

test('the leftmost x-forwarded-for entry is used otherwise', () => {
  assert.equal(clientIp(ctx({ 'x-forwarded-for': '192.168.1.5' })), '192.168.1.5');
  assert.equal(clientIp(ctx({ 'x-forwarded-for': ' 192.168.1.5 , 10.0.0.1 ' })), '192.168.1.5');
});

test('x-real-ip is ignored entirely', () => {
  // Nothing in the stack sets it, so honouring it only ever meant honouring
  // the caller. It was harmless before purely because cf-connecting-ip won.
  assert.equal(clientIp(ctx({ 'x-real-ip': '198.51.100.1' })), 'unknown');
  assert.equal(
    clientIp(ctx({ 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '192.168.1.5' })),
    '192.168.1.5',
  );
});

test('an absent or blank forwarding header collapses to a single bucket', () => {
  assert.equal(clientIp(ctx({})), 'unknown');
  assert.equal(clientIp(ctx({ 'cf-connecting-ip': '   ' })), 'unknown');
});

test('a spoofed x-real-ip cannot split a rate-limit bucket', () => {
  const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 0, now: () => 1_000 });

  // One real LAN peer; the proxy overwrote XFF, so every variation of the
  // headers the caller does control must land in the same bucket.
  const keys = [
    clientIp(ctx({ 'x-forwarded-for': '192.168.1.5' })),
    clientIp(ctx({ 'x-forwarded-for': '192.168.1.5', 'x-real-ip': '1.2.3.4' })),
    clientIp(ctx({ 'x-forwarded-for': '192.168.1.5', 'x-real-ip': '5.6.7.8' })),
  ];
  assert.deepEqual(new Set(keys), new Set(['192.168.1.5']));

  assert.notEqual(limiter.take(keys[0]!), null);
  assert.notEqual(limiter.take(keys[1]!), null);
  assert.equal(limiter.take(keys[2]!), null, 'the third call must exhaust the shared bucket');
});
