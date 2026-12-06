import http from "http";

export async function startHangingEmbeddingServer(
  respond: (res: http.ServerResponse) => void = () => {},
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => respond(res));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not determine hanging embedding server address");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}
