import dotenv from "dotenv";
import { updateWebsiteYoutube } from "./index.js";

dotenv.config({ quiet: true });

updateWebsiteYoutube().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
