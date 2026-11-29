/**
 * @jest-environment node
 *
 * every sentry runtime sends an event only after the scrub server logs get: the
 * browser, node and edge configs each hand Sentry.init the same beforeSend.
 */

import type { ErrorEvent, EventHint } from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({ init: jest.fn() }));

type BeforeSend = (event: ErrorEvent, hint: EventHint) => ErrorEvent | null;

const TRACE_ID = '0123456789abcdef0123456789abcdef';

function eventWithSecrets(): ErrorEvent {
  return {
    type: undefined,
    message: 'refresh failed for Bearer msgS3cretT0ken',
    exception: {
      values: [{ type: 'Error', value: 'fetch https://owlette.app/api/x?token=exc1Secret failed: Bearer exc2Secret' }],
    },
    request: {
      url: 'https://owlette.app/api/sites?token=urlSecret',
      method: 'GET',
      headers: {
        authorization: 'Bearer hdrSecret',
        cookie: '__session=hdrCookieSecret',
        'x-api-key': 'owk_live_keySecret',
        'x-owlette-edge': 'edgeSecret',
        'x-cron-secret': 'cronSecret',
        'user-agent': 'jest-agent',
      },
      cookies: { __session: 'cookieSecret' },
      query_string: 'token=qsSecret&page=2',
    },
    extra: { body: { refreshToken: 'extraSecret', siteId: 'elm-fort' } },
    contexts: {
      trace: { trace_id: TRACE_ID, span_id: '0123456789abcdef' },
      response: { headers: { 'set-cookie': 'a=setCookieSecret' } },
    },
    breadcrumbs: [
      { category: 'fetch', data: { url: 'https://owlette.app/api/x?access_token=crumbUrlSecret', method: 'GET' } },
      { category: 'console', message: 'Authorization: Bearer crumbMsgSecret' },
    ],
  };
}

const SECRETS = [
  'msgS3cretT0ken',
  'exc1Secret',
  'exc2Secret',
  'urlSecret',
  'hdrSecret',
  'hdrCookieSecret',
  'keySecret',
  'edgeSecret',
  'cronSecret',
  'cookieSecret',
  'qsSecret',
  'extraSecret',
  'setCookieSecret',
  'crumbUrlSecret',
  'crumbMsgSecret',
];

function beforeSendOf(runtime: string): BeforeSend | undefined {
  let init: jest.Mock | undefined;
  jest.isolateModules(() => {
    init = (jest.requireMock('@sentry/nextjs') as { init: jest.Mock }).init;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(`../../sentry.${runtime}.config`);
  });
  return init?.mock.calls.at(-1)?.[0]?.beforeSend;
}

describe.each(['client', 'server', 'edge'])('sentry.%s.config', (runtime) => {
  it('takes every credential out of an event before it leaves', () => {
    const beforeSend = beforeSendOf(runtime);
    expect(beforeSend).toEqual(expect.any(Function));

    const sent = JSON.stringify(beforeSend!(eventWithSecrets(), {}));

    for (const secret of SECRETS) expect(sent).not.toContain(secret);
  });

  it('keeps what a report needs to be read', () => {
    const sent = beforeSendOf(runtime)!(eventWithSecrets(), {})!;

    expect(sent.request?.headers?.['user-agent']).toBe('jest-agent');
    expect(sent.request?.cookies).toEqual({ __session: '[redacted]' });
    expect(sent.request?.query_string).toBe('token=[redacted]&page=2');
    expect(sent.extra).toEqual({ body: { refreshToken: '[redacted]', siteId: 'elm-fort' } });
    expect(sent.contexts?.trace?.trace_id).toBe(TRACE_ID);
    expect(sent.breadcrumbs?.[0]?.data?.method).toBe('GET');
  });
});
