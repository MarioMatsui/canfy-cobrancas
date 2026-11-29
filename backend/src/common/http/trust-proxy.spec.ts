import express from 'express';
import { AddressInfo } from 'net';
import { resolveTrustProxy } from './trust-proxy';

describe('resolveTrustProxy', () => {
  it('defaults to trusting only loopback and private proxy hops', () => {
    expect(resolveTrustProxy(undefined)).toBe('loopback, linklocal, uniquelocal');
    expect(resolveTrustProxy('  ')).toBe('loopback, linklocal, uniquelocal');
  });

  it('parses explicit values', () => {
    expect(resolveTrustProxy('false')).toBe(false);
    expect(resolveTrustProxy('true')).toBe(true);
    expect(resolveTrustProxy('2')).toBe(2);
    expect(resolveTrustProxy('10.0.0.1')).toBe('10.0.0.1');
  });

  async function ipFor(headers: Record<string, string>) {
    const app = express();
    app.set('trust proxy', resolveTrustProxy(undefined));
    app.get('/', (req, res) => res.json({ ip: req.ip }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await fetch(`http://127.0.0.1:${port}/`, { headers });
      return ((await res.json()) as { ip: string }).ip;
    } finally {
      server.close();
    }
  }

  it('resolves the real client behind a local proxy (cloudflared / Next rewrite / nginx)', async () => {
    expect(await ipFor({ 'x-forwarded-for': '203.0.113.10' })).toBe('203.0.113.10');
  });

  it('does not let a client spoof its address through X-Forwarded-For', async () => {
    // O proxy confiavel acrescenta o IP real (203.0.113.10) a direita do valor forjado.
    expect(await ipFor({ 'x-forwarded-for': '198.51.100.99, 203.0.113.10' })).toBe('203.0.113.10');
  });
});
