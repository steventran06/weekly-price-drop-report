import OpenAI from "openai";

const DEFAULT_MODEL = "gpt-6.1-terra";

export function createOpenAIClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is missing. Add it to the root .env file.",
    );
  }

  return new OpenAI({
    apiKey,
  });
}

export function getOpenAIModel(override?: string): string {
  const configuredModel = override?.trim() || process.env.OPENAI_MODEL?.trim();

  // Existing deployments may still explicitly pin the retired model.
  if (
    configuredModel === "gpt-5-mini" ||
    configuredModel === "gpt-5-mini-2025-08-07"
  ) {
    return DEFAULT_MODEL;
  }

  return configuredModel || DEFAULT_MODEL;
}
