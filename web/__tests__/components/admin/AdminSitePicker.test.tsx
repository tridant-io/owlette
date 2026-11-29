/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * AdminSitePicker, the site field in an admin page's header. a visible "site"
 * label on its left names the trigger, for a screen reader too, and sits in one
 * box with it so a phone's wrapping toolbar can't part them. its list is the
 * header switcher's, so the filter shows on the same rule: past ten sites.
 */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdminSitePicker } from '@/components/admin/AdminSitePicker';
import { SITE_FILTER_THRESHOLD } from '@/components/SiteSwitcherList';

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ machineScope: () => null }),
}));
// the counts read firestore, which is not what is on trial here
jest.mock('@/hooks/useSiteMachineCounts', () => ({ useSiteMachineCounts: () => ({}) }));

const sitesOf = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `site-${i}`, name: `Site ${i}` }));

function renderPicker(count: number) {
  const onChange = jest.fn();
  const user = userEvent.setup();
  render(<AdminSitePicker sites={sitesOf(count)} value="site-0" onChange={onChange} />);
  return { user, onChange };
}

const trigger = () => screen.getByRole('combobox', { name: 'site' });

describe('AdminSitePicker', () => {
  it('names its trigger with a visible "site" label on its left, in one box with it', () => {
    renderPicker(3);

    const label = screen.getByText('site', { selector: 'label' });
    expect(label).toBeVisible();
    expect(label).toHaveAttribute('for', trigger().id);
    expect(trigger()).toHaveAttribute('aria-labelledby', label.id);
    // the visible label names it, not a hidden one
    expect(trigger()).not.toHaveAttribute('aria-label');
    expect(trigger()).toHaveTextContent('Site 0');
    expect(label.parentElement).toBe(trigger().parentElement);
    expect(label.compareDocumentPosition(trigger()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the list from its label too', async () => {
    const { user } = renderPicker(3);

    await user.click(screen.getByText('site', { selector: 'label' }));

    expect(await screen.findByRole('dialog', { name: 'sites' })).toBeInTheDocument();
  });

  it('has no filter at ten sites, as the header switcher has none', async () => {
    const { user } = renderPicker(SITE_FILTER_THRESHOLD);

    await user.click(trigger());

    const list = await screen.findByRole('dialog', { name: 'sites' });
    expect(within(list).queryByRole('textbox')).toBeNull();
    expect(within(list).getAllByRole('button')).toHaveLength(SITE_FILTER_THRESHOLD);
  });

  it('opens on the filter past ten sites, and enter picks the first match', async () => {
    const { user, onChange } = renderPicker(SITE_FILTER_THRESHOLD + 1);

    await user.click(trigger());

    const list = await screen.findByRole('dialog', { name: 'sites' });
    const filter = within(list).getByRole('textbox', { name: 'filter sites' });
    expect(filter).toHaveAttribute('placeholder', 'filter sites…');
    await waitFor(() => expect(filter).toHaveFocus());
    await user.keyboard('site 7');
    await user.keyboard('{Enter}');

    expect(onChange).toHaveBeenCalledWith('site-7');
  });
});
