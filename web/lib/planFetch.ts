/**
 * a plan read, asked once more when it answers 401.
 *
 * changing a second factor ends every session minted before it and re-issues
 * this browser's cookie in the same response. a read sent in that gap carries
 * the old cookie and answers 401 though the user is still signed in; a second
 * later the new cookie is in place. a caller who is really signed out gets
 * the same 401 twice.
 */
const REISSUE_WAIT_MS = 1_000;

export async function fetchPlan(url: string): Promise<Response> {
  const response = await fetch(url, { cache: 'no-store' });
  if (response.status !== 401) return response;
  await new Promise((resolve) => setTimeout(resolve, REISSUE_WAIT_MS));
  return fetch(url, { cache: 'no-store' });
}
