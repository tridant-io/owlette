'use client';

import { createContext, useContext, useEffect, useState, useMemo, useCallback, useRef } from 'react';
import {
  User,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut,
  onAuthStateChanged,
  GoogleAuthProvider,
  getAdditionalUserInfo,
  signInWithPopup,
  updateProfile,
  updatePassword as firebaseUpdatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  deleteUser,
} from 'firebase/auth';
import { doc, setDoc, onSnapshot } from 'firebase/firestore';
import { auth, db, storage } from '@/lib/firebase';
import { handleError, logError, SIGNUP_CHALLENGE_FAILED } from '@/lib/errorHandler';
import { inAppDiagnostics, isPopupUnavailableError } from '@/lib/inAppBrowser';
import { getBrowserTimezone } from '@/lib/timeUtils';
import { parseAlertDelivery, type AlertDelivery } from '@/lib/alerts/delivery';
import { THEMES, type ThemeChoice } from '@/lib/theme';
import { toast } from '@/lib/toast';
import * as Sentry from '@sentry/nextjs';
// Type-only: mfaFactors.server.ts is Admin-SDK code that must never reach the
// client bundle; `import type` is erased at compile time.
import type { MfaFactorInventory } from '@/lib/mfaFactors.server';
// `users/{uid}.mfaFactors` is written only by `lib/mfaFactors.server.ts`; the
// shared parser reads it the way every second-factor screen does.
import { mfaFactorsFromUserDoc } from '@/lib/secondFactors';
import { useSiteMemberships, unionMembership, type SiteRole } from '@/hooks/useFirestore';
import { isMemberRole } from '@/lib/capabilities';
import { scopeCovers } from '@/lib/machineAccess';
import { effectiveSwoopMode, type SwoopMode } from '@/lib/swoopMode';
import { emitMembershipFallback, emitMembershipListenerError } from '@/lib/membershipMetrics';

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Codes meaning the credential is gone, not that the operation failed. The SDK
// signs out before surfacing these (`_logoutIfInvalidated`), so the auth
// listener owns the message — a per-operation toast would blame the wrong thing
// ("Photo Update Failed") and the Sentry report would be noise.
const SESSION_ENDED_CODES = new Set(['auth/user-token-expired', 'auth/invalid-user-token']);

function isSessionEndedError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code !== undefined && SESSION_ENDED_CODES.has(code);
}

// Not JSON.stringify: Firestore does not guarantee key order, so stringify
// equality produces spurious mismatches and reference churn downstream.
function isDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!isDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!isDeepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

/** Last hoot target per site: the site sentinel, one machine id, or a set. */
export type LastMachineSelection = string | string[];

/**
 * Read `users/{uid}.lastMachineIds`. Values gained a list form when a hoot chat
 * could target a SET of machines, so old entries (a single id or the site
 * sentinel) and new ones coexist and both have to survive a round trip.
 *
 * Sanitized rather than trusted: this value picks the machines a turn dispatches
 * to, and an entry that isn't a string or a non-empty list of strings is dropped
 * instead of being carried into a selection. (The empty list is never a valid
 * target — see `lib/hoot/target.ts`.)
 */
function readLastMachineIds(raw: unknown): Record<string, LastMachineSelection> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const parsed: Record<string, LastMachineSelection> = {};
  for (const [siteId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      parsed[siteId] = value;
    } else if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((id) => typeof id === 'string')
    ) {
      parsed[siteId] = value as string[];
    }
  }
  return parsed;
}

// Local literal, not an import of `EMPTY_MFA_FACTORS`: importing that VALUE
// from a `.server` module would drag the Admin SDK into the client bundle.
// Frozen because it is shared by the default context value and initial state.
const NO_MFA_FACTORS: MfaFactorInventory = Object.freeze({ totp: false, passkeys: 0 });

// The projection before access has resolved: no site list yet, and nothing to
// count as a fallback. One shared instance so `fallbacks` keeps its identity
// across renders and the fallback-metric effect doesn't re-run on it.
const UNRESOLVED_MEMBERSHIP: { sites: undefined; fallbacks: readonly string[] } = Object.freeze({
  sites: undefined,
  fallbacks: Object.freeze([]),
});

/**
 * How long the auth listener waits for the session cookie before it lets the app go on,
 * as it already does when the request fails. On a protected page that refuses nothing:
 * the proxy served the page only after accepting this browser's cookie, and this request
 * refreshes it. Aborted, not left running, so a late answer can't set a cookie after a
 * sign-out.
 */
export const SESSION_REQUEST_TIMEOUT_MS = 10_000;
/**
 * The pause before the session request is sent again after one that didn't settle, doubled
 * after each to SESSION_RETRY_MAX_MS, so a long outage doesn't have every open tab asking
 * every few seconds.
 */
export const SESSION_RETRY_MS = 5_000;
export const SESSION_RETRY_MAX_MS = 60_000;

/**
 * True once the server has settled it: made the session, or refused it (a 4xx), which asking
 * again won't change. False when it never answered (the timeout, a network failure) or
 * failed (a 5xx, or the rate limit's 429): those are worth sending again. `signal` ends it early.
 */
const createSessionCookie = async (userId: string, idToken: string, signal: AbortSignal): Promise<boolean> => {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timeout = setTimeout(stop, SESSION_REQUEST_TIMEOUT_MS);
  signal.addEventListener('abort', stop);
  try {
    const response = await fetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, idToken }),
      signal: controller.signal,
    });

    if (!response.ok) {
      console.error('[Session] Failed to create session:', await response.text());
    }
    return response.status < 500 && response.status !== 429;
  } catch (error) {
    console.error('[Session] Failed to create session:', error);
    return false;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
  }
};

/** Resolves after `ms`, or as soon as `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });

/** False when the server did not confirm it ended the session; the browser's cookie is gone either way. */
const destroySessionCookie = async (): Promise<boolean> => {
  try {
    const response = await fetch('/api/auth/session', {
      method: 'DELETE',
    });

    if (!response.ok) {
      console.error('[Session] Failed to destroy session:', await response.text());
    }
    return response.ok;
  } catch (error) {
    console.error('[Session] Failed to destroy session:', error);
    return false;
  }
};

const bootstrapUserDocument = async (
  user: User,
  displayName: string,
  /**
   * Turnstile token from the register form. Omitted on the auth-state listener
   * path, where the server skips the challenge only for a Google-only account:
   * a password account's retry is refused.
   */
  turnstileToken?: string
): Promise<{ alreadyExists: boolean }> => {
  const idToken = await user.getIdToken();
  const response = await fetch('/api/users/bootstrap', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({
      email: user.email,
      displayName,
      timezone: getBrowserTimezone(),
      ...(turnstileToken ? { 'cf-turnstile-response': turnstileToken } : {}),
    }),
  });

  if (!response.ok) {
    const error = new Error(await response.text());
    // bootstrap's one 403 is its bot check refusing; the code gives it its own copy
    throw response.status === 403 ? Object.assign(error, { code: SIGNUP_CHALLENGE_FAILED }) : error;
  }

  return response.json() as Promise<{ alreadyExists: boolean }>;
};

