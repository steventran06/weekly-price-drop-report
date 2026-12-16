import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { gmail as createGmail } from "googleapis/build/src/apis/gmail/index.js";

import {
  authorize,
} from "../gmail/auth.js";

import {
  getOregonTmoGmailQuery,
  getWashingtonTmoGmailQuery,
} from "../gmail/queries.js";

import {
  publishBlogPost,
} from "../github/publishBlogPost.js";

import {
  publishHistoricalSnapshot,
} from "../github/publishHistoricalSnapshot.js";

import {
  publishWebsiteMarketStats,
} from "../github/publishWebsiteMarketStats.js";

import {
  saveHistoricalSnapshot,
} from "../history/saveHistoricalSnapshot.js";

import {
  downloadMarketStatsPdf,
} from "./downloadMarketStatsPdf.js";

import type {
  ExtractedMarketStats,
} from "./extractMarketStats.js";

import {
  analyzeMarketStats,
} from "./analyzeMarketStats.js";

import {
  writeMarketAnalysis,
} from "./writeMarketAnalysis.js";

import {
  generateMarketStatsContent,
} from "./generateMarketStatsContent.js";

import {
  generateMarketStatsBlog,
} from "./generateMarketStatsBlog.js";

import {
  writeMarketStatsContent,
} from "./writeMarketStatsContent.js";

import {
  sendMarketStatsReport,
} from "./sendMarketStatsReport.js";

import {
  buildWebsiteMarketStats,
  normalizeRegionReportDates,
} from "./buildWebsiteMarketStats.js";

import {
  validateRegionalMarketStats,
} from "./marketStatsHelpers.js";

import type {
  DownloadedMarketStatsPdf,
} from "./downloadMarketStatsPdf.js";

import type {
  MarketStatsRegion,
} from "./extractMarketStats.js";

dotenv.config();

function syncYoutube(): Promise<void> {
  // Release YouTube's memory before starting Gmail and PDF processing.
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const entry = fileURLToPath(new URL(`../youtube/run${extension}`, import.meta.url));

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, entry], {
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`YouTube sync exited with ${signal ?? `code ${code}`}.`));
      }
    });
  });
}

