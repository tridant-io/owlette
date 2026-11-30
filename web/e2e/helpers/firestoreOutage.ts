import type { Page } from '@playwright/test';
import { FIRESTORE_EMULATOR_URL } from './emulator';

/** what every surface says while firestore isn't answering (SERVER_RETRYING_MESSAGE). */
export const UNREACHABLE = "can't reach the server, retrying...";

const FIRESTORE_HOST = new URL(FIRESTORE_EMULATOR_URL).host;
export const isFirestore = (url: URL) => url.host === FIRESTORE_HOST;

/** the app answers, its database does not. */
export async function cutFirestore(page: Page) {
  await page.route(isFirestore, (route) => route.abort());
}

/** firestore stops answering a page that has it open: new requests fail, and the listen stream it holds drops. */
export async function dropFirestore(page: Page) {
  await cutFirestore(page);
  // a moment offline ends the stream already open, which a route never sees
  await page.context().setOffline(true);
  await page.context().setOffline(false);
}
