import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import * as React from 'react';
import { AjentifyContext } from '../provider/context';
import { createStores } from '../stores/createStores';
import { createMockServer, MockWebSocket, setActiveMockServer } from '../ws/MockWebSocket';
import type { ContextUsage } from '../types';
import { ChatPanel } from './ChatPanel';
import { ChatView } from './ChatView';
import { ContextUsageIndicator } from './ContextUsageIndicator';

function makeStores() {
  const server = createMockServer();
  const orig = server.onSend;
  server.onSend = (raw: string) => {
    orig(raw);
    const msg = JSON.parse(raw) as { method: string; id?: string };
    if (msg.method === 'connect_to_context' && msg.id) {
      server.push({ id: msg.id, result: { success: true, agent: { agent_id: 'a1', agent_name: 'Bot' } } });
    }
  };
  const stores = createStores({
    onAjentifyProxyRequest: (req) => {
      if (req.type === 'create_context') return { context_id: 'ctx_new', agent_id: 'a1', client_api_key: 'k' };
      if (req.type === 'generate_access_token') return { token: 't' };
      return {};
    },
    storage: null,
    WebSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    reconnect: { maxAttempts: 0 },
  });
  return { stores, server };
}

type Stores = ReturnType<typeof makeStores>['stores'];

function Wrap({ stores, children }: { stores: Stores; children: React.ReactNode }) {
  return (
    <AjentifyContext.Provider value={{ stores, config: { onAjentifyProxyRequest: () => ({}) } }}>
      {children}
    </AjentifyContext.Provider>
  );
}

function usageOf(partial: Partial<ContextUsage>): ContextUsage {
  return { contextPercentage: null, totalCost: null, lastInvocationCost: null, ...partial };
}

function renderIndicator(
  usage: ContextUsage | null,
  props: React.ComponentProps<typeof ContextUsageIndicator> = {}
) {
  const { stores } = makeStores();
  stores.currentContext.setState({ usage });
  const view = render(
    <Wrap stores={stores}>
      <ContextUsageIndicator {...props} />
    </Wrap>
  );
  return { stores, ...view };
}

const FULL = usageOf({ contextPercentage: 42.4, totalCost: 0.13, lastInvocationCost: 0.004 });

afterEach(() => {
  cleanup();
  setActiveMockServer(null);
});

describe('ContextUsageIndicator', () => {
  it('renders nothing without data', () => {
    const { container } = renderIndicator(null);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing when every figure is unknown', () => {
    // lastInvocationCost alone is not something the indicator shows.
    const { container } = renderIndicator(usageOf({ lastInvocationCost: 0.01 }));
    expect(container.innerHTML).toBe('');
  });

  it('renders the percentage meter and the cost by default', () => {
    renderIndicator(FULL, { className: 'host-class' });

    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(screen.getByText('$0.13')).toBeTruthy();
    expect(document.querySelector('.aj-usage.host-class')).toBeTruthy();

    const meter = screen.getByRole('meter');
    expect(meter.getAttribute('aria-label')).toBe('Context window used');
    expect(meter.getAttribute('aria-valuemin')).toBe('0');
    expect(meter.getAttribute('aria-valuemax')).toBe('100');
    expect(meter.getAttribute('aria-valuenow')).toBe('42');
    expect(meter.getAttribute('aria-valuetext')).toBe('42%');
    expect(document.querySelector<HTMLElement>('.aj-usage-meter-fill')?.style.width).toBe('42.4%');
  });

  it('renders the percentage only with cost={false}', () => {
    renderIndicator(FULL, { cost: false });
    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(document.querySelector('.aj-usage-cost')).toBeNull();
    expect(document.body.textContent).not.toContain('$');
  });

  it('renders the cost only with percentage={false}', () => {
    renderIndicator(FULL, { percentage: false });
    expect(screen.getByText('$0.13')).toBeTruthy();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(document.body.textContent).not.toContain('Context');
  });

  it('renders nothing when the only enabled part is unknown', () => {
    const costOnly = renderIndicator(usageOf({ contextPercentage: 42 }), { percentage: false });
    expect(costOnly.container.innerHTML).toBe('');
    cleanup();

    const percentageOnly = renderIndicator(usageOf({ totalCost: 0.13 }), { cost: false });
    expect(percentageOnly.container.innerHTML).toBe('');
    cleanup();

    const neither = renderIndicator(FULL, { percentage: false, cost: false });
    expect(neither.container.innerHTML).toBe('');
  });

  it('renders the known part when the other is unknown', () => {
    renderIndicator(usageOf({ totalCost: 0.004 }));
    expect(screen.getByText('$0.004')).toBeTruthy();
    expect(screen.queryByRole('meter')).toBeNull();
    cleanup();

    renderIndicator(usageOf({ contextPercentage: 0.4 }));
    expect(screen.getByText('Context <1%')).toBeTruthy();
    expect(document.querySelector('.aj-usage-cost')).toBeNull();
  });

  it.each([
    [0, null],
    [79, null],
    [80, 'warning'],
    [94, 'warning'],
    [95, 'danger'],
    [100, 'danger'],
    [120, 'danger'],
  ] as const)('at %s%% the level class is %s', (percentage, level) => {
    renderIndicator(usageOf({ contextPercentage: percentage }));
    const part = document.querySelector('.aj-usage-percentage');
    expect(part).toBeTruthy();
    expect(part?.classList.contains('aj-usage-percentage--warning')).toBe(level === 'warning');
    expect(part?.classList.contains('aj-usage-percentage--danger')).toBe(level === 'danger');
  });

  it('applies the thresholds to the number it shows', () => {
    // 79.6 reads "Context 80%", so it carries the warning style too.
    renderIndicator(usageOf({ contextPercentage: 79.6 }));
    expect(screen.getByText('Context 80%')).toBeTruthy();
    expect(document.querySelector('.aj-usage-percentage--warning')).toBeTruthy();
  });

  it('caps the bar and aria-valuenow at 100 but shows the real figure', () => {
    renderIndicator(usageOf({ contextPercentage: 120 }));
    expect(screen.getByText('Context 120%')).toBeTruthy();
    expect(document.querySelector<HTMLElement>('.aj-usage-meter-fill')?.style.width).toBe('100%');
    const meter = screen.getByRole('meter');
    expect(meter.getAttribute('aria-valuenow')).toBe('100');
    expect(meter.getAttribute('aria-valuetext')).toBe('120%');
  });

  it('follows the store live', () => {
    const { stores, container } = renderIndicator(null);
    expect(container.innerHTML).toBe('');

    act(() => {
      stores.currentContext.setState({ usage: usageOf({ contextPercentage: 10, totalCost: 1 }) });
    });
    expect(screen.getByText('Context 10%')).toBeTruthy();
    expect(screen.getByText('$1.00')).toBeTruthy();

    act(() => {
      stores.currentContext.setState({ usage: null });
    });
    expect(container.innerHTML).toBe('');
  });
});

