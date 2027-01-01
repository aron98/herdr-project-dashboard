/**
 * The web board at its outside address (`web_url`, §13.2): the engine on
 * loopback behind an HTTPS proxy, as `tailscale serve` is. A browser signs
 * in there, moves a ticket and sees changes made elsewhere as they happen.
 */
import { expect, type Page, test } from "@playwright/test";
import { PROXY_URL } from "./fixture.ts";
import { createProject, createTicket, isPhone, signIn } from "./support.ts";

test.use({ baseURL: PROXY_URL, ignoreHTTPSErrors: true });

function columnOf(page: Page, key: string): Promise<string | null> {
  return page
    .getByTestId(`card-${key}`)
    .evaluate((card) => card.closest<HTMLElement>("[data-column]")?.dataset.column ?? null);
}

test("signs in, moves a ticket and follows changes live", async ({ page, request, context }) => {
  const slug = await createProject(request);
  const first = await createTicket(request, slug, { title: "Move me" });
  const sockets: string[] = [];
  page.on("websocket", (socket) => {
    socket.on("framereceived", () => sockets.push(socket.url()));
  });

  await signIn(page);
  const [cookie] = await context.cookies();
  expect(cookie?.name).toBe(`__Host-board_session_${new URL(PROXY_URL).port}`);
  expect(cookie?.secure).toBe(true);

  await page.goto(`/projects/${slug}`);
  await page.getByRole("button", { name: `Actions for ${first}` }).click();
  await page
    .getByRole("menu", { name: `${first} actions` })
    .getByRole("menuitem", { name: "Refined" })
    .click();
  if (isPhone(page)) await page.getByTestId("tab-refined").click();
  await expect.poll(() => columnOf(page, first)).toBe("refined");

  // Made elsewhere: it shows without a reload, through the WebSocket.
  if (isPhone(page)) await page.getByTestId("tab-todo").click();
  const second = await createTicket(request, slug, { title: "Made elsewhere" });
  await expect(page.getByTestId(`card-${second}`)).toBeVisible();
  expect(sockets).toContain(`${PROXY_URL.replace("https:", "wss:")}/v1/events/ws`);
});
