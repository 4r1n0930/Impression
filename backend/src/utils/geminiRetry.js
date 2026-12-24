const RETRYABLE_STATUS_CODES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const BASE_DELAY_MS = 500;

const getStatusCode = (error) =>
  Number(error?.status ?? error?.code ?? error?.error?.code);

export async function generateContentWithRetry(model, request) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await model.generateContent(request);
    } catch (error) {
      if (
        attempt >= MAX_ATTEMPTS ||
        !RETRYABLE_STATUS_CODES.has(getStatusCode(error))
      ) {
        throw error;
      }

      const delay =
        BASE_DELAY_MS * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
