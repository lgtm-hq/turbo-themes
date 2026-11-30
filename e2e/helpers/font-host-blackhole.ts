import { type AddressInfo, createServer, type Socket } from 'node:net';
import type { Fixtures, PlaywrightWorkerArgs, PlaywrightWorkerOptions } from '@playwright/test';
import { isolatedLaunchOptions } from './isolated-browser';

/**
 * Font-host hang fixtures (#1478, #1509).
 *
 * CI runs browser tests under an egress block that does not always refuse
 * blocked requests quickly. When the Google Fonts hosts hang instead, page
 * `load` never fires and every test that navigates times out.
 *
 * These worker fixtures make Chromium resolve the font hosts to a local TCP
 * server that accepts connections and never answers, so their requests hang
 * below Playwright routing, the way a host that drops packets does. The
 * mapping goes ahead of the config's isolating resolver rules (#1516), which
 * stay in force for every other host. A route
 * registered in the test would outrank the isolating fixture's context
 * route and so could not show that the fixture protects the test.
 *
 * Use with `test.extend<object, BlackholeWorkerFixtures>(fontHostBlackhole)`.
 */

/** Hosts the theme CSS and site pages load web fonts from. */
export const FONT_HOSTS: readonly string[] = ['fonts.googleapis.com', 'fonts.gstatic.com'];

export type BlackholeWorkerFixtures = {
  /** Port of a local server that accepts connections and never answers. */
  blackholePort: number;
};

export const fontHostBlackhole: Fixtures<
  object,
  BlackholeWorkerFixtures,
  object,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> = {
  blackholePort: [
    // Playwright requires the first fixture argument to be a destructuring
    // pattern; `browserName` is read only to satisfy that.
    async ({ browserName: _browserName }, use) => {
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
      });
      // Port 0 lets the OS pick a free port, so parallel runs on one machine
      // cannot collide.
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      try {
        await use((server.address() as AddressInfo).port);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    { scope: 'worker' },
  ],

  launchOptions: [
    async ({ launchOptions, blackholePort }, use) => {
      await use(
        isolatedLaunchOptions(
          launchOptions,
          FONT_HOSTS.map((host) => ({ host, port: blackholePort }))
        )
      );
    },
    { scope: 'worker' },
  ],
};
