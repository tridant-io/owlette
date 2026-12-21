/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * `/swoop`: the picker in a browser, as it always was; in owlette swoop the
 * tabs host draws the main menu, and the page only marks the route.
 */

import { render, screen } from '@testing-library/react';
import { ViewerAppProvider } from '@/contexts/ViewerAppContext';
import SwoopPickerPage from '@/app/swoop/page';

jest.mock('@/components/swoop/SwoopPicker', () => ({ SwoopPicker: () => <div data-testid="picker" /> }));
jest.mock('@/components/swoop/SwoopTabsHost', () => ({ SwoopMenuRoute: () => <div data-testid="menu-route" /> }));

const page = (platform: 'mac' | 'windows' | 'linux' | null) => (
  <ViewerAppProvider platform={platform} nativeKeys={false} version={null}>
    <SwoopPickerPage />
  </ViewerAppProvider>
);

it('in a browser, renders the picker', () => {
  render(page(null));
  expect(screen.getByTestId('picker')).toBeInTheDocument();
  expect(screen.queryByTestId('menu-route')).toBeNull();
});

it.each(['mac', 'windows', 'linux'] as const)('in owlette swoop on %s, marks the route for the tabs host', (platform) => {
  render(page(platform));
  expect(screen.getByTestId('menu-route')).toBeInTheDocument();
  expect(screen.queryByTestId('picker')).toBeNull();
});
