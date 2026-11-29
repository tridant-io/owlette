/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * admin panel → swoop's sites table: a row per site, led by its swoop switch, then
 * the site and the column admin panel → sites shows beside it: the site's owner
 * for a superadmin, the caller's role for anyone else. the page hands it only the
 * sites whose switch the caller may change, and the filter's query; it narrows
 * to the matches, marks them, and counts what it shows. the switch is a stub;
 * SiteSwitches.test.tsx covers it.
 */

import React from 'react';
import { render, screen, within } from '@testing-library/react';
import type { Site } from '@/hooks/useFirestore';
import { SwoopSiteTable } from '@/components/admin/SwoopSiteTable';

let mockAuth: { isSuperadmin: boolean; adminOf: string[]; ownerOf: string[] };
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'me' },
    isSuperadmin: mockAuth.isSuperadmin,
    isSiteAdmin: (siteId: string) =>
      mockAuth.isSuperadmin || mockAuth.adminOf.includes(siteId) || mockAuth.ownerOf.includes(siteId),
    isSiteOwner: (siteId: string) => mockAuth.isSuperadmin || mockAuth.ownerOf.includes(siteId),
    machineScope: () => null,
    siteRole: (siteId: string) => (mockAuth.ownerOf.includes(siteId) ? 'owner' : 'admin'),
  }),
}));

let mockUsers: { uid: string; email: string }[] = [];
const mockUseUserManagement = jest.fn();
jest.mock('@/hooks/useUserManagement', () => ({
  // as the real hook: no users unless it is enabled
  useUserManagement: (enabled: boolean) => {
    mockUseUserManagement(enabled);
    return { users: enabled ? mockUsers : [] };
  },
}));

jest.mock('@/components/admin/sites/SiteSwitches', () => ({
  SwoopSwitch: ({ siteId }: { siteId: string }) => <div data-testid="swoop-switch" data-site={siteId} />,
}));

function site(id: string, name: string, extra: Partial<Site> = {}): Site {
  return { id, name, createdAt: 0, ...extra };
}

const ALPHA = site('site-a', 'Alpha', { timezone: 'America/New_York', owner: 'me' });
const BRAVO = site('site-b', 'Bravo', { timezone: 'Europe/Berlin', owner: 'owner-1' });
// no timezone (it reads as UTC) and no owner recorded
const CHARLIE = site('site-c', 'Charlie');
const SITES = [ALPHA, BRAVO, CHARLIE];

beforeEach(() => {
  // the admin of site-a and site-b, the owner of site-c
  mockAuth = { isSuperadmin: false, adminOf: ['site-a', 'site-b'], ownerOf: ['site-c'] };
  mockUsers = [{ uid: 'owner-1', email: 'owner@example.com' }];
  mockUseUserManagement.mockClear();
});

function renderTable({ sites = SITES, loading = false, query = '' }: { sites?: Site[]; loading?: boolean; query?: string } = {}) {
  render(<SwoopSiteTable sites={sites} loading={loading} query={query} />);
}

const bodyRows = () => screen.getAllByRole('row').slice(1);
/** each body row's site, read off its switch. */
const rowSites = () => bodyRows().map((row) => within(row).getByTestId('swoop-switch').getAttribute('data-site'));
function rowFor(siteId: string): HTMLElement {
  const row = bodyRows().find((r) => within(r).getByTestId('swoop-switch').getAttribute('data-site') === siteId);
  if (!row) throw new Error(`no row for ${siteId}`);
  return row;
}

describe('the columns', () => {
  it('heads them swoop, site and your role for anyone but a superadmin', () => {
    renderTable();

    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['swoop', 'site', 'your role']);
  });

  it('heads the last one owner for a superadmin', () => {
    mockAuth = { isSuperadmin: true, adminOf: [], ownerOf: [] };
    renderTable();

    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['swoop', 'site', 'owner']);
  });

  // owner, 2026-11-28: a switch sits right beside what it names, never at the far side of its panel
  it('leads each row with its switch, right before the site name', () => {
    renderTable();

    for (const { id, name } of SITES) {
      const row = rowFor(id);
      const cells = within(row).getAllByRole('cell');
      expect(cells[0]).toContainElement(within(row).getByTestId('swoop-switch'));
      expect(cells[1]).toHaveTextContent(name);
    }
  });
});

