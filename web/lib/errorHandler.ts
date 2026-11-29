/** User-facing error strings that don't leak internal implementation detail. */
import * as Sentry from '@sentry/nextjs';
import { describeErrorForLog } from '@/lib/logSanitize';

/** code on the error signUp throws when bootstrap's bot check refused; signUp has deleted the new account. */
export const SIGNUP_CHALLENGE_FAILED = 'signup/challenge-failed';

interface FirebaseError {
  code?: string;
  message?: string;
}

const FIREBASE_ERROR_MESSAGES: Record<string, string> = {
  // one string for all three: production's email enumeration protection answers a wrong
  // password and an unknown address alike with invalid-credential, and the emulator's two
  // codes must not tell them apart either.
  'auth/invalid-credential': 'invalid email or password',
  'auth/user-not-found': 'invalid email or password',
  'auth/wrong-password': 'invalid email or password',
  'auth/invalid-email': 'please enter a valid email address',
  'auth/user-disabled': 'this account has been disabled',
  'auth/email-already-in-use': 'an account with this email already exists',
  'auth/weak-password': 'password is too weak. please choose a stronger password',
  'auth/too-many-requests': 'too many failed attempts. please try again later',
  'auth/operation-not-allowed': 'this operation is not allowed',
  'auth/requires-recent-login': 'please log out and log in again to continue',
  // The SDK already signed the user out (`_logoutIfInvalidated` in @firebase/auth).
  'auth/user-token-expired': 'your session expired. please sign in again',
  'auth/invalid-user-token': 'your session expired. please sign in again',

  // The first two are in POPUP_UNAVAILABLE_CODES (lib/inAppBrowser), so /login and
  // /register show inline remediation and these strings serve other callers only.
  // `auth/web-storage-unsupported` is deliberately excluded from that set — the
  // inline notice points at an email fallback needing the same blocked storage.
  'auth/popup-blocked': 'this browser blocked the sign-in window. open owlette.app in your browser, or sign in with your email',
  'auth/operation-not-supported-in-this-environment': 'Google sign-in is not available in this browser. open owlette.app in your browser, or sign in with your email',
  'auth/web-storage-unsupported': 'this browser is blocking the storage sign-in needs. try another browser, or sign in with your email',

  [SIGNUP_CHALLENGE_FAILED]: 'verification failed. please complete the verification challenge and try again',

  'permission-denied': 'you do not have permission to perform this action',
  'not-found': 'the requested item could not be found',
  'already-exists': 'this item already exists',
  'resource-exhausted': 'service is temporarily unavailable. please try again later',
  'failed-precondition': 'operation cannot be performed in the current state',
  'aborted': 'operation was cancelled. please try again',
  'out-of-range': 'invalid value provided',
  'unimplemented': 'this feature is not yet available',
  'internal': 'an internal error occurred. please try again',
  'unavailable': 'service is temporarily unavailable. please try again later',
  'data-loss': 'data may have been lost. please contact support',
  'unauthenticated': 'you must be logged in to perform this action',

  'auth/network-request-failed': 'network error. please check your connection and try again',
  'timeout': 'request timed out. please try again',
};

// what a browser's fetch says when the request never reached the server: chrome and
// edge, firefox, safari. exact strings, so an app message that starts the same is kept.
const NETWORK_FAILURE_TEXTS = new Set([
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed',
]);

export const NETWORK_ERROR_MESSAGE = "can't reach the server. check your connection and try again.";

/** The app's copy in place of a browser's network-failure text; anything else is returned as is. */
export const networkErrorCopy = <T>(text: T): T | string =>
  typeof text === 'string' && NETWORK_FAILURE_TEXTS.has(text) ? NETWORK_ERROR_MESSAGE : text;

/** Full detail in development, generic user-facing strings in production. */
export const sanitizeError = (error: unknown): string => {
  const isDevelopment = process.env.NODE_ENV === 'development';

  if (isDevelopment) {
    console.error('[Error Handler - DEV]', error);
  }

  if (!error) {
    return 'an unknown error occurred';
  }

  if (typeof error === 'object' && error !== null) {
    const firebaseError = error as FirebaseError;

    if (firebaseError.code && FIREBASE_ERROR_MESSAGES[firebaseError.code]) {
      return FIREBASE_ERROR_MESSAGES[firebaseError.code];
    }

    if (isDevelopment && firebaseError.message) {
      return firebaseError.message;
    }
  }

  if (typeof error === 'string') {
    // raw strings may carry internal detail
    if (!isDevelopment) {
      return 'an error occurred. please try again';
    }
    return error;
  }

  if (error instanceof Error) {
    if (isDevelopment) {
      return error.message;
    }

    if (error.message.toLowerCase().includes('network') ||
        error.message.toLowerCase().includes('fetch')) {
      return 'network error. please check your connection';
    }
  }

  return isDevelopment
    ? `unknown error: ${JSON.stringify(error)}`
    : 'an error occurred. please try again';
};

/**
 * Extra Sentry scope for one report. Motivating case: the raw user-agent — Sentry's
 * parsed browser family collapses every unrecognised iOS webview to one label.
 */
export interface ErrorDetail {
  /** Sentry tags: short, low-cardinality values only. */
  tags?: Record<string, string>;
  /** Larger / higher-cardinality values (user agents, ids, payloads). */
  extra?: Record<string, unknown>;
}

/** Console in development; outside it, Sentry plus a console line, which on a server carries the scrubbed error. */
export const logError = (error: unknown, context?: string, detail?: ErrorDetail): void => {
  const isDevelopment = process.env.NODE_ENV === 'development';

  if (isDevelopment) {
    console.error(`[Error${context ? ` - ${context}` : ''}]`, error, detail?.extra ?? '');
  } else {
    const where = context || 'An error occurred';
    // a server's log is the only copy of the detail when sentry is down or over quota; a browser keeps the short line
    if (typeof window === 'undefined') console.error('[Error]', where, describeErrorForLog(error));
    else console.error('[Error]', where);
    const tags = { ...(context ? { context } : {}), ...(detail?.tags ?? {}) };
    const scope = {
      tags: Object.keys(tags).length > 0 ? tags : undefined,
      extra: detail?.extra,
    };
    if (error instanceof Error) {
      Sentry.captureException(error, scope);
    } else {
      Sentry.captureMessage(String(error), {
        level: 'error',
        ...scope,
      });
    }
  }
};

/** logError + sanitizeError in one call. */
export const handleError = (error: unknown, context?: string): string => {
  logError(error, context);
  return sanitizeError(error);
};
