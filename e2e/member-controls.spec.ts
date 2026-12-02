import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * What the plan's creator controls (#119): a limit on how many people fit (set after the plan
 * starts, #337), who is in the plan, and the invite link. Done as a user does it, with a third
 * person to be turned away and then removed.
 */

const run = randomBytes(4).toString("hex");
const person = (name: string) => ({
  name,
  email: `${name.toLowerCase()}-${run}@e2e.test`,
  password: randomBytes(12).toString("base64url"),
});
type Person = ReturnType<typeof person>;

/**
 * Sign-ups are limited to ten an hour per address, and the other specs already use most of
 * that against one server. These three people arrive from an address of their own (one reserved
 * for documentation), which is how the server sees separate visitors.
 */
const FROM = { "x-forwarded-for": "203.0.113.19" };

async function signUp(browser: Browser, who: Person, next = "/"): Promise<Page> {
  const page = await (await browser.newContext({ extraHTTPHeaders: FROM })).newPage();
  await page.goto(`/signup?next=${encodeURIComponent(next)}`);
  await page.getByLabel("Name your friends will see").fill(who.name);
  await page.getByLabel("Email").fill(who.email);
  await page.getByLabel("Password").fill(who.password);
  await page.getByRole("button", { name: "Create account" }).click();
  return page;
}

test("the creator sets a limit, removes someone and replaces the link", async ({ browser }) => {
  const creator = await signUp(browser, person("Faye"));
  await test.step("starting a plan asks for no group size", async () => {
    await expect(creator.getByLabel("Plan name")).toBeVisible();
    await expect(creator.getByText(/group size/i)).toHaveCount(0);
    await expect(creator.getByText(/at most/i)).toHaveCount(0);
  });
  await creator.getByLabel("Plan name").fill("Small table");
  await creator.getByRole("button", { name: "Start a plan" }).click();
  await expect(creator.getByRole("heading", { name: "Small table" })).toBeVisible();
  const planPath = new URL(creator.url()).pathname;
  await expect(creator.getByText("1 joined", { exact: true })).toBeVisible();

  const second = await signUp(browser, person("Gus"), planPath);
  await second.getByRole("button", { name: "Join plan" }).click();
  await expect(second.getByText("2 joined", { exact: true })).toBeVisible();

  await test.step("members who did not create the plan see no controls", async () => {
    await expect(second.getByText("Manage people and the invite link")).toHaveCount(0);
    await expect(second.getByText("Set a group size limit")).toHaveCount(0);
  });

  await test.step("once the plan exists, the creator can set a limit", async () => {
    await creator.reload();
    await creator.getByText("More", { exact: true }).click();
    await creator.getByText("Set a group size limit").click();
    await expect(creator.getByLabel("Group size limit")).toHaveValue("");
    await creator.getByLabel("Group size limit").selectOption("2");
    await creator.getByRole("button", { name: "Save" }).click();
    await expect(creator.getByText("At most 2 people can join this plan.")).toBeVisible();
    await expect(creator.getByText("2 joined · limit 2", { exact: true })).toBeVisible();
  });

  const third = await signUp(browser, person("Hana"), planPath);
  await test.step("a full plan says so instead of offering to join", async () => {
    await expect(third.getByText("This plan is full.")).toBeVisible();
    await expect(third.getByRole("button", { name: "Join plan" })).toHaveCount(0);
  });

  await test.step("clearing the limit lets the third person in", async () => {
    await creator.getByLabel("Group size limit").selectOption("");
    await creator.getByRole("button", { name: "Save" }).click();
    await expect(creator.getByText(/^No limit: anyone with the link can join/)).toBeVisible();
    await third.reload();
    await third.getByRole("button", { name: "Join plan" }).click();
    await expect(third.getByText("3 joined", { exact: true })).toBeVisible();
  });

  await test.step("the creator opens the people controls", async () => {
    await creator.reload();
    await creator.getByText("More", { exact: true }).click();
    await creator.getByText("Manage people and the invite link").click();
  });

  await test.step("removing someone asks first, then takes them out", async () => {
    await creator.getByRole("button", { name: "Remove Hana", exact: true }).click();
    await expect(creator.getByText("This cannot be undone.")).toBeVisible();
    await creator.getByRole("button", { name: "Cancel" }).click();
    await expect(creator.getByText("3 joined", { exact: true })).toBeVisible();

    await creator.getByRole("button", { name: "Remove Hana", exact: true }).click();
    await creator
      .getByRole("group", { name: /Remove Hana from this plan/ })
      .getByRole("button", { name: "Remove Hana" })
      .click();
    await expect(creator.getByText("2 joined", { exact: true })).toBeVisible();
    await third.reload();
    await expect(third.getByRole("button", { name: "Join plan" })).toBeVisible();
  });

  await test.step("replacing the link moves the plan and kills the old address", async () => {
    await creator.getByRole("button", { name: "Replace the invite link" }).click();
    await creator.getByRole("button", { name: "Replace link" }).click();
    await expect(creator).not.toHaveURL(new RegExp(`${planPath}$`));
    await expect(creator.getByRole("heading", { name: "Small table" })).toBeVisible();
    await expect(creator.getByText("2 joined", { exact: true })).toBeVisible();

    const old = await third.goto(planPath);
    expect(old?.status()).toBe(404);
    // Someone already in the plan follows it from their own list.
    await second.goto("/");
    await second.getByRole("link", { name: /Small table/ }).click();
    await expect(second.getByText("2 joined", { exact: true })).toBeVisible();
  });
});
