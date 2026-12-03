import FakeTimers from '@sinonjs/fake-timers';
import { CONNECTOR_EVENTS, CONNECTOR_STATUS, WEB3AUTH_NETWORK, Web3Auth } from '@web3auth/modal';
import { type ProjectConfig, authConnector } from '@web3auth/no-modal';
import { afterEach, expect, jest, spyOn, test } from 'bun:test';

import { UnsettledSessionError } from '../operation';
import { LOGOUT_TIMEOUT_MS, SdkResources } from '../resources';

afterEach(() => jest.restoreAllMocks());

const fixture = () => {
  class ResourceSDK extends Web3Auth {
    readonly auth = authConnector()({
      coreOptions: this.coreOptions,
      analytics: this.analytics,
      projectConfig: { embeddedWalletAuth: [] } as unknown as ProjectConfig,
    });
  }
  const sdk = new ResourceSDK({
    clientId: 'test-resources',
    web3AuthNetwork: WEB3AUTH_NETWORK.SAPPHIRE_DEVNET,
    disableAnalytics: true,
  });
  const cleanup = spyOn(sdk, 'cleanup').mockResolvedValue(undefined);
  const resources = new SdkResources(sdk);
  const connector = sdk.auth;
  const connectorCleanup = spyOn(connector, 'cleanup').mockResolvedValue(undefined);
  return { sdk, cleanup, resources, connector, connectorCleanup };
};

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

test.each(['fulfilled', 'rejected'] as const)(
  'disposal waits for a shared logout after its deadline until it is %s',
  async outcome => {
    const { sdk, resources, cleanup, connector, connectorCleanup } = fixture();
    const clock = FakeTimers.install({ toFake: ['setTimeout', 'clearTimeout'] });
    const remote = Promise.withResolvers<void>();
    const initializing = Promise.withResolvers<void>();
    try {
      spyOn(connector, 'init').mockImplementation(() => initializing.promise);
      sdk.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: [connector] });
      const init = connector.init({ chainId: '0x1' });
      const start = jest.fn(() => remote.promise);
      const duplicate = jest.fn(async () => {});
      const first = resources.clearSession(start);
      expect(start).not.toHaveBeenCalled();
      expect(resources.clearSession(duplicate)).toBe(first);
      const observed = first.catch(error => error);
      await flush();
      resources.dispose();
      resources.dispose();
      clock.tick(LOGOUT_TIMEOUT_MS);
      const error = await observed;
      expect(error).toBeInstanceOf(UnsettledSessionError);
      expect(error.reason).toBe('logout');
      initializing.resolve();
      await init;
      resources.initialized();
      expect(cleanup).not.toHaveBeenCalled();
      expect(connectorCleanup).not.toHaveBeenCalled();
      expect(duplicate).not.toHaveBeenCalled();
      if (outcome === 'rejected') remote.reject(new Error('Remote unavailable'));
      else remote.resolve();
      await error.settled.catch(() => {});
      await flush();
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      remote.resolve();
      initializing.resolve();
      clock.uninstall();
    }
  }
);

test('late connector completion and late SDK completion release their newly created resources', async () => {
  const { sdk, resources, connector, cleanup, connectorCleanup } = fixture();
  const pending = Promise.withResolvers<void>();
  spyOn(connector, 'init').mockImplementation(() => pending.promise);
  sdk.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: [connector] });
  const init = connector.init({ chainId: '0x1' });
  expect(resources.authInitializing).toBe(true);
  resources.dispose();
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(connectorCleanup).toHaveBeenCalledTimes(1);
  // A connector can allocate more resources before its unabortable init finishes.
  pending.resolve();
  await init;
  expect(cleanup).toHaveBeenCalledTimes(2);
  expect(connectorCleanup).toHaveBeenCalledTimes(2);
  expect(resources.authInitializing).toBe(false);
  resources.initialized();
  expect(cleanup).toHaveBeenCalledTimes(3);
  expect(sdk.listenerCount(CONNECTOR_EVENTS.CONNECTORS_UPDATED)).toBe(0);
});

test('cleanup failure is observed even for a NOT_READY connector skipped by SDK cleanup', async () => {
  const { sdk, resources, connector, connectorCleanup } = fixture();
  const log = spyOn(console, 'error').mockImplementation(() => {});
  connectorCleanup.mockRejectedValueOnce(new Error('iframe teardown failed'));
  sdk.emit(CONNECTOR_EVENTS.CONNECTORS_UPDATED, { connectors: [connector] });
  expect(connector.status).toBe(CONNECTOR_STATUS.NOT_READY);
  resources.dispose();
  await flush();
  expect(connectorCleanup).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalledWith('Unable to release Web3Auth browser resources.');
});
