import type { Express } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

export async function startServer(app: Express) {
  const { getRedisConnection } = await import("@axa-sign/queue");
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      const redis = getRedisConnection();
      await redis.quit().catch(() => redis.disconnect());
    },
  };
}