async function main(): Promise<void> {
  /*
   * YouTube sync is intentionally independent from the TMO workflow.
   * If YouTube changes its public page markup or a playlist fetch fails,
   * market stats should still continue and publish normally.
   */
  try {
    await syncYoutube();
  } catch (error) {
    console.error(
      "YouTube sync failed; continuing with market stats without changing youtube.json.",
    );
    console.error(
      error instanceof Error
        ? error.message
        : String(error),
    );
  }

  console.log(
    "================================",
  );
  console.log(
    " Oregon + Washington TMO Stats",
  );
  console.log(
    "================================",
  );

  console.log(
    "Authenticating...",
  );

  const auth =
    await authorize();

  console.log(
    "Authentication completed.",
  );

  const gmail =
    createGmail({
      version:
        "v1",
      auth,
    });

  /*
   * Download the newest report from each Gmail topic query.
   * Labels are intentionally not required because Gmail rules
   * can apply them late or occasionally miss a message.
   * A missing report is allowed; the other region can still be
   * processed and published.
   */
  const oregonPdf =
    await downloadMarketStatsPdf(
      gmail,
      {
        query:
          getOregonTmoGmailQuery(),
        region:
          "oregon",
        displayName:
          "Oregon TMO report",
      },
    );

  const washingtonPdf =
    await downloadMarketStatsPdf(
      gmail,
      {
        query:
          getWashingtonTmoGmailQuery(),
        region:
          "washington",
        displayName:
          "Washington TMO report",
      },
    );

  if (
    !oregonPdf &&
    !washingtonPdf
  ) {
    console.log("");
    console.log(
      "No Oregon or Washington TMO report was found in the configured lookback window.",
    );
    console.log(
      "Skipping weekly market stats workflow.",
    );

    return;
  }

  const oregonStats =
    await extractUsableRegionStats(
      oregonPdf,
      "oregon",
      "market-stats-oregon.json",
    );

  const washingtonStats =
    await extractUsableRegionStats(
      washingtonPdf,
      "washington",
      "market-stats-washington.json",
    );

  if (
    !oregonStats &&
    !washingtonStats
  ) {
    console.log("");
    console.log(
      "Neither regional TMO report produced a complete, publishable dataset.",
    );
    console.log(
      "The website latest.json will NOT be changed.",
    );

    return;
  }

  /*
   * Publish ONE combined latest.json.
   *
   * This avoids the second region overwriting the first
   * region in the website repository.
   */
  const combinedStats:
    ExtractedMarketStats = {
      sourcePdf:
        [
          oregonStats?.sourcePdf,
          washingtonStats?.sourcePdf,
        ]
          .filter(
            (
              value,
            ): value is string =>
              Boolean(value),
          )
          .join(", "),

      extractedAt:
        new Date()
          .toISOString(),

      markets: [
        ...(
          oregonStats?.markets ??
          []
        ),
        ...(
          washingtonStats?.markets ??
          []
        ),
      ],
    };

  const attachmentFilenames =
    [
      oregonStats
        ? oregonPdf?.filename
        : null,
      washingtonStats
        ? washingtonPdf?.filename
        : null,
    ].filter(
      (
        value,
      ): value is string =>
        Boolean(value),
    );

  const websiteMarketStats =
    buildWebsiteMarketStats(
      combinedStats,
      attachmentFilenames,
    );

  const websiteMarketStatsUrl =
    await publishWebsiteMarketStats(
      websiteMarketStats,
    );

  console.log(
    `Published combined website market stats: ${websiteMarketStatsUrl}`,
  );

  /*
   * Everything below this point remains OREGON ONLY.
   *
   * Washington rows are intentionally excluded from:
   * - historical Portland market snapshots
   * - market analysis
   * - generated blog/reel/social content
   * - the weekly market-stats email
   *
   * That preserves the behavior of the existing Portland
   * reporting workflow while still feeding WA data to the site.
   */
  if (
    !oregonStats ||
    !oregonPdf
  ) {
    console.log("");
    console.log(
      "No Oregon TMO report was available.",
    );
    console.log(
      "Washington website stats were published, but Oregon analysis/content was skipped.",
    );

    return;
  }

  const snapshotDate =
    getPortlandDate();

  const historicalSnapshot = {
    snapshotDate,

    source: {
      gmailMessageId:
        oregonPdf.messageId,

      subject:
        oregonPdf.subject,

      internalDate:
        oregonPdf.internalDate,

      attachmentFilename:
        oregonPdf.filename,

      source:
        "weekly-market-stats-workflow",
    },

    report:
      oregonStats,
  };

  const historicalPath =
    await saveHistoricalSnapshot(
      "market-stats",
      historicalSnapshot,
    );

  const historicalGitHubUrl =
    await publishHistoricalSnapshot(
      "market-stats",
      historicalPath,
    );

  console.log(
    `Published historical Oregon market stats: ${historicalGitHubUrl}`,
  );

  const analysis =
    analyzeMarketStats(
      oregonStats,
    );

  const analysisPath =
    await writeMarketAnalysis(
      analysis,
    );

  console.log("");
  console.log(
    `Saved market analysis to: ${analysisPath}`,
  );

  console.log("");
  console.log(
    "Generating Oregon market stats content...",
  );

  const generatedContent =
    await generateMarketStatsContent(
      oregonStats,
      analysis,
    );

  const blog =
    generateMarketStatsBlog(
      generatedContent,
      oregonStats,
      analysis,
    );

  const contentPaths =
    await writeMarketStatsContent(
      generatedContent,
      blog,
    );

  console.log("");
  console.log(
    "Generated Oregon market content:",
  );
  console.log(
    `- Blog: ${contentPaths.blogPath}`,
  );
  console.log(
    `- Reel: ${contentPaths.reelPath}`,
  );
  console.log(
    `- Instagram: ${contentPaths.instagramPath}`,
  );
  console.log(
    `- Google Business Post: ${contentPaths.googleBusinessPostPath}`,
  );
  console.log(
    `- YouTube: ${contentPaths.youtubePath}`,
  );
  console.log(
    `- JSON: ${contentPaths.contentJsonPath}`,
  );

  /*
   * Instagram carousel generation is intentionally non-blocking.
   * The rendered JPEGs are attached to the weekly email so they can
   * be saved to a phone and posted manually. SVG source files stay
   * local and are never attached.
   */
  let instagramImagePaths: string[] = [];

  try {
    const { generateAndMaybePublishMarketStatsInstagram } =
      await import("../social/instagram/marketStatsInstagram.js");

    const renderedInstagram =
      await generateAndMaybePublishMarketStatsInstagram(
        oregonStats,
        analysis,
        generatedContent,
      );

    instagramImagePaths =
      renderedInstagram?.imagePaths ?? [];

    if (instagramImagePaths.length > 0) {
      console.log(
        `${instagramImagePaths.length} Instagram JPEG(s) will be attached to the weekly email.`,
      );
    }
  } catch (error) {
    console.error(
      "Instagram workflow failed; continuing with the weekly market stats workflow.",
    );
    console.error(
      error instanceof Error
        ? error.message
        : String(error),
    );
  }

  console.log("");
  console.log(
    "Publishing Oregon market stats blog to website repository...",
  );

  const publishedBlogUrl =
    await publishBlogPost(
      blog,
    );

  console.log(
    `Published market stats blog: ${publishedBlogUrl}`,
  );

  console.log("");
  console.log(
    "Emailing Oregon market stats report...",
  );

  await sendMarketStatsReport(
    gmail,
    oregonStats,
    analysis,
    generatedContent,
    blog,
    instagramImagePaths,
  );

  console.log(
    "Market stats report emailed to " +
      (
        process.env.REPORT_RECIPIENT ||
        "steven@diverserg.com"
      ),
  );

  console.log("");
  console.log(
    "Market Analysis",
  );
  console.log(
    "---------------",
  );

  console.log("");
  console.log(
    "Most Competitive Single-Family Markets",
  );

  for (
    const market
    of analysis.hottestSingleFamily
  ) {
    console.log(
      `${market.rank}. ${market.area} — ` +
        `${formatInventory(
          market.monthsOfInventory,
        )}, ` +
        `${formatPercent(
          market.pendingActiveRatio,
        )} pending ratio, ` +
        `${formatDays(
          market.averageDaysOnMarketSold,
        )} DOM`,
    );
  }

  console.log("");
  console.log(
    "Strongest Single-Family Buyer Opportunities",
  );

  for (
    const market
    of analysis.strongestBuyerOpportunities
  ) {
    console.log(
      `${market.rank}. ${market.area} — ` +
        `${formatInventory(
          market.monthsOfInventory,
        )}, ` +
        `${formatPercent(
          market.pendingActiveRatio,
        )} pending ratio, ` +
        `${formatDays(
          market.averageDaysOnMarketSold,
        )} DOM`,
    );
  }

  console.log("");
  console.log(
    "Most Competitive Condo Markets",
  );

  for (
    const market
    of analysis.hottestCondoMarkets
  ) {
    console.log(
      `${market.rank}. ${market.area} — ` +
        `${formatInventory(
          market.monthsOfInventory,
        )}, ` +
        `${formatPercent(
          market.pendingActiveRatio,
        )} pending ratio, ` +
        `${formatDays(
          market.averageDaysOnMarketSold,
        )} DOM`,
    );
  }

  console.log("");
  console.log(
    "Strongest Condo Buyer Opportunities",
  );

  for (
    const market
    of analysis.strongestCondoBuyerOpportunities
  ) {
    console.log(
      `${market.rank}. ${market.area} — ` +
        `${formatInventory(
          market.monthsOfInventory,
        )}, ` +
        `${formatPercent(
          market.pendingActiveRatio,
        )} pending ratio, ` +
        `${formatDays(
          market.averageDaysOnMarketSold,
        )} DOM`,
    );
  }

  console.log("");
  console.log(
    "Largest Condo vs Single-Family Inventory Gaps",
  );

  for (
    const comparison
    of analysis.condoVsSingleFamily.slice(
      0,
      5,
    )
  ) {
    console.log(
      `${comparison.area} — ` +
        `Single Family: ${formatInventory(
          comparison.singleFamilyInventory,
        )}, ` +
        `Condo: ${formatInventory(
          comparison.condoInventory,
        )}, ` +
        `Gap: ${formatInventory(
          comparison.inventoryGap,
        )}`,
    );
  }

  console.log("");
  console.log(
    "Historical Snapshot",
  );
  console.log(
    "-------------------",
  );
  console.log(
    `Date: ${snapshotDate}`,
  );
  console.log(
    `Local: ${historicalPath}`,
  );
  console.log(
    `GitHub: ${historicalGitHubUrl}`,
  );

  console.log("");
  console.log(
    "Market stats workflow completed.",
  );
}

