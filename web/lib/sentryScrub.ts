/**
 * the one beforeSend for every sentry runtime (browser, node, edge): an event
 * leaves with the scrub server logs get (`scrubSecrets`), and fields named for
 * a credential lose their value outright. the browser imports it, so it takes
 * no server-only module.
 */

import type { Breadcrumb, ErrorEvent, RequestEventData } from '@sentry/nextjs';
import { scrubSecrets } from '@/lib/logSanitize';

const REDACTED = '[redacted]';

// header and field names whose value is a credential whatever it looks like.
// `x-owlette-edge` carries EDGE_SHARED_SECRET; the cron, internal and cortex
// headers match `secret`.
const CREDENTIAL_KEY =
  /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-owlette-edge)$|token|secret|password|api[_-]?key/i;

type QueryString = NonNullable<RequestEventData['query_string']>;
type Contexts = NonNullable<ErrorEvent['contexts']>;

function scrubValue(value: unknown, key?: string): unknown {
  if (key !== undefined && CREDENTIAL_KEY.test(key)) return REDACTED;
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubValue(item, name)]));
  }
  return value;
}

function scrubQuery(query: QueryString): QueryString {
  if (typeof query === 'string') return scrubSecrets(query);
  if (Array.isArray(query)) {
    return query.map(([name, item]): [string, string] => [name, scrubValue(item, name) as string]);
  }
  return scrubValue(query) as Record<string, string>;
}

function scrubRequest({ cookies, query_string, ...rest }: RequestEventData): RequestEventData {
  return {
    ...(scrubValue(rest) as RequestEventData),
    // every cookie is session material: keep the names, never a value
    ...(cookies && { cookies: Object.fromEntries(Object.keys(cookies).map((name) => [name, REDACTED])) }),
    ...(query_string !== undefined && { query_string: scrubQuery(query_string) }),
  };
}

function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  return {
    ...crumb,
    ...(crumb.message !== undefined && { message: scrubSecrets(crumb.message) }),
    ...(crumb.data !== undefined && { data: scrubValue(crumb.data) as Breadcrumb['data'] }),
  };
}

// the trace context holds sentry's own ids, which the hex rule would take
function scrubContexts({ trace, ...rest }: Contexts): Contexts {
  return { ...(scrubValue(rest) as Contexts), ...(trace && { trace }) };
}

export function scrubSentryEvent(event: ErrorEvent): ErrorEvent {
  return {
    ...event,
    ...(event.message !== undefined && { message: scrubSecrets(event.message) }),
    ...(event.logentry && { logentry: scrubValue(event.logentry) as ErrorEvent['logentry'] }),
    ...(event.exception?.values && {
      exception: {
        ...event.exception,
        values: event.exception.values.map((exception) => ({
          ...exception,
          ...(exception.value !== undefined && { value: scrubSecrets(exception.value) }),
        })),
      },
    }),
    ...(event.request && { request: scrubRequest(event.request) }),
    ...(event.extra && { extra: scrubValue(event.extra) as ErrorEvent['extra'] }),
    ...(event.contexts && { contexts: scrubContexts(event.contexts) }),
    ...(event.breadcrumbs && { breadcrumbs: event.breadcrumbs.map(scrubBreadcrumb) }),
  };
}
