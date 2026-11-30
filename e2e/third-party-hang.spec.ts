import { type AddressInfo, createServer, type Socket } from 'node:net';
import { test as base, expect } from './fixtures';

/**
 * Font-host hang regression (#1478).
 *
 * CI runs browser tests under an egress block that does not always refuse
 * blocked requests quickly. When the Google Fonts hosts hang instead, page
 * `load` never fires and every test that navigates times out.
 *
 * Chromium resolves the font hosts to a local TCP server that accepts
 * connections and never answers, so their requests hang below Playwright
 * routing, the way a host that drops packets does. A route registered in
 * the test would outrank the fixture's context route and so could not show
 * that the fixture protects the test.
 */

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

type WorkerFixtures = {
  /** Port of a local server that accepts connections and never answers. */
  blackholePort: number;
};

const test = base.extend<object, WorkerFixtures>({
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
      const rules = FONT_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${blackholePort}`).join(', ');
      await use({
        ...launchOptions,
        args: [...(launchOptions.args ?? []), `--host-resolver-rules=${rules}`],
      });
    },
    { scope: 'worker' },
  ],
});

test.describe('Font hosts hanging @smoke @a11y', () => {
  test('home page reaches load', async ({ page }) => {
    await page.goto('/');

    await expect(page.locator('body')).toBeVisible();
  });
});
