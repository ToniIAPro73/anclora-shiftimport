import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeErrorForLog, handleError } from './http.js';

const fakeRes = () => {
  const res = { statusCode: 0, headers: {}, body: '' };
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; return res; };
  res.send = (b) => { res.body = b; return res; };
  return res;
};

describe('unexpected error logging', () => {
  afterEach(() => vi.restoreAllMocks());

  it('logs only structural fields, never messages, values, stacks or tokens', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('duplicate key: Key (email)=(someone@example.com) token=abc123SECRET'), {
      code: 'XX000', detail: 'Key (email)=(someone@example.com)', query: 'SELECT * FROM users WHERE token = $1', constraint: 'users_email_lower_idx',
    });
    const res = fakeRes();
    handleError(res, error);
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'Unexpected API error' });
    const logged = spy.mock.calls.flat().join(' ');
    expect(logged).toContain('users_email_lower_idx');
    for (const forbidden of ['someone@example.com', 'abc123SECRET', 'SELECT', 'duplicate key']) expect(logged).not.toContain(forbidden);
  });

  it('drops values that are not plain identifiers', () => {
    expect(describeErrorForLog({ name: 'Error: with spaces and a@b.co', code: 'a b', constraint: 'x'.repeat(200) }))
      .toEqual({ name: 'Error', code: undefined, constraint: undefined, table: undefined });
  });
});
