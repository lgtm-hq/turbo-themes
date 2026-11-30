import { createServer, type Server, type Socket } from 'node:net';
import { expect, test } from './fixtures';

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

/** Port of the never-answering server. */
const BLACKHOLE_PORT = 4179;

test.use({
  launchOptions: {
    args: [
      `--host-resolver-rules=${FONT_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${BLACKHOLE_PORT}`).join(', ')}`,
    ],
  },
});

const sockets = new Set<Socket>();
let blackhole: Server;

test.beforeAll(async () => {
  blackhole = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => blackhole.listen(BLACKHOLE_PORT, '127.0.0.1', resolve));
});

test.afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => blackhole.close(() => resolve()));
});

test.describe('Font hosts hanging @smoke @a11y', () => {
  test('home page reaches load', async ({ page }) => {
    await page.goto('/');

    await expect(page.locator('body')).toBeVisible();
  });
});
