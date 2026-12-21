/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * `/swoop/{siteId}/{machineId}`: the session view in a browser, as it always
 * was; in owlette swoop the page hands its machine to the tabs host as a tab,
 * with the mode and the display its address asks for.
 */

import { act, render } from '@testing-library/react';
import { ViewerAppProvider } from '@/contexts/ViewerAppContext';
import SwoopPage from '@/app/swoop/[siteId]/[machineId]/page';

const mockView = jest.fn();
jest.mock('@/components/swoop/SwoopSessionView', () => ({
  SwoopSessionView: (props: unknown) => {
    mockView(props);
    return null;
  },
}));
const mockTabRoute = jest.fn();
jest.mock('@/components/swoop/SwoopTabsHost', () => ({
  SwoopTabRoute: (props: unknown) => {
    mockTabRoute(props);
    return null;
  },
}));

async function load(platform: 'mac' | 'windows' | null, query: Record<string, string | string[]> = {}) {
  const params = Promise.resolve({ siteId: 'site-1', machineId: 'machine-1' });
  const searchParams = Promise.resolve(query);
  await act(async () =>
    render(
      <ViewerAppProvider platform={platform} nativeKeys={false} version={null}>
        <SwoopPage params={params} searchParams={searchParams} />
      </ViewerAppProvider>,
    ),
  );
}

describe('in a browser', () => {
  it('renders the session view, in control', async () => {
    await load(null);
    expect(mockView).toHaveBeenLastCalledWith({ siteId: 'site-1', machineId: 'machine-1', control: true });
    expect(mockTabRoute).not.toHaveBeenCalled();
  });

  it('watches where the address says view=1', async () => {
    await load(null, { view: '1' });
    expect(mockView).toHaveBeenLastCalledWith({ siteId: 'site-1', machineId: 'machine-1', control: false });
  });
});

describe('in owlette swoop', () => {
  it('hands the machine to the tabs host, in control', async () => {
    await load('windows');
    expect(mockTabRoute).toHaveBeenLastCalledWith({ siteId: 'site-1', machineId: 'machine-1', control: true, firstDisplay: null });
    expect(mockView).not.toHaveBeenCalled();
  });

  it('with the mode and the display the address asks for', async () => {
    await load('mac', { view: '1', display: '1920x1080p' });
    expect(mockTabRoute).toHaveBeenLastCalledWith({
      siteId: 'site-1',
      machineId: 'machine-1',
      control: false,
      firstDisplay: { width: 1920, height: 1080, primary: true },
    });
  });

  it('asks for no display when the address names it twice, or wrongly', async () => {
    await load('windows', { display: ['1920x1080', '800x600'] });
    expect(mockTabRoute).toHaveBeenLastCalledWith(expect.objectContaining({ firstDisplay: null }));
    await load('windows', { display: 'big' });
    expect(mockTabRoute).toHaveBeenLastCalledWith(expect.objectContaining({ firstDisplay: null }));
  });
});
