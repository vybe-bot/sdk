/**
 * Pass to `express.json({ verify: captureRawBody })` on the bot's one HTTP
 * server. Every VybeBot receiver (events and votes) then verifies signatures
 * from the captured bytes, wherever it is mounted relative to the parser.
 */
export function captureRawBody(req: { rawBody?: Buffer } | NodeJS.ReadableStream, _res: unknown, buffer: Buffer): void {
  (req as { rawBody?: Buffer }).rawBody = buffer;
}

/** The captured bytes, if a JSON parser with `captureRawBody` already read the body. */
export function capturedRawBody(req: unknown): Buffer | undefined {
  const value = (req as { rawBody?: unknown }).rawBody;
  return Buffer.isBuffer(value) ? value : undefined;
}