/**
 * Should the auth-state listener run its own bootstrap for a user whose doc is
 * missing? Not while signUp's is still in flight: that call carries the register
 * form's Turnstile token and this path has none, so racing it spent a rejected
 * challenge on every email/password signup. Waiting also preserves the reason
 * this path exists — a signUp bootstrap that genuinely FAILED still falls
 * through to the recovery attempt. Exported so it's testable without
 * AuthProvider.
 */
export async function shouldListenerBootstrap(
  pendingSignUpBootstrap: Promise<unknown> | null
): Promise<boolean> {
  if (!pendingSignUpBootstrap) return true;
  try {
    await pendingSignUpBootstrap;
    return false;
  } catch {
    return true;
  }
}

export type UserRole = 'member' | 'admin' | 'superadmin';

/** Platform-wide superadmin? Exported so it's testable without AuthProvider. */
export function computeIsSuperadmin(role: UserRole | null): boolean {
  return role === 'superadmin';
}

/**
 * Site-admin for `siteId`? Superadmins pass for every site; everyone else needs
 * an `owner` or `admin` role on that specific site.
 *
 * The global role no longer participates beyond superadmin: a global `admin` is
 * worth nothing on a site it holds no membership for, which is the whole point of
 * per-site roles. Owners rank above admins and satisfy this too.
 *
 * whole site only: a row with a machine scope holds nothing site-wide, whatever
 * its role (ADR 0016), so a scoped admin is not a site admin here.
 *
 * Exported so it's testable without AuthProvider.
 */
export function computeIsSiteAdmin(
  role: UserRole | null,
  roleMap: Map<string, SiteRole>,
  siteId: string,
  scopeMap: Map<string, readonly string[]>
): boolean {
  if (role === 'superadmin') return true;
  // A null global role means the user document has not resolved — pre-auth, doc
  // missing, or the listener errored. Membership alone must not grant off a
  // half-loaded session, so this stays fail-closed exactly as it was before the
  // role map replaced `sites[]`.
  if (role === null) return false;
  const siteRole = roleMap.get(siteId);
  return (siteRole === 'owner' || siteRole === 'admin') && !scopeMap.has(siteId);
}

/**
 * Owner of `siteId`? The only capability owners hold that admins do not is
 * SITE_DELETE, so this exists to gate that one control on the same standing the
 * server checks.
 *
 * Reads the role map, never `sites/{siteId}.owner` — the legacy field is
 * stripped in wave 6.1 and a control gated on it would silently stop rendering.
 *
 * owners are never scoped, so an owner row with a machine scope is malformed and
 * reads as scoped, the way the server reads it: not the owner here.
 *
 * Exported so it's testable without AuthProvider.
 */
export function computeIsSiteOwner(
  role: UserRole | null,
  roleMap: Map<string, SiteRole>,
  siteId: string,
  scopeMap: Map<string, readonly string[]>
): boolean {
  if (role === 'superadmin') return true;
  if (role === null) return false;
  return roleMap.get(siteId) === 'owner' && !scopeMap.has(siteId);
}

/**
 * Does this user administer ANY site? The entry predicate for the admin panel's
 * site-scoped half (members, tokens, schedules, alerts, webhooks).
 *
 * It replaces `role === 'admin'`, which since wave 5.1 grants nothing: a global
 * admin with no membership could still open those pages, see an empty site list
 * on every one, and have each write refused. The panel now admits exactly the
 * users the server will actually let act.
 *
 * Superadmins pass without a membership, as everywhere else.
 *
 * only a whole-site owner or admin row counts: those pages are site-wide, and a
 * scoped admin would find every one refused.
 *
 * Exported so it's testable without AuthProvider.
 */
export function computeAdministersAnySite(
  role: UserRole | null,
  roleMap: Map<string, SiteRole>,
  scopeMap: Map<string, readonly string[]>
): boolean {
  if (role === 'superadmin') return true;
  if (role === null) return false;
  for (const [siteId, siteRole] of roleMap) {
    if ((siteRole === 'owner' || siteRole === 'admin') && !scopeMap.has(siteId)) return true;
  }
  return false;
}

/**
 * the machines the caller reaches on `siteId`, or null for the whole site. a
 * superadmin holds no member rows and reaches every machine.
 *
 * exported so it's testable without AuthProvider.
 */
export function computeMachineScope(
  role: UserRole | null,
  scopeMap: Map<string, readonly string[]>,
  siteId: string
): readonly string[] | null {
  if (role === 'superadmin') return null;
  return scopeMap.get(siteId) ?? null;
}

/**
 * owner or admin of `siteId` whose access covers `machineId`, or a superadmin.
 * a scoped admin passes on their own machines only.
 *
 * exported so it's testable without AuthProvider.
 */
export function computeIsMachineAdmin(
  role: UserRole | null,
  roleMap: Map<string, SiteRole>,
  scopeMap: Map<string, readonly string[]>,
  siteId: string,
  machineId: string
): boolean {
  if (role === 'superadmin') return true;
  // unresolved session: fail closed, as computeIsSiteAdmin does
  if (role === null) return false;
  const siteRole = roleMap.get(siteId);
  return (
    (siteRole === 'owner' || siteRole === 'admin') &&
    scopeCovers(scopeMap.get(siteId) ?? null, machineId)
  );
}

/**
 * the caller's role on `siteId` as its row says, scoped or not, or null with no
 * row. for labels only: it is never a gate, because a scoped admin's row still
 * says admin.
 *
 * exported so it's testable without AuthProvider.
 */
export function computeSiteRole(
  roleMap: Map<string, SiteRole>,
  siteId: string
): SiteRole | null {
  return roleMap.get(siteId) ?? null;
}

/**
 * whether the caller holds a member row on `siteId`, scoped or not. a superadmin
 * reaches every site without one, and a site's screens are for its members
 * (adr 0021): the gate for showing them. the server still decides.
 *
 * exported so it's testable without AuthProvider.
 */
export function computeIsSiteMember(roleMap: Map<string, SiteRole>, siteId: string): boolean {
  return isMemberRole(roleMap.get(siteId));
}

/**
 * the caller's effective swoop mode on `siteId`, given the site's
 * `membersMayWatch`. a superadmin controls where they hold a member row and has
 * none elsewhere, since a site's screens are for its members (adr 0021); no row,
 * or an unresolved session, is none.
 *
 * exported so it's testable without AuthProvider.
 */
export function computeSwoopMode(
  role: UserRole | null,
  roleMap: Map<string, SiteRole>,
  swoopMap: Map<string, SwoopMode>,
  siteId: string,
  membersMayWatch: boolean
): SwoopMode {
  if (role === 'superadmin') return isMemberRole(roleMap.get(siteId)) ? 'control' : 'none';
  if (role === null) return 'none';
  const siteRole = roleMap.get(siteId);
  if (siteRole === undefined) return 'none';
  return effectiveSwoopMode(siteRole, swoopMap.get(siteId) ?? null, membersMayWatch);
}

