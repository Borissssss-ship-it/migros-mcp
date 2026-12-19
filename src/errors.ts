// Errors whose message is meant for Claude. Anything else is shown redacted.
export class ValidationError extends Error {
  override name = "ValidationError";
}

export class RateLimitError extends Error {
  override name = "RateLimitError";
  constructor(retryAfterSeconds: number) {
    super(`Too many tool calls. Try again in ${retryAfterSeconds} seconds.`);
  }
}
