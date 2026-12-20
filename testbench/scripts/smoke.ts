// oxlint-disable no-await-in-loop -- the bench drives the devices one step at a time, and each check must follow the action it checks
import { chromium } from "playwright-core";
import type { Browser } from "playwright-core";

import { DEVTOOLS, sleep } from "./bench.ts";

const findSettingsWindow = async (browser: Browser) => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    for (const page of browser
      .contexts()
      .flatMap((context) => context.pages())) {
      const title = await page.title();

      if (title.startsWith("Settings")) {
        return page;
      }
    }

    await sleep(250);
  }

  throw new Error("the Settings window did not open");
};

let failed = false;

for (const [name, port] of Object.entries(DEVTOOLS)) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);

  const page = browser
    .contexts()
    .flatMap((context) => context.pages())
    .find((p) => p.url().includes("index.html"));

  if (!page) {
    throw new Error(`device ${name}: no vault window open`);
  }

  const trustOnFirstStart = page.getByRole("button", {
    name: "Trust author and enable plugins",
  });

  if (await trustOnFirstStart.isVisible()) {
    await trustOnFirstStart.click();
  }

  const loaded = await page.evaluate(async () => {
    const { plugins } = window.app;

    if (!plugins.isEnabled()) {
      await plugins.setEnable(true);
    }

    await plugins.enablePluginAndSave("red-sync");
    const { app } = window;
    app.setting.open();
    app.setting.openTabById("red-sync");

    return Boolean(plugins.plugins["red-sync"]);
  });

  const settingsInItsOwnWindow = await findSettingsWindow(browser);
  await settingsInItsOwnWindow.getByText("Set up sync").waitFor();
  await settingsInItsOwnWindow.screenshot({ path: `out/${name}.png` });
  console.log(`device ${name}: Red Sync ${loaded ? "loaded" : "NOT loaded"}`);
  failed ||= !loaded;
}

process.exit(failed ? 1 : 0);