export interface UserPreferences {
  temperatureUnit: 'C' | 'F'; // Default: 'C'
  timezone: string; // IANA timezone (e.g. 'America/New_York'). Default: browser-detected. Used as the display reference frame when timeDisplayMode === 'user'.
  timeFormat: '12h' | '24h'; // Time display format. Default: '12h'
  /** Reference frame for absolute timestamps on the dashboard. 'user' = the
   * `timezone` above; 'machine' = each machine's own tz (default, best for
   * distributed kiosks); 'site' = the site's configured tz. Schedule editors
   * ignore this — always machine-local with an explicit chip label. */
  timeDisplayMode: 'user' | 'machine' | 'site';
  healthAlerts: boolean; // Receive email alerts when machines go offline. Default: true
  processAlerts: boolean; // Receive email alerts when processes crash or fail to start. Default: true
  thresholdAlerts: boolean; // Receive email alerts when health metrics exceed thresholds. Default: true
  cortexAlerts: boolean; // Receive email alerts when Cortex AI escalates unresolved issues. Default: true
  displayAlerts: boolean; // Receive email alerts when display layout / topology events fire (drift, monitor removed, apply failed, auto-revert, etc). Default: true
  talonAlerts: boolean; // Receive email alerts when a talon (automation) fires or fails. Default: true
  apiKeyAlerts: boolean; // Receive email notices before one of your api keys expires (14 / 3 / 0 days out). Default: true
  /** How the alert emails above arrive: each as it happens, or one digest an hour, a day (08:00 in `timezone`) or a week. Default: 'daily'. Talon and api key emails are always immediate. */
  alertDelivery: AlertDelivery;
  displayAlertsBannerDismissed: boolean; // [B4.3] One-shot dismissal of the "new: display alerts" banner on /admin/alerts. Default: false (banner shows). The banner also auto-hides after 30 days from feature launch regardless of dismissal state.
  mutedMachines: string[]; // Machine IDs to suppress all alerts for. Default: []
  alertCcEmails: string[]; // Additional CC recipients for alert emails. Default: []
  statsExpanded: boolean; // Whether stats section is expanded in card view. Default: false
  processesExpanded: boolean; // Whether process list is expanded in card view. Default: false
  displaysExpanded?: boolean; // Whether displays section is expanded in card view. Default: false
  /** machineId → namespaced tab ids ('metric:cpu', 'nic:Ethernet 2', 'gpu:0').
   * Unknown namespaces are ignored on read, so new entity types need no migration. */
  graphTabs?: Record<string, string[]>;
  /** Open MetricsDetailPanel + the metric that opened it; null when closed.
   * Persisted so the panel reappears after reload. */
  activeGraphPanel?: { machineId: string; metric: string } | null;
  /** MetricsDetailPanel range, global not per-machine: '1h'|'1d'|'1w'|'1m'|'1y'|'all'. Default '1h'. */
  graphTimeRange?: '1h' | '1d' | '1w' | '1m' | '1y' | 'all';
  /** appearance, synced across devices. undefined = never chosen, so the
   * browser's own (localStorage, else the os) stands. applied by ThemePreferenceSync. */
  theme?: ThemeChoice;
}

/**
 * Outcome of a Google sign-in. One popup does both signup and signin, so
 * without `isNewUser` (from `getAdditionalUserInfo`) /register claimed "account
 * created with Google!" for returning users. A small domain object rather than
 * the raw `UserCredential` to keep the Firebase type out of pages.
 */
