import { describe, it, expect, afterEach } from 'vitest';
import type { AddressInfo } from 'node:net';
import { buildServer } from '../src/server/server.js';
import type { Processor } from '../src/runtime/processor.js';
import type { Metrics } from '../src/observability/metrics.js';

// Minimal stubs — buildServer only REGISTERS routes/hooks; it never calls into
// these during build/listen, so empty objects are sufficient.
const stubProcessor = {} as unknown as Processor;
const stubMetrics = { contentType: 'text/plain', render: async () => '' } as unknown as Metrics;

describe('buildServer (boot + listen)', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it('builds and LISTENS, exposing the HTTP health + status surface', async () => {
    let ready = false;
    const app = await buildServer({
      processor: stubProcessor,
      metrics: stubMetrics,
      rateLimitRpm: 120,
      trustProxy: false,
      isReady: () => ready,
    });
    close = () => app.close();

    await expect(app.listen({ port: 0, host: '127.0.0.1' })).resolves.toBeTypeOf('string');
    const port = (app.server.address() as AddressInfo).port;
    expect(port).toBeGreaterThan(0);

    // /readyz reflects the live readiness flag (503 until ready), /healthz is always 200.
    const healthz = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(healthz.status).toBe(200);
    const readyzBefore = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyzBefore.status).toBe(503);
    ready = true;
    const readyzAfter = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(readyzAfter.status).toBe(200);

    // /metrics is default-DENY (no token configured in this build) → 404, never
    // leaking per-worker gas/queue metadata on an unauthenticated ingress.
    const metrics = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(metrics.status).toBe(404);
  });

  it('/metrics is token-gated when METRICS_TOKEN is set (404 off → 401 bad → 200 bearer)', async () => {
    const app = await buildServer({
      processor: stubProcessor,
      metrics: stubMetrics,
      metricsToken: 's3cret',
      rateLimitRpm: 120,
      trustProxy: false,
      isReady: () => true,
    });
    close = () => app.close();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;

    const noAuth = await fetch(`http://127.0.0.1:${port}/metrics`);
    expect(noAuth.status).toBe(401);
    const badAuth = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: 'Bearer nope' } });
    expect(badAuth.status).toBe(401);
    const ok = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { authorization: 'Bearer s3cret' } });
    expect(ok.status).toBe(200);
  });
});

describe('CORS for browser clients', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  const build = async (processor: Processor) => {
    const app = await buildServer({
      processor,
      metrics: stubMetrics,
      rateLimitRpm: 120,
      trustProxy: false,
      isReady: () => true,
    });
    close = () => app.close();
    return app;
  };

  it('the preflight allows the request headers the web client sends', async () => {
    const app = await build(stubProcessor);

    // What a browser asks before the status poll: a cross-origin GET carrying x-job-secret.
    // If the answer does not list the header, the browser never sends the poll, the client
    // never sees payment_confirmed, and a job whose fee is already paid stalls.
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/status/job-1',
      headers: {
        origin: 'https://app.example',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-job-secret',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    const allowed = String(preflight.headers['access-control-allow-headers'])
      .split(',')
      .map((h) => h.trim().toLowerCase());
    expect(allowed).toContain('x-job-secret'); // GET /status
    expect(allowed).toContain('content-type'); // the JSON POSTs
  });

  it('the status poll hands the x-job-secret header to the processor', async () => {
    const calls: Array<[string, string | undefined]> = [];
    const processor = {
      getStatus: (jobId: string, jobSecret: string | undefined) => {
        calls.push([jobId, jobSecret]);
        return { jobId, status: 'verifying_payment' };
      },
    } as unknown as Processor;
    const app = await build(processor);

    const poll = await app.inject({
      method: 'GET',
      url: '/status/job-1',
      headers: { origin: 'https://app.example', 'x-job-secret': 's3cret' },
    });
    expect(poll.statusCode).toBe(200);
    expect(poll.json()).toEqual({ success: true, data: { jobId: 'job-1', status: 'verifying_payment' } });
    expect(calls).toEqual([['job-1', 's3cret']]);
    expect(poll.headers['access-control-allow-origin']).toBe('*');
  });
});