describe('the rows', () => {
  it('lists every site it is given, each with its own switch, in the order given', () => {
    renderTable();

    expect(rowSites()).toEqual(['site-a', 'site-b', 'site-c']);
    expect(within(rowFor('site-a')).getAllByRole('cell')[1]).toHaveTextContent('Alpha');
  });

  it("reads the caller's role on each row, and asks for no one's email", () => {
    renderTable();

    expect(within(rowFor('site-a')).getByText('admin')).toBeInTheDocument();
    expect(within(rowFor('site-c')).getByText('owner')).toBeInTheDocument();
    expect(mockUseUserManagement).toHaveBeenCalledWith(false);
    expect(mockUseUserManagement).not.toHaveBeenCalledWith(true);
    expect(screen.queryByText('owner@example.com')).toBeNull();
    expect(screen.queryByText('you')).toBeNull();
  });

  it('gives a superadmin the owner: you on their own site, the email, or — when none is recorded', () => {
    mockAuth = { isSuperadmin: true, adminOf: [], ownerOf: [] };
    renderTable();

    expect(mockUseUserManagement).toHaveBeenCalledWith(true);
    expect(within(rowFor('site-a')).getByText('you')).toBeInTheDocument();
    expect(within(rowFor('site-b')).getByText('owner@example.com')).toBeInTheDocument();
    // the amber the sites list gives an owner's email
    expect(within(rowFor('site-b')).getByTitle('owner@example.com')).toHaveClass('text-warning');
    expect(within(rowFor('site-c')).getByText('—')).toBeInTheDocument();
    expect(within(rowFor('site-c')).getByText('no owner recorded')).toBeInTheDocument();
    // the owner takes the role's place: a superadmin's role would read owner on every row
    for (const row of bodyRows()) {
      expect(within(row).queryByText(/^(owner|admin|member)$/)).toBeNull();
    }
  });

  it("falls back to the owner's uid when their account has no email", () => {
    mockAuth = { isSuperadmin: true, adminOf: [], ownerOf: [] };
    mockUsers = [];
    renderTable();

    expect(within(rowFor('site-b')).getByText('owner-1')).toBeInTheDocument();
  });
});

describe('the filter', () => {
  it('narrows to the sites whose name matches, marks the match, and counts what it shows', () => {
    renderTable({ query: 'ALP' });

    expect(rowSites()).toEqual(['site-a']);
    expect(within(rowFor('site-a')).getByText('Alp', { selector: 'mark' })).toBeInTheDocument();
    expect(screen.getByText('showing 1 of 3 sites')).toBeInTheDocument();
  });

  it('matches the id', () => {
    renderTable({ query: 'SITE-B' });

    expect(rowSites()).toEqual(['site-b']);
  });

  it('matches the timezone', () => {
    renderTable({ query: 'berlin' });
    expect(rowSites()).toEqual(['site-b']);
  });

  it('reads a site with no timezone as UTC', () => {
    renderTable({ query: 'utc' });
    expect(rowSites()).toEqual(['site-c']);
  });

  it("matches the owner's email for a superadmin, and marks it", () => {
    mockAuth = { isSuperadmin: true, adminOf: [], ownerOf: [] };
    renderTable({ query: 'OWNER@' });

    expect(rowSites()).toEqual(['site-b']);
    expect(within(rowFor('site-b')).getByText('owner@', { selector: 'mark' })).toBeInTheDocument();
    expect(screen.getByText('showing 1 of 3 sites')).toBeInTheDocument();
  });

  it('never matches an owner or a role for anyone else, and says nothing matches', () => {
    renderTable({ query: 'owner' });

    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('no sites match “owner”')).toBeInTheDocument();
    expect(screen.getByText('showing 0 of 3 sites')).toBeInTheDocument();
  });

  it('shows no count without a query', () => {
    renderTable();

    expect(screen.queryByText(/^showing /)).toBeNull();
  });
});

describe('states', () => {
  it('says it is loading until the sites arrive', () => {
    renderTable({ loading: true });

    expect(screen.getByText('loading sites...')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('says so when there is no site to change', () => {
    renderTable({ sites: [] });

    expect(screen.getByText('no sites you own or administer')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
});