describe('ChatView usage prop', () => {
  /** Mount a view on a draft chat that already has usage figures. */
  async function renderView(ui: (stores: Stores) => React.ReactElement) {
    const { stores } = makeStores();
    await stores.currentContext.getState().startNewContext();
    stores.currentContext.setState({ usage: FULL });
    render(<Wrap stores={stores}>{ui(stores)}</Wrap>);
    // The composer is there, so the dock the caption would sit in is too.
    expect(document.querySelector('.aj-input-dock .aj-input')).toBeTruthy();
    return stores;
  }

  it('does not render the indicator by default, even with usage data', async () => {
    await renderView(() => <ChatView />);
    expect(document.querySelector('.aj-usage')).toBeNull();
    expect(screen.queryByRole('meter')).toBeNull();
    expect(document.body.textContent).not.toContain('$0.13');
    expect(document.body.textContent).not.toContain('Context 42%');
  });

  it('does not render it with usage={false} or an empty object', async () => {
    await renderView(() => <ChatView usage={false} />);
    expect(document.querySelector('.aj-usage')).toBeNull();
    cleanup();

    await renderView(() => <ChatView usage={{}} />);
    expect(document.querySelector('.aj-usage')).toBeNull();
  });

  it('usage={true} renders both parts inside the input dock, under the composer', async () => {
    await renderView(() => <ChatView usage classNames={{ usage: 'host-usage' }} />);
    const row = document.querySelector('.aj-input-dock > .aj-usage');
    expect(row).toBeTruthy();
    expect(row?.classList.contains('aj-input-dock-usage')).toBe(true);
    expect(row?.classList.contains('host-usage')).toBe(true);
    expect(row?.previousElementSibling?.classList.contains('aj-input')).toBe(true);
    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(screen.getByText('$0.13')).toBeTruthy();
  });

  it('the object form shows only the parts set to true', async () => {
    await renderView(() => <ChatView usage={{ percentage: true }} />);
    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(document.querySelector('.aj-usage-cost')).toBeNull();
    expect(document.body.textContent).not.toContain('$0.13');
    cleanup();

    await renderView(() => <ChatView usage={{ cost: true }} />);
    expect(screen.getByText('$0.13')).toBeTruthy();
    expect(screen.queryByRole('meter')).toBeNull();
    cleanup();

    await renderView(() => <ChatView usage={{ percentage: true, cost: false }} />);
    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(document.querySelector('.aj-usage-cost')).toBeNull();
    cleanup();

    await renderView(() => <ChatView usage={{ percentage: false, cost: false }} />);
    expect(document.querySelector('.aj-usage')).toBeNull();
  });

  it('renders no caption row while there is no usage data', async () => {
    const stores = await renderView(() => <ChatView usage />);
    act(() => {
      stores.currentContext.setState({ usage: null });
    });
    expect(document.querySelector('.aj-usage')).toBeNull();
  });
});

describe('ChatPanel usage prop', () => {
  async function renderPanel(props: React.ComponentProps<typeof ChatPanel>) {
    const { stores } = makeStores();
    await stores.currentContext.getState().startNewContext();
    stores.currentContext.setState({ usage: FULL });
    render(
      <Wrap stores={stores}>
        <ChatPanel desktopVariant="inline" open {...props} />
      </Wrap>
    );
    expect(document.querySelector('.aj-panel-chat .aj-input-dock')).toBeTruthy();
  }

  it('is off by default', async () => {
    await renderPanel({});
    expect(document.querySelector('.aj-usage')).toBeNull();
  });

  it('forwards usage to the view', async () => {
    await renderPanel({ usage: { percentage: true, cost: true } });
    expect(document.querySelector('.aj-input-dock > .aj-usage')).toBeTruthy();
    expect(screen.getByText('Context 42%')).toBeTruthy();
    expect(screen.getByText('$0.13')).toBeTruthy();
  });
});
