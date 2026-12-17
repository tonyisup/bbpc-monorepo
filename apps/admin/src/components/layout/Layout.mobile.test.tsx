import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { expect, test, vi } from "vitest";

import Layout from "./Layout";
import { Table, TableBody, TableCell, TableRow } from "../ui/table";

vi.mock("../auth/BbpcAdminAuthContext", () => ({
  useBbpcAdminAuth: () => ({
    status: "authenticated",
    accountStatus: "ready",
    user: { isAdmin: true },
  }),
}));

// Run with MOBILE_QA=1 pnpm --filter bbpc-admin test Layout.mobile
test.runIf(process.env.MOBILE_QA === "1")(
  "wide admin tables scroll locally on phones",
  async () => {
    const markup = renderToStaticMarkup(
      <Layout>
        <Table>
          <TableBody>
            <TableRow>
              {[
                "Number",
                "Title",
                "Status",
                "Date",
                "Recording",
                "Relationships",
              ].map((heading) => (
                <TableCell key={heading}>{heading}</TableCell>
              ))}
            </TableRow>
          </TableBody>
        </Table>
      </Layout>
    );
    const { css } = await postcss([
      tailwindcss("./tailwind.config.cjs"),
    ]).process(readFileSync("src/styles/globals.css", "utf8"), {
      from: undefined,
    });
    const browser = await chromium.launch({
      channel: process.env.CHROME_CHANNEL,
    });
    try {
      const page = await browser.newPage({ isMobile: true });
      await page.setContent(
        `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>${markup}`
      );
      for (const width of [320, 390, 430]) {
        await page.setViewportSize({ width, height: 800 });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth)
        ).toBe(width);
        expect(
          await page.locator("table").evaluate((table) => {
            const container = table.parentElement!;
            container.scrollLeft = 100;
            return container.scrollLeft;
          })
        ).toBeGreaterThan(0);
      }
    } finally {
      await browser.close();
    }
  },
  20000
);
