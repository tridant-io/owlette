/**
 * Tests for errorHandler utility
 *
 * Tests the error sanitization and Firebase error mapping functionality.
 */

import { sanitizeError, handleError, logError } from '@/lib/errorHandler';

describe('errorHandler', () => {
  // Capture console output for testing
  let consoleErrorSpy: jest.SpyInstance;
  let consoleLogSpy: jest.SpyInstance;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
    consoleLogSpy = jest.spyOn(console, 'log').mockImplementation();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleLogSpy.mockRestore();
  });

  describe('sanitizeError', () => {
    // production runs email enumeration protection: a wrong password and an unknown address
    // both come back as auth/invalid-credential (INVALID_LOGIN_CREDENTIALS); the emulator
    // still answers wrong-password and user-not-found. all three must read the same, so the
    // copy never says whether the address has an account.
    it.each(['auth/invalid-credential', 'auth/wrong-password', 'auth/user-not-found'])(
      'says the same for %s, never which half was wrong',
      (code) => {
        expect(sanitizeError({ code, message: `Firebase: Error (${code}).` })).toBe('invalid email or password');
      },
    );

    it('says to wait on auth/too-many-requests', () => {
      const error = { code: 'auth/too-many-requests', message: 'Firebase: Error (auth/too-many-requests).' };
      expect(sanitizeError(error)).toBe('too many failed attempts. please try again later');
    });

    it('should return user-friendly message for Firebase auth/email-already-in-use error', () => {
      const error = { code: 'auth/email-already-in-use', message: 'Firebase: Error (auth/email-already-in-use).' };
      const result = sanitizeError(error);
      expect(result).toBe('an account with this email already exists');
    });

    it('should return user-friendly message for Firebase auth/weak-password error', () => {
      const error = { code: 'auth/weak-password', message: 'Firebase: Error (auth/weak-password).' };
      const result = sanitizeError(error);
      expect(result).toBe('password is too weak. please choose a stronger password');
    });

    it('should return user-friendly message for Firebase auth/invalid-email error', () => {
      const error = { code: 'auth/invalid-email', message: 'Firebase: Error (auth/invalid-email).' };
      const result = sanitizeError(error);
      expect(result).toBe('please enter a valid email address');
    });

    it('should return user-friendly message for Firebase auth/network-request-failed error', () => {
      const error = { code: 'auth/network-request-failed', message: 'Firebase: Error (auth/network-request-failed).' };
      const result = sanitizeError(error);
      expect(result).toBe('network error. please check your connection and try again');
    });

    // The Firebase SDK signs the user out itself before surfacing these, so the
    // message has to tell the user their session ended rather than blame the
    // operation they were performing.
    it('should return a session-expired message for Firebase auth/user-token-expired error', () => {
      const error = { code: 'auth/user-token-expired', message: 'Firebase: Error (auth/user-token-expired).' };
      const result = sanitizeError(error);
      expect(result).toBe('your session expired. please sign in again');
    });

    it('should return a session-expired message for Firebase auth/invalid-user-token error', () => {
      const error = { code: 'auth/invalid-user-token', message: 'Firebase: Error (auth/invalid-user-token).' };
      const result = sanitizeError(error);
      expect(result).toBe('your session expired. please sign in again');
    });

    it('should return user-friendly message for Firebase permission-denied error', () => {
      const error = { code: 'permission-denied', message: 'Missing or insufficient permissions.' };
      const result = sanitizeError(error);
      expect(result).toBe('you do not have permission to perform this action');
    });

    it('should return user-friendly message for Firebase not-found error', () => {
      const error = { code: 'not-found', message: 'Document not found.' };
      const result = sanitizeError(error);
      expect(result).toBe('the requested item could not be found');
    });

    it('should return error message for unknown Firebase error codes', () => {
      const error = { code: 'auth/unknown-error', message: 'Unknown error occurred.' };
      const result = sanitizeError(error);
      expect(result).toBe('an error occurred. please try again');
    });

    it('should return error message for plain Error objects', () => {
      const error = new Error('Something went wrong');
      const result = sanitizeError(error);
      expect(result).toBe('an error occurred. please try again');
    });

    it('should return default message for string errors', () => {
      const error = 'Simple error string';
      const result = sanitizeError(error);
      expect(result).toBe('an error occurred. please try again');
    });

    it('should return default message for unknown error types', () => {
      const error = { foo: 'bar' };
      const result = sanitizeError(error);
      expect(result).toBe('an error occurred. please try again');
    });

    it('should return default message for null/undefined', () => {
      expect(sanitizeError(null)).toBe('an unknown error occurred');
      expect(sanitizeError(undefined)).toBe('an unknown error occurred');
    });
  });

  describe('logError', () => {
    it('should log error to console', () => {
      const error = new Error('Test error');
      logError(error);
      expect(consoleErrorSpy).toHaveBeenCalledWith('[Error]', 'An error occurred');
    });

    it('should log error with context', () => {
      const error = new Error('Test error');
      const context = 'User login';
      logError(error, context);
      expect(consoleErrorSpy).toHaveBeenCalledWith('[Error]', context);
    });
  });

  describe('handleError', () => {
    it('should sanitize and log error', () => {
      const error = { code: 'auth/user-not-found', message: 'Firebase: Error (auth/user-not-found).' };
      const result = handleError(error);

      expect(result).toBe('invalid email or password');
      expect(consoleErrorSpy).toHaveBeenCalledWith('[Error]', 'An error occurred');
    });

    it('should sanitize and log error with context', () => {
      const error = { code: 'auth/wrong-password', message: 'Firebase: Error (auth/wrong-password).' };
      const context = 'Sign in attempt';
      const result = handleError(error, context);

      expect(result).toBe('invalid email or password');
      expect(consoleErrorSpy).toHaveBeenCalledWith('[Error]', context);
    });
  });
});
