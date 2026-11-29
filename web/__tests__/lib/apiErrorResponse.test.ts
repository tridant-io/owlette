/** @jest-environment node */

import { apiError } from '@/lib/apiErrorResponse';
import { ProblemType } from '@/lib/apiErrors';

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

describe('apiErrorResponse legacy helper', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('returns the shared problem+json envelope with a compatibility error alias', async () => {
    const res = apiError(new Error('database unavailable'), 'account/api-keys');
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(res.headers.get('Content-Type')).toBe('application/problem+json; charset=utf-8');
    expect(res.headers.get('X-Request-Id')).toBeTruthy();
    expect(body).toMatchObject({
      type: ProblemType.Internal,
      title: 'internal error',
      status: 500,
      code: 'internal_error',
      docsUrl: 'https://owlette.app/docs/api/errors#internal_error',
      instance: 'account/api-keys',
    });
    expect(body.requestId).toBe(res.headers.get('X-Request-Id'));
    expect(body.error).toBe(body.detail);
  });

  // sentry is the only other copy, so with it down or over quota this line is all that is left.
  describe('the server log line', () => {
    const logged = () => consoleErrorSpy.mock.calls.map((args) => args.join(' ')).join('\n');

    it("carries the error's name, message and top stack frames", () => {
      apiError(new TypeError('firestore unavailable'), 'agent/auth/device-code/authorize');

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const line = logged();
      expect(line).toContain('[Error] agent/auth/device-code/authorize');
      expect(line).toContain('TypeError: firestore unavailable');
      expect(line).toMatch(/\| at .*apiErrorResponse\.test\.ts:\d+/);
      expect(line).not.toContain('\n');
    });

    it('holds no credential, token or email the message carried', () => {
      const bearer = 'eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ.eyJ1aWQiOiJvd25lci0xIn0.c2lnbmF0dXJlLWJ5dGVz';
      const refresh = 'AMf-vBxZ3k9Qp2LmN8rT5wY1aH6sD4fG7jK0cV2bN5mX8qW3eR6tY9uI1oP4aS7dF0gH3jK6l';
      const apiKey = 'owk_live_3f9a2b7c1d8e4f6a';
      const email = 'owner@example.com';
      apiError(
        new Error(`upstream refused Authorization: Bearer ${bearer} for ${email}, then ${refresh} and ${apiKey}`),
        'agent/auth/refresh',
      );

      const line = logged();
      expect(line).toContain('Error: upstream refused');
      for (const secret of [bearer, refresh, apiKey, email]) {
        // not even a part of one: the first 12 characters of each
        expect(line).not.toContain(secret.slice(0, 12));
      }
    });

    it('holds none of a request body a parse error quotes', () => {
      let parseError: unknown;
      try {
        JSON.parse('refresh=AMf-vBxZ3k9Qp2');
      } catch (error) {
        parseError = error;
      }
      apiError(parseError, 'agent/auth/exchange');

      const line = logged();
      expect(line).toContain('SyntaxError:');
      expect(line).not.toContain('refresh=');
      expect(line).not.toContain('AMf');
    });
  });
});