export interface GoogleSignInResult {
  isNewUser: boolean;
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  /**
   * The signed-in user's session request went unanswered or failed, and is being sent
   * again. A browser that has just signed in holds no session cookie until one succeeds,
   * so the proxy turns its protected pages back to /login.
   */
  sessionRetrying: boolean;
  /** User's role from Firestore; null until the user doc loads (pre-auth, missing doc, or listener error). */
  role: UserRole | null;
  /** role === 'superadmin'. Installer uploads, role management, cross-site admining. */
  isSuperadmin: boolean;
  /**
   * whole-site owner or admin (or superadmin): gates site-wide surfaces such as
   * site settings, members, the admin panel, remove machine, revoke token and
   * clear logs; false for a scoped row.
   */
  isSiteAdmin: (siteId: string) => boolean;
  /** Administers at least one site — the admin panel's site-scoped entry gate. */
  administersAnySite: boolean;
  /** Owner of this site. Gates SITE_DELETE, the one owner-only capability. */
  isSiteOwner: (siteId: string) => boolean;
  /** the machines the caller reaches on `siteId`. null = whole site. */
  machineScope: (siteId: string) => readonly string[] | null;
  /**
   * owner or admin whose access covers the machine, or a superadmin: gates
   * commands, process config and displays on that machine. swoop is not here:
   * the server decides it from the role, the swoop mode and the scope.
   */
  isMachineAdmin: (siteId: string, machineId: string) => boolean;
  /** the role map's value for `siteId`, scoped or not. for labels only, never a gate. */
  siteRole: (siteId: string) => SiteRole | null;
  /** holds a member row on `siteId`: a superadmin without one sees none of its screens. */
  isSiteMember: (siteId: string) => boolean;
  /**
   * the caller's effective swoop mode on `siteId`; `membersMayWatch` comes from
   * the site's swoop settings. the dashboard offers no swoop at none, and the
   * server still decides.
   */
  swoopMode: (siteId: string, membersMayWatch: boolean) => SwoopMode;
  /**
   * Sites the user has access to, or `undefined` until access has RESOLVED: the
   * user doc (role, legacy `sites[]`, `lastSiteId`) and the membership listener
   * have both delivered for the signed-in uid. Before that the projection is a
   * half-read — membership rows can land while `role` is still null, so a
   * superadmin looks like a member of a few sites — and anything that picks a
   * default site from it picks the wrong one. `useSites` waits on `undefined`.
   */
  userSites: string[] | undefined;
  lastSiteId: string | null; // Last active site (synced to Firestore)
  lastMachineIds: Record<string, LastMachineSelection>; // Last hoot target per site (synced to Firestore)
  requiresMfaSetup: boolean; // Whether user needs to complete 2FA setup
  /** Second factors, mirrored live from the user doc. `totp || passkeys > 0` === `mfaEnrolled`. */
  mfaFactors: MfaFactorInventory;
  userPreferences: UserPreferences; // User preferences (temperature unit, etc.)
  /**
   * The timezone the account holds, or null. `userPreferences.timezone` falls
   * back to the browser's zone when none is stored; the alert digest's server
   * falls back to UTC, so a control naming the digest's clock reads this.
   */
  storedTimezone: string | null;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, firstName?: string, lastName?: string, turnstileToken?: string) => Promise<void>;
  signInWithGoogle: () => Promise<GoogleSignInResult>;
  signOut: () => Promise<void>;
  updateUserProfile: (firstName: string, lastName: string) => Promise<void>;
  updateUserPhoto: (photoBlob: Blob | null) => Promise<void>;
  updatePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  /** Resolves even for unknown addresses (enumeration protection) — callers must show a generic confirmation. */
  sendPasswordReset: (email: string, turnstileToken?: string) => Promise<void>;
  updateUserPreferences: (preferences: Partial<UserPreferences>, options?: { silent?: boolean }) => Promise<void>;
  updateLastSite: (siteId: string) => void;
  updateLastMachine: (siteId: string, selection: LastMachineSelection) => void;
  deleteAccount: (password: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  sessionRetrying: false,
  role: null,
  isSuperadmin: false,
  isSiteAdmin: () => false,
  administersAnySite: false,
  isSiteOwner: () => false,
  machineScope: () => null,
  isMachineAdmin: () => false,
  siteRole: () => null,
  isSiteMember: () => false,
  swoopMode: () => 'none',
  userSites: [],
  lastSiteId: null,
  lastMachineIds: {},
  requiresMfaSetup: false,
  mfaFactors: NO_MFA_FACTORS,
  storedTimezone: null,
  userPreferences: { temperatureUnit: 'C', timezone: 'UTC', timeFormat: '12h', timeDisplayMode: 'machine', healthAlerts: true, processAlerts: true, thresholdAlerts: true, cortexAlerts: true, displayAlerts: true, talonAlerts: true, apiKeyAlerts: true, alertDelivery: 'daily', displayAlertsBannerDismissed: false, mutedMachines: [], alertCcEmails: [], statsExpanded: true, processesExpanded: true },
  signIn: async () => {},
  signUp: async () => {},
  signInWithGoogle: async () => ({ isNewUser: false }),
  signOut: async () => {},
  updateUserProfile: async () => {},
  updateUserPhoto: async () => {},
  updatePassword: async () => {},
  sendPasswordReset: async () => {},
  updateUserPreferences: async () => {},
  updateLastSite: () => {},
  updateLastMachine: () => {},
  deleteAccount: async () => {},
});

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionRetrying, setSessionRetrying] = useState(false);
  const [role, setRole] = useState<UserRole | null>(null);
  // The LEGACY `users/{uid}.sites[]` array. No longer the source of site access —
  // it is unioned with membership below for one release, and the gap between the
  // two is what `membership_fallback` counts. Deleted in wave 6.1.
  const [legacySites, setLegacySites] = useState<string[]>([]);
  const [requiresMfaSetup, setRequiresMfaSetup] = useState(false);
  const [mfaFactors, setMfaFactors] = useState<MfaFactorInventory>(NO_MFA_FACTORS);
  const [storedTimezone, setStoredTimezone] = useState<string | null>(null);
  const [userPreferences, setUserPreferences] = useState<UserPreferences>({ temperatureUnit: 'C', timezone: getBrowserTimezone(), timeFormat: '12h', timeDisplayMode: 'machine', healthAlerts: true, processAlerts: true, thresholdAlerts: true, cortexAlerts: true, displayAlerts: true, talonAlerts: true, apiKeyAlerts: true, alertDelivery: 'daily', displayAlertsBannerDismissed: false, mutedMachines: [], alertCcEmails: [], statsExpanded: true, processesExpanded: true });
  // Ref mirror so updateUserPreferences reads current prefs without listing
  // them in its deps — that caused stale closures to clobber rapid stacked
  // updates (cell-click + sparkline-toggle).
  const userPreferencesRef = useRef(userPreferences);
  useEffect(() => { userPreferencesRef.current = userPreferences; }, [userPreferences]);
  // Deliberate = from `signOut` or account deletion; anything else means the
  // credential was revoked underneath us and the listener owes an explanation
  // (the SDK signs out from inside whichever call happened to notice).
  const intentionalSignOutRef = useRef(false);
  // `onAuthStateChanged` fires null on first load too, so an involuntary
  // sign-out only counts for a session that was actually signed in.
  const hadUserRef = useRef(false);
  // signUp's in-flight bootstrap, held so the doc listener can wait on it
  // instead of racing a second, tokenless one — see shouldListenerBootstrap.
  const signUpBootstrapRef = useRef<Promise<{ alreadyExists: boolean }> | null>(null);
  const [lastSiteId, setLastSiteId] = useState<string | null>(null);
  const [lastMachineIds, setLastMachineIds] = useState<Record<string, LastMachineSelection>>({});
  // The uid whose user doc the listener has settled — delivered, or failed for
  // good. Not `!loading`: a sign-in without a reload never re-arms `loading`, so
  // it would read "resolved" before the new user's doc has arrived.
  const [userDocUid, setUserDocUid] = useState<string | null>(null);

  const sendUserCreatedNotification = async (
    email: string,
    displayName: string,
    authMethod: 'email' | 'google'
  ) => {
    try {
      let idToken: string | null = null;
      if (auth?.currentUser) {
        try {
          idToken = await auth.currentUser.getIdToken();
        } catch (tokenError) {
          console.warn('Failed to get ID token for notification:', tokenError);
        }
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };

      if (idToken) {
        headers.Authorization = `Bearer ${idToken}`;
      }

      const response = await fetch('/api/webhooks/user-created', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email,
          displayName,
          authMethod,
          createdAt: new Date().toISOString(),
        }),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({ status: response.status }));
        console.error('Failed to send user creation notification:', error);
      }
    } catch (error) {
      // Notification failure must not fail user creation.
      console.error('Error sending user creation notification:', error);
    }
  };

  useEffect(() => {
    if (!auth || !db) {
      setLoading(false);
      return;
    }

    let userDocUnsubscribe: (() => void) | null = null;
    // the session requests for the user the listener last saw; they end with that user
    let sessionRun: AbortController | null = null;

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setUser(user);

      if (user) {
        Sentry.setUser({ id: user.uid, email: user.email || undefined });
      } else {
        Sentry.setUser(null);
      }

      if (userDocUnsubscribe) {
        userDocUnsubscribe();
        userDocUnsubscribe = null;
      }

      sessionRun?.abort();
      sessionRun = null;
      setSessionRetrying(false);

      if (user) {
        hadUserRef.current = true;
        const run = new AbortController();
        sessionRun = run;
        // Mint the HTTPOnly session cookie.
        const mintSession = async (): Promise<boolean> => {
          try {
            return await createSessionCookie(user.uid, await user.getIdToken(), run.signal);
          } catch (error) {
            console.error('[Session] Failed to get ID token:', error);
            return false;
          }
        };

        const settled = await mintSession();
        // a sign-in, a sign-out or an unmount took over while it waited
        if (run.signal.aborted) return;
        if (!settled) {
          setSessionRetrying(true);
          // sent again in the background, so the app goes on to the user document meanwhile
          void (async () => {
            let wait = SESSION_RETRY_MS;
            do {
              await pause(wait, run.signal);
              wait = Math.min(wait * 2, SESSION_RETRY_MAX_MS);
            } while (!run.signal.aborted && !(await mintSession()));
            if (!run.signal.aborted) setSessionRetrying(false);
          })();
        }

        if (db) {
          const userDocRef = doc(db, 'users', user.uid);

          userDocUnsubscribe = onSnapshot(
            userDocRef,
            async (docSnap) => {
              if (docSnap.exists()) {
                const userData = docSnap.data();
                const rawRole = userData.role;
                // `'user'` maps onto the same tier as `'member'`. Wave 5.2 rewrites
                // every non-superadmin global role to `'user'`, and a parser that
                // returned null for it would strip a live session's role mid-flight
                // — every site-admin control vanishing from an open tab with no
                // reload. Accept both spellings before that migration runs, not after.
                const newRole: UserRole | null =
                  rawRole === 'superadmin' || rawRole === 'admin'
                    ? rawRole
                    : rawRole === 'member' || rawRole === 'user'
                      ? 'member'
                      : null;
                const newSites: string[] = userData.sites || [];
                const newRequiresMfa = userData.requiresMfaSetup || false;
                const newMfaFactors = mfaFactorsFromUserDoc(userData);
                const newLastSiteId = userData.lastSiteId || null;
                const newLastMachineIds = readLastMachineIds(userData.lastMachineIds);

                // Identity-preserving setters: avoid re-renders on equal values.
                setRole(prev => prev === newRole ? prev : newRole);
                setLegacySites(prev => arraysEqual(prev, newSites) ? prev : newSites);
                setRequiresMfaSetup(prev => prev === newRequiresMfa ? prev : newRequiresMfa);
                setMfaFactors(prev =>
                  prev.totp === newMfaFactors.totp &&
                  prev.passkeys === newMfaFactors.passkeys &&
                  prev.backupCodes === newMfaFactors.backupCodes
                    ? prev
                    : newMfaFactors
                );
                setLastSiteId(prev => prev === newLastSiteId ? prev : newLastSiteId);
                // Deep, not shallow: a per-site value can be a LIST now, and a
                // shallow compare sees two equal lists as a change on every
                // snapshot — churning the context value for the whole app.
                setLastMachineIds(prev => isDeepEqual(prev, newLastMachineIds) ? prev : newLastMachineIds);

                const preferences = userData.preferences || {};
                setStoredTimezone(typeof preferences.timezone === 'string' && preferences.timezone ? preferences.timezone : null);
                // Unknown/missing timeDisplayMode falls back to 'machine'.
                const rawTdm = preferences.timeDisplayMode;
                const timeDisplayMode: 'user' | 'machine' | 'site' =
                  rawTdm === 'user' || rawTdm === 'site' ? rawTdm : 'machine';
                const newPrefs: UserPreferences = {
                  temperatureUnit: preferences.temperatureUnit || 'C',
                  timezone: preferences.timezone || getBrowserTimezone(),
                  timeFormat: preferences.timeFormat || '12h',
                  timeDisplayMode,
                  healthAlerts: preferences.healthAlerts !== false, // Default: true
                  processAlerts: preferences.processAlerts !== false, // Default: true
                  thresholdAlerts: preferences.thresholdAlerts !== false, // Default: true
                  cortexAlerts: preferences.cortexAlerts !== false, // Default: true
                  displayAlerts: preferences.displayAlerts !== false, // Default: true
                  talonAlerts: preferences.talonAlerts !== false, // Default: true
                  apiKeyAlerts: preferences.apiKeyAlerts !== false, // Default: true
                  alertDelivery: parseAlertDelivery(preferences.alertDelivery), // Default: 'daily'
                  displayAlertsBannerDismissed: preferences.displayAlertsBannerDismissed === true, // Default: false (banner shows)
                  mutedMachines: preferences.mutedMachines || [], // Default: []
                  alertCcEmails: preferences.alertCcEmails || [], // Default: []
                  statsExpanded: preferences.statsExpanded ?? true, // Default: expanded
                  processesExpanded: preferences.processesExpanded ?? true, // Default: expanded
                  displaysExpanded: preferences.displaysExpanded ?? true, // Default: expanded
                  graphTabs: preferences.graphTabs || undefined,
                  activeGraphPanel: preferences.activeGraphPanel || null,
                  graphTimeRange: preferences.graphTimeRange || undefined,
                  // an unknown value drops to undefined rather than reach setTheme
                  theme: THEMES.find((t) => t === preferences.theme),
                };
                setUserPreferences(prev => {
                  // Keep prev's reference for unchanged fields — identity churn
                  // re-fires MetricsDetailPanel's reconciliation effect and
                  // reverts unrelated state.
                  const graphTabsEqual = isDeepEqual(prev.graphTabs ?? null, newPrefs.graphTabs ?? null);
                  const activeGraphPanelEqual = isDeepEqual(prev.activeGraphPanel ?? null, newPrefs.activeGraphPanel ?? null);
                  const mutedEqual = arraysEqual(prev.mutedMachines, newPrefs.mutedMachines);
                  const ccEqual = arraysEqual(prev.alertCcEmails, newPrefs.alertCcEmails);

                  // EVERY preference field must be compared here: one left out is
                  // treated as unchanged forever, so a change made in another tab
                  // or device never reaches this one (displayAlerts and the banner
                  // dismissal were both missing).
                  const allEqual =
                    prev.temperatureUnit === newPrefs.temperatureUnit &&
                    prev.timezone === newPrefs.timezone &&
                    prev.timeFormat === newPrefs.timeFormat &&
                    prev.timeDisplayMode === newPrefs.timeDisplayMode &&
                    prev.healthAlerts === newPrefs.healthAlerts &&
                    prev.processAlerts === newPrefs.processAlerts &&
                    prev.thresholdAlerts === newPrefs.thresholdAlerts &&
                    prev.cortexAlerts === newPrefs.cortexAlerts &&
                    prev.displayAlerts === newPrefs.displayAlerts &&
                    prev.talonAlerts === newPrefs.talonAlerts &&
                    prev.apiKeyAlerts === newPrefs.apiKeyAlerts &&
                    prev.alertDelivery === newPrefs.alertDelivery &&
                    prev.displayAlertsBannerDismissed === newPrefs.displayAlertsBannerDismissed &&
                    prev.statsExpanded === newPrefs.statsExpanded &&
                    prev.processesExpanded === newPrefs.processesExpanded &&
                    prev.displaysExpanded === newPrefs.displaysExpanded &&
                    mutedEqual && ccEqual && graphTabsEqual && activeGraphPanelEqual &&
                    prev.graphTimeRange === newPrefs.graphTimeRange &&
                    prev.theme === newPrefs.theme;
                  if (allEqual) return prev;

                  // Something changed: rebuild, keeping refs for unchanged fields.
                  return {
                    ...newPrefs,
                    graphTabs: graphTabsEqual ? prev.graphTabs : newPrefs.graphTabs,
                    activeGraphPanel: activeGraphPanelEqual ? prev.activeGraphPanel : newPrefs.activeGraphPanel,
                    mutedMachines: mutedEqual ? prev.mutedMachines : newPrefs.mutedMachines,
                    alertCcEmails: ccEqual ? prev.alertCcEmails : newPrefs.alertCcEmails,
                  };
                });

                setUserDocUid(user.uid);
                setLoading(false);
              } else {
                if (!(await shouldListenerBootstrap(signUpBootstrapRef.current))) {
                  // signUp's own bootstrap created the doc; leave loading true
                  // and let the listener fire again with it.
                  return;
                }
                console.log('⚠️ User document missing, creating now...');
                try {
                  const displayName = user.displayName || '';
                  const bootstrap = await bootstrapUserDocument(user, displayName);
                  console.log('✅ User document created by listener');

                  if (!bootstrap.alreadyExists) {
                    sendUserCreatedNotification(
                      user.email || '',
                      displayName,
                      'google'
                    );
                  }

                  // Leave loading true — the listener fires again with the new doc.
                } catch (bootstrapError: unknown) {
                  const err = bootstrapError as { message?: string } | null;
                  console.error('listener failed to bootstrap document:', bootstrapError);
                  console.error('Error message:', err?.message);
                  setRole(null);
                  setLegacySites([]);
                  setUserDocUid(user.uid);
                  setLoading(false);
                }
              }
            },
            (error) => {
              console.error('Error listening to user document:', error);
              setRole(null);
              setLegacySites([]);
              setUserDocUid(user.uid);
              setLoading(false);
            }
          );
        } else {
          setRole(null);
          setLegacySites([]);
          setUserDocUid(user.uid);
          setLoading(false);
        }
      } else {
        const involuntary = hadUserRef.current && !intentionalSignOutRef.current;
        hadUserRef.current = false;
        intentionalSignOutRef.current = false;
        destroySessionCookie();
        setRole(null);
        setLegacySites([]);
        setUserDocUid(null);
        setLoading(false);
        if (involuntary) {
          toast.error('session expired', {
            description: 'you were signed out. please sign in again.',
          });
        }
      }
    });

    return () => {
      unsubscribe();
      sessionRun?.abort();
      if (userDocUnsubscribe) {
        userDocUnsubscribe();
      }
    };
  }, []);

  // signIn, signUp and signInWithGoogle report a failure and throw it: /login and
  // /register say it to the user, once. a toast here as well showed every failure twice.
  const signIn = useCallback(async (email: string, password: string) => {
    try {
      if (!auth) {
        throw new Error('Firebase authentication is not configured. Please check your environment variables.');
      }

      await signInWithEmailAndPassword(auth, email, password);
    } catch (error: unknown) {
      logError(error);
      throw error;
    }
  }, []);

  const signUp = useCallback(async (email: string, password: string, firstName?: string, lastName?: string, turnstileToken?: string) => {
    try {
      if (!auth || !db) {
        throw new Error('Firebase authentication is not configured. Please check your environment variables.');
      }

      const userCredential = await createUserWithEmailAndPassword(auth, email, password);

      if (firstName || lastName) {
        const displayName = [firstName, lastName].filter(Boolean).join(' ');
        await updateProfile(userCredential.user, { displayName });
      }

      // Bootstrap the user document server-side immediately. Published on the ref
      // before the first await, because the doc listener is already live and
      // sees the doc missing — and only this call carries the Turnstile token.
      try {
        const displayName = [firstName, lastName].filter(Boolean).join(' ') || '';
        const pending = bootstrapUserDocument(userCredential.user, displayName, turnstileToken);
        signUpBootstrapRef.current = pending;
        const bootstrap = await pending;
        console.log('✅ User document created in Firestore:', userCredential.user.uid);

        if (!bootstrap.alreadyExists) {
          sendUserCreatedNotification(
            userCredential.user.email || '',
            displayName,
            'email'
          );
        }
      } catch (bootstrapError: unknown) {
        // no account without its user doc: the listener's retry carries no turnstile
        // token, so bootstrap refuses it too and the address could neither register
        // again nor sign in. seconds old, so the delete needs no re-auth.
        intentionalSignOutRef.current = true;
        try {
          await deleteUser(userCredential.user);
        } catch (deleteError: unknown) {
          // the account survived, so a later sign-out is not this one
          intentionalSignOutRef.current = false;
          logError(deleteError, 'signup-orphan-cleanup');
        }
        throw bootstrapError;
      } finally {
        signUpBootstrapRef.current = null;
      }
    } catch (error: unknown) {
      // reported under its own context: OWLETTE-WEB-46 is how we learned real users hit it.
      if ((error as { code?: unknown } | null)?.code === 'auth/email-already-in-use') {
        logError(error, 'signup-email-already-in-use');
        throw error;
      }

      logError(error);
      throw error;
    }
  }, []);

  const signInWithGoogle = useCallback(async () => {
    try {
      if (!auth) {
        throw new Error('Firebase authentication is not configured. Please check your environment variables.');
      }

      const provider = new GoogleAuthProvider();
      const credential = await signInWithPopup(auth, provider);
      // `additionalUserInfo` is absent on some replayed credentials; default to
      // returning user — a generic greeting beats claiming a signup that wasn't.
      return { isNewUser: getAdditionalUserInfo(credential)?.isNewUser ?? false };
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code;
      // User dismissed the popup. Not a failure — no toast, no report.
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        throw error;
      }

      // No popup possible — almost always an in-app browser, unrescuable by any
      // Firebase config or redirect fallback (see lib/inAppBrowser). No toast:
      // /login and /register render inline remediation. Still reported, with
      // the raw UA — Sentry's parsed browser family collapses every
      // unrecognised iOS webview to one label that doesn't name the host app.
      if (isPopupUnavailableError(error)) {
        logError(error, 'google-signin-popup-blocked', inAppDiagnostics());
        throw error;
      }

      logError(error);
      throw error;
    }
  }, []);

  const signOut = useCallback(async () => {
    try {
      if (!auth) {
        const error = new Error('Firebase authentication is not configured.');
        toast.error('authentication error', {
          description: 'Firebase is not configured properly.',
        });
        throw error;
      }

      intentionalSignOutRef.current = true;
      // the session before the user: once the user clears, pages send them to
      // /login, and a cookie still valid then bounces them straight back.
      const confirmed = await destroySessionCookie();
      await firebaseSignOut(auth);
      if (confirmed) {
        toast.success('signed out', {
          description: 'you have been signed out successfully.',
        });
      } else {
        // this browser is out either way, but a copy of its cookie keeps working until the
        // server records the sign-out
        toast.error('sign-out not confirmed', {
          description:
            "the server didn't confirm it, so the session may still be open. sign in and sign out again to end it.",
        });
      }
    } catch (error: unknown) {
      // Leave the flag armed only for a sign-out that actually happened.
      intentionalSignOutRef.current = false;
      const friendlyMessage = handleError(error);
      toast.error('sign-out failed', {
        description: friendlyMessage,
      });
      throw error; // Re-throw so calling component can handle it
    }
  }, []);

  const updateUserProfile = useCallback(async (firstName: string, lastName: string) => {
    try {
      if (!auth?.currentUser) {
        const error = new Error('No user is currently signed in.');
        toast.error('update failed', {
          description: 'you must be signed in to update your profile.',
        });
        throw error;
      }

      const displayName = [firstName, lastName].filter(Boolean).join(' ').trim();

      if (!displayName) {
        const error = new Error('Please provide at least a first or last name.');
        toast.error('update failed', {
          description: 'please provide at least a first or last name.',
        });
        throw error;
      }

      await updateProfile(auth.currentUser, { displayName });

      // Spreading a null `currentUser` would yield a truthy `{}` that every
      // `!user` guard waves through.
      setUser(auth.currentUser ? { ...auth.currentUser } : null);

      toast.success('profile updated', {
        description: 'your profile has been updated successfully.',
      });
    } catch (error: unknown) {
      // Session ended mid-update — the listener already told the user; not a defect.
      if (isSessionEndedError(error)) {
        throw error;
      }
      const friendlyMessage = handleError(error);
      toast.error('update failed', {
        description: friendlyMessage,
      });
      throw error;
    }
  }, []);

  const updateUserPhoto = useCallback(async (photoBlob: Blob | null) => {
    try {
      if (!auth?.currentUser) {
        throw new Error('No user is currently signed in.');
      }
      if (!storage) {
        throw new Error('Storage is not initialized.');
      }

      // loaded on first use: nothing else in the auth context needs storage.
      const { ref: storageRef, uploadBytes, getDownloadURL, deleteObject } = await import('firebase/storage');
      const uid = auth.currentUser.uid;
      const avatarRef = storageRef(storage, `users/${uid}/avatar.jpg`);

      if (photoBlob) {
        await uploadBytes(avatarRef, photoBlob, { contentType: 'image/jpeg' });
        const downloadUrl = await getDownloadURL(avatarRef);
        await updateProfile(auth.currentUser, { photoURL: downloadUrl });
      } else {
        try {
          await deleteObject(avatarRef);
        } catch (err: unknown) {
          // Object may not exist — re-throw only unexpected errors.
          const code = (err as { code?: string } | null)?.code;
          if (code !== 'storage/object-not-found') {
            throw err;
          }
        }
        await updateProfile(auth.currentUser, { photoURL: '' });
      }

      setUser(auth.currentUser ? { ...auth.currentUser } : null);

      toast.success(photoBlob ? 'photo updated' : 'photo removed', {
        description: photoBlob
          ? 'your profile photo has been updated.'
          : 'your profile photo has been removed.',
      });
    } catch (error: unknown) {
      // Session ended mid-upload — see updateUserProfile. Blaming the photo
      // made this surface as an unexplained failure in Sentry.
      if (isSessionEndedError(error)) {
        throw error;
      }
      const friendlyMessage = handleError(error);
      toast.error('photo update failed', {
        description: friendlyMessage,
      });
      throw error;
    }
  }, []);

  const updateUserPreferences = useCallback(async (preferences: Partial<UserPreferences>, options?: { silent?: boolean }) => {
    try {
      if (!auth?.currentUser || !db) {
        const error = new Error('No user is currently signed in.');
        toast.error('update failed', {
          description: 'you must be signed in to update your preferences.',
        });
        throw error;
      }

      const userDocRef = doc(db, 'users', auth.currentUser.uid);

      // Read via ref so rapid stacked updates don't clobber each other.
      const current = userPreferencesRef.current;
      const merged = { ...current, ...preferences };

      // Firestore rejects undefined values outright, and never-set optional
      // fields (e.g. activeGraphPanel) sit in `current` as undefined.
      const sanitized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(merged)) {
        if (value !== undefined) sanitized[key] = value;
      }

      await setDoc(userDocRef, { preferences: sanitized }, { merge: true });

      // Functional setter so concurrent writes (e.g. the snapshot listener) compose.
      setUserPreferences((prev) => ({ ...prev, ...preferences }));

      if (!options?.silent) {
        toast.success('preferences updated', {
          description: 'your preferences have been saved successfully.',
        });
      }
    } catch (error: unknown) {
      const friendlyMessage = handleError(error);
      toast.error('update failed', {
        description: friendlyMessage,
      });
      throw error;
    }
  }, []);

  const updateLastSite = useCallback((siteId: string) => {
    setLastSiteId(siteId);
    // localStorage is the fast same-browser read; Firestore is the source of
    // truth, written fire-and-forget for responsiveness.
    localStorage.setItem('owlette_current_site', siteId);
    if (auth?.currentUser && db) {
      const userDocRef = doc(db, 'users', auth.currentUser.uid);
      setDoc(userDocRef, { lastSiteId: siteId }, { merge: true }).catch((err) =>
        console.error('Failed to save lastSiteId:', err)
      );
    }
  }, []);

  // The selection is the site sentinel, one machine id, or an explicit set.
  // Same writer, same field, same rules allowlist entry as the single-id form.
  const updateLastMachine = useCallback((siteId: string, selection: LastMachineSelection) => {
    setLastMachineIds((prev) => ({ ...prev, [siteId]: selection }));
    if (auth?.currentUser && db) {
      const userDocRef = doc(db, 'users', auth.currentUser.uid);
      setDoc(userDocRef, { lastMachineIds: { [siteId]: selection } }, { merge: true }).catch((err) =>
        console.error('Failed to save lastMachineId:', err)
      );
    }
  }, []);

  const updatePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    try {
      if (!auth?.currentUser) {
        const error = new Error('No user is currently signed in.');
        toast.error('update failed', {
          description: 'you must be signed in to update your password.',
        });
        throw error;
      }

      if (!auth.currentUser.email) {
        const error = new Error('Cannot update password for accounts without email.');
        toast.error('update failed', {
          description: 'password updates are only available for email/password accounts.',
        });
        throw error;
      }

      const credential = EmailAuthProvider.credential(
        auth.currentUser.email,
        currentPassword
      );

      await reauthenticateWithCredential(auth.currentUser, credential);

      await firebaseUpdatePassword(auth.currentUser, newPassword);

      toast.success('password updated', {
        description: 'your password has been updated successfully.',
      });
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        toast.error('update failed', {
          description: 'current password is incorrect.',
        });
      } else if (code === 'auth/weak-password') {
        toast.error('update failed', {
          description: 'new password is too weak. please choose a stronger password.',
        });
      } else {
        const friendlyMessage = handleError(error);
        toast.error('update failed', {
          description: friendlyMessage,
        });
      }
      throw error;
    }
  }, []);

  const sendPasswordReset = useCallback(async (email: string, turnstileToken?: string) => {
    // Our endpoint (branded Resend email via Admin SDK), not Firebase's plain
    // template. Enumeration-safe: 200 whether or not the account exists, so
    // success is silent and /forgot-password renders the generic confirmation.
    let res: Response;
    try {
      res = await fetch('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email,
          ...(turnstileToken ? { 'cf-turnstile-response': turnstileToken } : {}),
        }),
      });
    } catch (error) {
      toast.error('reset failed', {
        description: 'network error — please check your connection and try again.',
      });
      throw error;
    }

    if (!res.ok) {
      if (res.status === 429) {
        toast.error('too many requests', {
          description: 'too many attempts. please wait a few minutes and try again.',
        });
      } else if (res.status === 403) {
        toast.error('verification failed', {
          description: 'please complete the verification challenge and try again.',
        });
      } else if (res.status === 400) {
        toast.error('invalid email', {
          description: 'please enter a valid email address.',
        });
      } else {
        toast.error('reset failed', {
          description: 'could not send the reset email. please try again.',
        });
      }
      throw new Error(`forgot-password failed (${res.status})`);
    }
  }, []);

  const deleteAccount = useCallback(async (password: string) => {
    try {
      if (!auth?.currentUser || !db) {
        const error = new Error('No user is currently signed in.');
        toast.error('deletion failed', {
          description: 'you must be signed in to delete your account.',
        });
        throw error;
      }

      const userId = auth.currentUser.uid;

      if (auth.currentUser.email) {
        const credential = EmailAuthProvider.credential(
          auth.currentUser.email,
          password
        );
        await reauthenticateWithCredential(auth.currentUser, credential);
      }

      // The server revokes tokens and deletes the Auth record, so the SDK signs
      // this session out on its own — intended, not a session dying on us.
      intentionalSignOutRef.current = true;
      const response = await fetch('/api/users/me', {
        method: 'DELETE',
        headers: { 'idempotency-key': `account-delete-${userId}` },
      });
      if (!response.ok) {
        const body = ((await response.json().catch(() => null)) ?? {}) as {
          detail?: string;
          title?: string;
          ownedSharedSites?: unknown;
        };
        const message = body.detail ?? body.title ?? `Failed to delete account data (${response.status})`;
        // a 409 is a refusal the server words for the person: it says why and names the site.
        // a needs_successor one also carries the sites' ids, so the dialog can link to their members
        const ownedSharedSites = Array.isArray(body.ownedSharedSites)
          ? body.ownedSharedSites.filter((siteId): siteId is string => typeof siteId === 'string')
          : [];
        throw Object.assign(new Error(message), { refused: response.status === 409, ownedSharedSites });
      }

      // No client-side auth.deleteUser(): deleteOwnAccount.server.ts already
      // revoked tokens and deleted the Auth record before this response.
      await destroySessionCookie();

      toast.success('account deleted', {
        description: 'your account has been permanently deleted.',
      });
    } catch (error: unknown) {
      // The account survived, so a later sign-out is not this one.
      intentionalSignOutRef.current = false;
      const code = (error as { code?: string } | null)?.code;
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        toast.error('deletion failed', {
          description: 'password is incorrect.',
        });
      } else if (code === 'auth/requires-recent-login') {
        toast.error('deletion failed', {
          description: 'please sign out and sign in again before deleting your account.',
        });
      } else if ((error as { refused?: boolean } | null)?.refused) {
        toast.error('could not delete your account', { description: (error as Error).message });
      } else {
        const friendlyMessage = handleError(error);
        toast.error('deletion failed', {
          description: friendlyMessage,
        });
      }
      throw error;
    }
  }, []);

  // Per-site membership — THE source of site access from here on. One
  // collectionGroup listener replaces reading `users/{uid}.sites[]`.
  const { roleMap, scopeMap, swoopMap, loading: membershipLoading, error: membershipError } = useSiteMemberships(user?.uid);

  // A listener that is not running degrades every user to the legacy array. The
  // union hides that today, so without this it stays silent right up until wave
  // 6.1 strips the field and it becomes total.
  useEffect(() => {
    if (!user?.uid || !membershipError) return;
    emitMembershipListenerError(user.uid, membershipError);
  }, [user?.uid, membershipError]);

  // `userSites` is now a PROJECTION, not a second source of truth. The legacy
  // array is unioned in for exactly one release so a user whose backfill has not
  // landed keeps working; wave 6.1 drops the union and the projection together.
  //
  // Withheld until BOTH inputs have delivered for this uid. The two listeners
  // race, and publishing whichever half landed first is not a smaller answer,
  // it is a wrong one: membership-first hands a superadmin (role still null) a
  // member's handful of sites, and the dashboard latched `sites[0]` of that
  // instead of `lastSiteId`. Doc-first counts every legacy site as a fallback.
  const accessResolved = user != null && userDocUid === user.uid && !membershipLoading;
  const { sites: userSites, fallbacks } = useMemo(
    () => (accessResolved ? unionMembership(roleMap, legacySites) : UNRESOLVED_MEMBERSHIP),
    [accessResolved, roleMap, legacySites]
  );

  // Every site the legacy array grants and membership does not. This counter
  // holding at zero is what gates wave 6.1 — not a human reading a dry-run.
  //
  // SUPERADMINS ARE EXCLUDED, and the counter is unusable without that. They hold
  // no member rows by design — the backfill deliberately drops their non-owner
  // `sites[]` entries because they reach every site by global role — so every
  // stale entry a superadmin carries would report as drift forever and pin the
  // gate above zero permanently. For them a missing membership is the intended
  // state, not a gap. `useSites` never reads their `userSites` either; it takes
  // the superadmin branch and lists every site.
  useEffect(() => {
    if (!user?.uid || role === 'superadmin' || fallbacks.length === 0) return;
    emitMembershipFallback(user.uid, fallbacks);
  }, [user?.uid, role, fallbacks]);

  const isSuperadmin = computeIsSuperadmin(role);
  const isSiteAdmin = useCallback(
    (siteId: string) => computeIsSiteAdmin(role, roleMap, siteId, scopeMap),
    [role, roleMap, scopeMap]
  );
  const administersAnySite = useMemo(
    () => computeAdministersAnySite(role, roleMap, scopeMap),
    [role, roleMap, scopeMap]
  );
  const isSiteOwner = useCallback(
    (siteId: string) => computeIsSiteOwner(role, roleMap, siteId, scopeMap),
    [role, roleMap, scopeMap]
  );
  const machineScope = useCallback(
    (siteId: string) => computeMachineScope(role, scopeMap, siteId),
    [role, scopeMap]
  );
  const isMachineAdmin = useCallback(
    (siteId: string, machineId: string) =>
      computeIsMachineAdmin(role, roleMap, scopeMap, siteId, machineId),
    [role, roleMap, scopeMap]
  );
  const siteRole = useCallback(
    (siteId: string) => computeSiteRole(roleMap, siteId),
    [roleMap]
  );
  const isSiteMember = useCallback(
    (siteId: string) => computeIsSiteMember(roleMap, siteId),
    [roleMap]
  );
  const swoopMode = useCallback(
    (siteId: string, membersMayWatch: boolean) =>
      computeSwoopMode(role, roleMap, swoopMap, siteId, membersMayWatch),
    [role, roleMap, swoopMap]
  );

  const value = useMemo(() => ({
    user,
    loading,
    sessionRetrying,
    role,
    isSuperadmin,
    isSiteAdmin,
    administersAnySite,
    isSiteOwner,
    machineScope,
    isMachineAdmin,
    siteRole,
    isSiteMember,
    swoopMode,
    userSites,
    lastSiteId,
    lastMachineIds,
    requiresMfaSetup,
    mfaFactors,
    storedTimezone,
    userPreferences,
    signIn,
    signUp,
    signInWithGoogle,
    signOut,
    updateUserProfile,
    updateUserPhoto,
    updatePassword,
    sendPasswordReset,
    updateUserPreferences,
    updateLastSite,
    updateLastMachine,
    deleteAccount,
  }), [user, loading, sessionRetrying, role, isSuperadmin, isSiteAdmin, administersAnySite, isSiteOwner, machineScope, isMachineAdmin, siteRole, isSiteMember, swoopMode, userSites, lastSiteId, lastMachineIds, requiresMfaSetup, mfaFactors, storedTimezone, userPreferences, signIn, signUp, signInWithGoogle, signOut, updateUserProfile, updateUserPhoto, updatePassword, sendPasswordReset, updateUserPreferences, updateLastSite, updateLastMachine, deleteAccount]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
