/** @jest-environment node */

/**
 * Every email sent off production carries `[DEV]` in its subject, so dev mail
 * never reads as production mail in an inbox that gets both.
 */

const send = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send } })),
}));

const ENV = process.env;

function load(env: Record<string, string>) {
  process.env = { ...ENV, RESEND_API_KEY: 're_test', ...env };
  let client: ReturnType<typeof import('@/lib/resendClient.server').getResend> = null;
  jest.isolateModules(() => {
    // isProduction is read once at import, so each environment needs a fresh module
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    client = (require('@/lib/resendClient.server') as typeof import('@/lib/resendClient.server')).getResend();
  });
  return client!;
}

const PROD = { NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'owlette.app' };
const DEV = { NODE_ENV: 'production', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'owlette-dev.firebaseapp.com' };
const mail = { from: 'a@x', to: ['b@x'], subject: 'owlette daily digest', html: '<p>x</p>' };

beforeEach(() => send.mockReset().mockResolvedValue({ data: { id: '1' }, error: null }));
afterAll(() => {
  process.env = ENV;
});

it('tags the subject [DEV] off production and keeps the send options', async () => {
  await load(DEV).emails.send(mail, { idempotencyKey: 'k' });
  expect(send).toHaveBeenCalledWith({ ...mail, subject: '[DEV] owlette daily digest' }, { idempotencyKey: 'k' });
});

it('leaves a production subject as it is', async () => {
  await load(PROD).emails.send(mail);
  expect(send.mock.calls[0][0]).toEqual(mail);
});
