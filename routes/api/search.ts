import { Handlers } from "$fresh/server.ts";
import { EthosSearchResponse } from "../../types/ethos.ts";

const ETHOS_API_BASE = "https://api.ethos.network/api/v1";

// `limit`/`offset` used to be interpolated into the outbound query string exactly
// as received, so a value like `10&query=other` injected additional upstream
// parameters. They are now coerced to bounded integers before being encoded.
const MAX_LIMIT = 50;
const MAX_OFFSET = 5_000;
// Without a timeout a hung upstream connection keeps this request alive indefinitely.
const UPSTREAM_TIMEOUT_MS = 10_000;

function boundedInt(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), 0), max);
}

function buildSearchUrl(
  query: string,
  limit: unknown,
  offset: unknown,
): string {
  const searchUrl = new URL(`${ETHOS_API_BASE}/search`);
  searchUrl.searchParams.set("query", query);
  searchUrl.searchParams.set("limit", boundedInt(limit, 10, MAX_LIMIT).toString());
  searchUrl.searchParams.set(
    "offset",
    boundedInt(offset, 0, MAX_OFFSET).toString(),
  );
  return searchUrl.toString();
}

export const handler: Handlers = {
  async GET(req) {
    const url = new URL(req.url);
    const query = url.searchParams.get("query");
    const limit = url.searchParams.get("limit") || "10";
    const offset = url.searchParams.get("offset") || "0";

    if (!query || query.length < 2 || query.length > 100) {
      return new Response(
        JSON.stringify({ 
          error: "Query must be between 2 and 100 characters" 
        }),
        { 
          status: 400,
          headers: { "Content-Type": "application/json" }
        }
      );
    }

    try {
      const searchUrl = buildSearchUrl(query, limit, offset);
      const response = await fetch(searchUrl, {
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(`Ethos API responded with status: ${response.status}`);
      }

      const data: EthosSearchResponse = await response.json();

      return new Response(
        JSON.stringify(data),
        {
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          }
        }
      );
    } catch (error) {
      console.error("Error fetching from Ethos API:", error);
      return new Response(
        JSON.stringify({
          error: "Failed to fetch data from Ethos API"
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  },

  async POST(req) {
    try {
      const body = await req.json();
      const { query, limit = "10", offset = "0" } = body;

      if (!query || typeof query !== "string" || query.length < 2 || query.length > 100) {
        return new Response(
          JSON.stringify({
            error: "Query must be between 2 and 100 characters"
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      const searchUrl = buildSearchUrl(query, limit, offset);
      const response = await fetch(searchUrl, {
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      
      if (!response.ok) {
        throw new Error(`Ethos API responded with status: ${response.status}`);
      }

      const data: EthosSearchResponse = await response.json();
      
      return new Response(
        JSON.stringify(data),
        {
          headers: { 
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          }
        }
      );
    } catch (error) {
      console.error("Error fetching from Ethos API:", error);
      return new Response(
        JSON.stringify({ 
          error: "Failed to fetch data from Ethos API" 
        }),
        { 
          status: 500,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  },
}; 