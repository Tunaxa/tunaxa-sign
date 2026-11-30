import type { IncomingMessage } from "node:http";
import morgan from "morgan";
import { maskHexTokens } from "@axa-sign/shared";

const ACCESS_LOG_FORMAT =
  ':remote-addr - :remote-user [:date[clf]] ":method :masked-url HTTP/:http-version" :status :res[content-length] ":masked-referrer" ":user-agent"';

morgan.token("masked-url", (req) => {
  const originalUrl = (req as IncomingMessage & { originalUrl?: string }).originalUrl;
  return maskHexTokens(originalUrl ?? req.url ?? "");
});

morgan.token("masked-referrer", (req) => {
  const referrer = req.headers.referer ?? req.headers.referrer ?? "";
  return maskHexTokens(Array.isArray(referrer) ? referrer.join(", ") : referrer);
});

export function createAccessLogger(
  stream: NodeJS.WritableStream = process.stdout
) {
  return morgan(ACCESS_LOG_FORMAT, { stream });
}
