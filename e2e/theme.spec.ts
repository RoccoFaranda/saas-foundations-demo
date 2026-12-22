import { test, expect, type Page } from "@playwright/test";

const PUBLIC_THEME_TOGGLE_TEST_ID = "theme-toggle-desktop";

async function dismissConsentBanner(page: Page) {
  const runtimeResponse = await page.request.get("/api/consent");
  expect(runtimeResponse.ok()).toBe(true);
  const { hasNonEssentialServices } = (await runtimeResponse.json()) as {
    hasNonEssentialServices: boolean;
  };
  expect(typeof hasNonEssentialServices).toBe("boolean");

  const bannerTitle = page.getByText("Cookie choices", { exact: true });
  if (hasNonEssentialServices) {
    await expect(bannerTitle).toBeVisible();
    const saveResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/consent") && response.request().method() === "POST"
    );
    await page.getByRole("button", { name: "Reject all", exact: true }).click();
    expect((await saveResponse).ok()).toBe(true);
  }

  await expect(bannerTitle).toHaveCount(0);
  await expect(page.locator("html")).not.toHaveAttribute("style", /--consent-banner-offset/);
  await page.mouse.move(0, 0);
}

async function expectPageScreenshot(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: "instant" }));
  await expect(page).toHaveScreenshot(name, {
    animations: "disabled",
    caret: "hide",
    fullPage: false,
    maxDiffPixelRatio: 0.015,
  });
}

test.describe("Theme toggle", () => {
  test("switches to dark theme and adds dark class to html", async ({ page }) => {
    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);
    await expect(themeToggle).toBeVisible();

    // Select dark theme
    await themeToggle.selectOption("dark");

    // Assert html has dark class
    await expect(page.locator("html")).toHaveClass(/dark/);
  });

  test("switches to light theme and removes dark class from html", async ({ page }) => {
    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);

    // First set to dark
    await themeToggle.selectOption("dark");
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Then switch to light
    await themeToggle.selectOption("light");

    // Assert html does not have dark class
    await expect(page.locator("html")).not.toHaveClass(/dark/);
  });

  test("persists theme selection across page reload", async ({ page }) => {
    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);

    // Select dark theme
    await themeToggle.selectOption("dark");
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Reload the page
    await page.reload();

    // Assert dark class persists after reload
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Assert the select still shows dark as selected
    await expect(page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID)).toHaveValue("dark");
  });

  test("system theme respects OS dark mode preference", async ({ page }) => {
    // Emulate dark color scheme (OS preference)
    await page.emulateMedia({ colorScheme: "dark" });

    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);

    // Select system theme
    await themeToggle.selectOption("system");

    // Assert html has dark class (following OS preference)
    await expect(page.locator("html")).toHaveClass(/dark/);
  });

  test("system theme respects OS light mode preference", async ({ page }) => {
    // Emulate light color scheme (OS preference)
    await page.emulateMedia({ colorScheme: "light" });

    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);

    // Select system theme
    await themeToggle.selectOption("system");

    // Assert html does not have dark class (following OS preference)
    await expect(page.locator("html")).not.toHaveClass(/dark/);
  });

  test("home page visual baselines remain stable in light and dark @landing-ui @visual @visual-landing", async ({
    page,
  }) => {
    await page.goto("/");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);
    await expect(themeToggle).toBeVisible();
    await expect(page.locator("main")).toBeVisible();

    await dismissConsentBanner(page);

    await themeToggle.selectOption("light");
    await expectPageScreenshot(page, "home-light.png");

    await themeToggle.selectOption("dark");
    await expectPageScreenshot(page, "home-dark.png");
  });

  test("demo page visual baselines remain stable in light and dark @visual @visual-demo", async ({
    page,
  }) => {
    await page.goto("/demo");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);
    await expect(themeToggle).toBeVisible();
    await expect(page.locator("main")).toBeVisible();
    await expect(page.getByTestId("items-table")).toBeVisible();

    await dismissConsentBanner(page);

    await themeToggle.selectOption("light");
    await expectPageScreenshot(page, "demo-light.png");

    await themeToggle.selectOption("dark");
    await expectPageScreenshot(page, "demo-dark.png");
  });

  test("technical page visual baselines remain stable in light and dark @visual @visual-technical", async ({
    page,
  }) => {
    await page.goto("/technical");

    const themeToggle = page.getByTestId(PUBLIC_THEME_TOGGLE_TEST_ID);
    await expect(themeToggle).toBeVisible();
    await expect(page.locator("main")).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 1, name: "Proof for the boring parts that matter." })
    ).toBeVisible();

    await dismissConsentBanner(page);

    await themeToggle.selectOption("light");
    await expectPageScreenshot(page, "technical-light.png");

    await themeToggle.selectOption("dark");
    await expectPageScreenshot(page, "technical-dark.png");
  });
});
