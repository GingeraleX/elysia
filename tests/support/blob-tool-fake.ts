/**
 * A Weaviate that stores tenant config blobs and does nothing else.
 *
 * The operator tools that merge a patch into the stored configs talk to
 * Weaviate's REST API directly: they read the blob, change one part of it and
 * write it back. This fake is that conversation, so the tools can be tested
 * without a Weaviate.
 *
 * It is deliberately dumb: it stores what it is given, verbatim. That is the
 * point. A tool that copies the blob keeps the credential in it encrypted; a
 * tool that rebuilds it does not. The fake never encrypts, so a test can see
 * exactly what the tool wrote.
 */

export interface BlobRow {
  /** The Weaviate object id. */
  id: string;
  /** The tenant the row belongs to. */
  tenant_id: string;
  /** The stored settings blob, as it sits in the database. */
  settings_json: string;
}

export interface RecordedBlobRequest {
  method: string;
  path: string;
  body: string;
}

export interface BlobToolFake {
  /** The base URL the tool under test talks to. */
  url: string;
  /** The rows the fake holds; a write updates the row it belongs to. */
  rows: BlobRow[];
  /** Every request the fake received. */
  requests: RecordedBlobRequest[];
  /** The requests that wrote a blob. */
  writes(): RecordedBlobRequest[];
  stop(): void;
}

/** Start a fake Weaviate that serves the stored tenant config blobs. */
export function startBlobToolFake(rows: BlobRow[]): BlobToolFake {
  const requests: RecordedBlobRequest[] = [];

  const server = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const body = req.method === "GET" ? "" : await req.text();
      requests.push({ method: req.method, path: url.pathname, body });

      if (req.method === "GET") {
        return Response.json({
          objects: rows.map((row) => ({
            id: row.id,
            properties: {
              tenant_id: row.tenant_id,
              settings_json: row.settings_json,
            },
          })),
        });
      }

      const written = JSON.parse(body || "{}") as { properties?: { settings_json?: string } };
      const id = url.pathname.split("/").pop() ?? "";
      const row = rows.find((candidate) => candidate.id === id);
      if (row && typeof written.properties?.settings_json === "string") {
        row.settings_json = written.properties.settings_json;
      }
      return Response.json({ id });
    },
  });

  return {
    url: `http://localhost:${server.port}`,
    rows,
    requests,
    writes: () => requests.filter((request) => request.method === "PATCH"),
    stop: () => {
      void server.stop(true);
    },
  };
}
