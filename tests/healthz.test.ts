import { describe, expect, test } from 'bun:test';
import type { NextApiRequest, NextApiResponse } from 'next';

import handler from '@/pages/api/healthz';

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let body = '';
  const res = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    send(payload: string) {
      body = payload;
      return res;
    },
    end(payload?: string) {
      if (payload) body = payload;
      return res;
    },
  } as unknown as NextApiResponse;
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers,
  };
}

describe('/api/healthz', () => {
  test('returns 200 ok with no-store for GET and HEAD', () => {
    for (const method of ['GET', 'HEAD']) {
      const mock = makeRes();
      handler({ method } as NextApiRequest, mock.res);
      expect(mock.statusCode).toBe(200);
      expect(mock.body).toBe('ok\n');
      expect(mock.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(mock.headers['cache-control']).toBe('no-store');
    }
  });

  test('returns 405 for non-GET/HEAD methods', () => {
    const mock = makeRes();
    handler({ method: 'POST' } as NextApiRequest, mock.res);
    expect(mock.statusCode).toBe(405);
    expect(mock.headers.allow).toBe('GET, HEAD');
  });
});