async function extractUsableRegionStats(
  pdf: DownloadedMarketStatsPdf | null,
  region: MarketStatsRegion,
  outputFilename: string,
): Promise<ExtractedMarketStats | null> {
  const label =
    region ===
    "oregon"
      ? "Oregon"
      : "Washington";

  if (
    !pdf
  ) {
    console.log("");
    console.log(
      `${label} TMO report was not found.`,
    );
    console.log(
      `${label} website data will be preserved if it already exists.`,
    );

    return null;
  }

  console.log("");
  console.log(
    `${label} PDF: ${pdf.filename}`,
  );

  try {
    const { extractMarketStats } = await import("./extractMarketStats.js");
    const stats =
      await extractMarketStats(
        pdf.outputPath,
        {
          region,
          outputFilename,
        },
      );

    const validation =
      validateRegionalMarketStats(
        stats,
        region,
      );

    if (
      !validation.usable
    ) {
      console.warn(
        `${label} TMO data is incomplete and will NOT replace existing website data.`,
      );

      for (
        const reason
        of validation.reasons
      ) {
        console.warn(
          `- ${reason}`,
        );
      }

      return null;
    }

    const markets =
      normalizeRegionReportDates(
        stats.markets,
        pdf.filename,
        region,
      );

    console.log(
      `${label} markets ready for website publish: ${markets.length}`,
    );

    return { ...stats, markets };
  } catch (
    error
  ) {
    console.warn(
      `Skipping this week's ${label} TMO update because the PDF could not be processed. Existing ${label} website data will be preserved.`,
    );

    if (
      error instanceof Error
    ) {
      console.warn(
        error.message,
      );
    } else {
      console.warn(
        error,
      );
    }

    return null;
  }
}

