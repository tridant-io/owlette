/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * SwitchRow is every setting's switch in the app: the switch first, its label
 * right beside it, a line under the label. it exists because the switch sat at the far
 * end of the panel from what it names (owner, 2026-11-28).
 */
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Switch } from '@/components/ui/switch';
import { SwitchRow } from '@/components/ui/switch-row';

function Row({ description }: { description?: string }) {
  const [on, setOn] = useState(false);
  return (
    <SwitchRow id="keep-awake" label="keep screens awake" description={description}>
      <Switch id="keep-awake" checked={on} onCheckedChange={setOn} />
    </SwitchRow>
  );
}

describe('SwitchRow', () => {
  it('puts the switch first, named by the label beside it, with its line under the label', () => {
    render(<Row description="machines on this site never sleep" />);

    const toggle = screen.getByRole('switch', { name: 'keep screens awake' });
    const label = screen.getByText('keep screens awake', { selector: 'label' });
    const row = toggle.parentElement!;
    expect(row.firstElementChild).toBe(toggle);
    expect(row).toContainElement(label);
    expect(row).not.toHaveClass('justify-between');
    expect(label.nextElementSibling).toHaveTextContent('machines on this site never sleep');
  });

  it('turns on from a click on its label and from the keyboard', async () => {
    const user = userEvent.setup();
    render(<Row />);
    const toggle = screen.getByRole('switch', { name: 'keep screens awake' });

    await user.click(screen.getByText('keep screens awake'));
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    toggle.focus();
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('keeps the line under the label 6px clear of it, as the desktop app does', () => {
    render(<Row description="machines on this site never sleep" />);
    const label = screen.getByText('keep screens awake', { selector: 'label' });
    expect(label.parentElement).toHaveClass('space-y-1.5');
  });

  it('leaves the line out when there is none', () => {
    render(<Row />);
    const label = screen.getByText('keep screens awake', { selector: 'label' });
    expect(label.nextElementSibling).toBeNull();
  });
});