function getPortlandDate(): string {
  const parts =
    new Intl.DateTimeFormat(
      "en-CA",
      {
        timeZone:
          "America/Los_Angeles",
        year:
          "numeric",
        month:
          "2-digit",
        day:
          "2-digit",
      },
    ).formatToParts(
      new Date(),
    );

  const year =
    parts.find(
      (part) =>
        part.type ===
        "year",
    )?.value;

  const month =
    parts.find(
      (part) =>
        part.type ===
        "month",
    )?.value;

  const day =
    parts.find(
      (part) =>
        part.type ===
        "day",
    )?.value;

  if (
    !year ||
    !month ||
    !day
  ) {
    throw new Error(
      "Could not determine Portland date.",
    );
  }

  return `${year}-${month}-${day}`;
}

function formatPercent(
  value: number | null,
): string {
  if (value === null) {
    return "N/A";
  }

  return `${value}%`;
}

function formatInventory(
  value: number | null,
): string {
  if (value === null) {
    return "N/A";
  }

  return `${value} mo`;
}

function formatDays(
  value: number | null,
): string {
  if (value === null) {
    return "N/A";
  }

  return `${value}`;
}

main().catch(
  (
    error:
      unknown,
  ) => {
    console.error("");
    console.error(
      "Application failed:",
    );

    if (
      error instanceof Error
    ) {
      console.error(
        error.message,
      );
      console.error(
        error.stack,
      );
    } else {
      console.error(
        error,
      );
    }

    process.exitCode =
      1;
  },
);
