#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// --- Configuration ---
const EMONCMS_URL = process.env.EMONCMS_URL || "http://192.168.1.250/emoncms";
const EMONCMS_APIKEY = process.env.EMONCMS_APIKEY;

if (!EMONCMS_APIKEY) {
  console.error("EMONCMS_APIKEY environment variable is required");
  process.exit(1);
}

// --- API helper ---
async function emoncmsGet<T = unknown>(
  endpoint: string,
  params: Record<string, string | number | undefined> = {}
): Promise<T> {
  const url = new URL(`${EMONCMS_URL}/${endpoint}`);
  url.searchParams.set("apikey", EMONCMS_APIKEY!);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url.toString());
  if (!response.ok) {
    throw new Error(
      `EmonCMS API error: ${response.status} ${response.statusText}`
    );
  }

  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

// --- Types ---
interface Feed {
  id: string;
  userid: string;
  name: string;
  tag: string;
  public: string;
  size: string;
  engine: string;
  processList: string;
  unit: string;
  time: number;
  value: number;
}

interface Input {
  id: string;
  nodeid: string;
  name: string;
  description: string;
  processList: string;
  time: number;
  value: number;
}

interface FeedMeta {
  id: number;
  start_time: number;
  interval: number;
  npoints: number;
}

// --- MCP Server ---
const server = new McpServer({
  name: "emoncms",
  version: "1.0.0",
});

// === TOOLS ===

server.tool(
  "feed_list",
  "List all feeds with current values, units, and metadata",
  {},
  async () => {
    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const summary = feeds.map((f) => ({
      id: f.id,
      name: f.name,
      tag: f.tag,
      unit: f.unit,
      value: f.value,
      lastUpdated: new Date(f.time * 1000).toISOString(),
    }));
    return {
      content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
    };
  }
);

server.tool(
  "feed_value",
  "Get the current value of a specific feed",
  { id: z.number().describe("Feed ID") },
  async ({ id }) => {
    const value = await emoncmsGet<string>("feed/value.json", { id });
    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const feed = feeds.find((f) => f.id === String(id));
    return {
      content: [
        {
          type: "text",
          text: feed
            ? `${feed.name}: ${value} ${feed.unit}`
            : `Feed ${id}: ${value}`,
        },
      ],
    };
  }
);

server.tool(
  "feed_fetch",
  "Get current values for multiple feeds at once",
  { ids: z.array(z.number()).describe("Array of feed IDs") },
  async ({ ids }) => {
    const values = await emoncmsGet<number[]>("feed/fetch.json", {
      ids: ids.join(","),
    });
    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const results = ids.map((id, i) => {
      const feed = feeds.find((f) => f.id === String(id));
      return {
        id,
        name: feed?.name || `Feed ${id}`,
        unit: feed?.unit || "",
        value: values[i],
      };
    });
    return {
      content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
    };
  }
);

server.tool(
  "feed_data",
  "Get historical time-series data from a feed. Returns array of [timestamp_ms, value] pairs.",
  {
    id: z.number().describe("Feed ID"),
    start: z
      .string()
      .describe(
        "Start time - ISO 8601 string (e.g. '2024-01-01T00:00:00Z') or relative like '-24h', '-7d'"
      ),
    end: z
      .string()
      .optional()
      .describe("End time - ISO 8601 or relative. Defaults to now."),
    interval: z
      .number()
      .optional()
      .describe(
        "Interval between data points in seconds (e.g. 60, 600, 3600). Default: 600 (10 min)"
      ),
  },
  async ({ id, start, end, interval }) => {
    const startMs = parseTime(start);
    const endMs = end ? parseTime(end) : Date.now();
    const intv = interval || 600;

    const data = await emoncmsGet<[number, number | null][]>(
      "feed/data.json",
      {
        id,
        start: startMs,
        end: endMs,
        interval: intv,
      }
    );

    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const feed = feeds.find((f) => f.id === String(id));

    // Summarize if too many points
    const validPoints = data.filter(([, v]) => v !== null) as [
      number,
      number,
    ][];
    let summary = "";
    if (validPoints.length > 0) {
      const values = validPoints.map(([, v]) => v);
      const min = Math.min(...values);
      const max = Math.max(...values);
      const avg = values.reduce((a, b) => a + b, 0) / values.length;
      summary = `\nSummary: min=${min.toFixed(2)}, max=${max.toFixed(2)}, avg=${avg.toFixed(2)}, points=${validPoints.length}`;
    }

    return {
      content: [
        {
          type: "text",
          text: `Feed: ${feed?.name || id} (${feed?.unit || ""})\nPeriod: ${new Date(startMs).toISOString()} to ${new Date(endMs).toISOString()}\nInterval: ${intv}s${summary}\n\nData (last 20 points):\n${data
            .slice(-20)
            .map(
              ([t, v]) =>
                `  ${new Date(t).toISOString()}: ${v !== null ? v : "null"}`
            )
            .join("\n")}`,
        },
      ],
    };
  }
);

server.tool(
  "feed_average",
  "Get averaged data over time intervals (useful for hourly/daily averages)",
  {
    id: z.number().describe("Feed ID"),
    start: z
      .string()
      .describe("Start time - ISO 8601 or relative like '-24h', '-7d'"),
    end: z.string().optional().describe("End time. Defaults to now."),
    interval: z
      .number()
      .describe("Averaging interval in seconds (e.g. 3600 for hourly)"),
  },
  async ({ id, start, end, interval }) => {
    const startMs = parseTime(start);
    const endMs = end ? parseTime(end) : Date.now();

    const data = await emoncmsGet<[number, number | null][]>(
      "feed/average.json",
      {
        id,
        start: startMs,
        end: endMs,
        interval,
      }
    );

    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const feed = feeds.find((f) => f.id === String(id));

    return {
      content: [
        {
          type: "text",
          text: `Feed: ${feed?.name || id} (${feed?.unit || ""})\nAverages (interval: ${interval}s):\n${data
            .map(
              ([t, v]) =>
                `  ${new Date(t).toISOString()}: ${v !== null ? Number(v).toFixed(2) : "null"}`
            )
            .join("\n")}`,
        },
      ],
    };
  }
);

server.tool(
  "feed_daily",
  "Get daily data points (aligned to timezone). Ideal for daily kWh consumption.",
  {
    id: z.number().describe("Feed ID"),
    start: z
      .string()
      .describe("Start time - ISO 8601 or relative like '-7d', '-30d'"),
    end: z.string().optional().describe("End time. Defaults to now."),
  },
  async ({ id, start, end }) => {
    const startMs = parseTime(start);
    const endMs = end ? parseTime(end) : Date.now();

    const data = await emoncmsGet<[number, number | null][]>(
      "feed/data.json",
      {
        id,
        start: startMs,
        end: endMs,
        mode: "daily",
      }
    );

    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const feed = feeds.find((f) => f.id === String(id));

    return {
      content: [
        {
          type: "text",
          text: `Feed: ${feed?.name || id} (${feed?.unit || ""})\nDaily values:\n${data
            .map(
              ([t, v]) =>
                `  ${new Date(t).toLocaleDateString()}: ${v !== null ? Number(v).toFixed(2) : "null"}`
            )
            .join("\n")}`,
        },
      ],
    };
  }
);

server.tool(
  "feed_meta",
  "Get feed metadata including start time, data interval, and number of data points",
  { id: z.number().describe("Feed ID") },
  async ({ id }) => {
    const meta = await emoncmsGet<FeedMeta>("feed/getmeta.json", { id });
    const feeds = await emoncmsGet<Feed[]>("feed/list.json");
    const feed = feeds.find((f) => f.id === String(id));
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              name: feed?.name,
              unit: feed?.unit,
              startTime: new Date(meta.start_time * 1000).toISOString(),
              interval: `${meta.interval}s`,
              dataPoints: meta.npoints,
              sizeBytes: feed?.size,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.tool(
  "input_list",
  "List all inputs with current values, grouped by node",
  {},
  async () => {
    const inputs = await emoncmsGet<Input[]>("input/list.json");
    const byNode: Record<string, { name: string; value: number }[]> = {};
    for (const inp of inputs) {
      if (!byNode[inp.nodeid]) byNode[inp.nodeid] = [];
      byNode[inp.nodeid].push({ name: inp.name, value: inp.value });
    }
    return {
      content: [{ type: "text", text: JSON.stringify(byNode, null, 2) }],
    };
  }
);

server.tool(
  "input_get",
  "Get inputs for a specific node",
  { node: z.string().describe("Node name (e.g. 'emonpi', 'emontx3')") },
  async ({ node }) => {
    const data = await emoncmsGet<Record<string, unknown>>(
      `input/get/${node}`
    );
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// --- Time parsing helper ---
function parseTime(input: string): number {
  // Relative time: -24h, -7d, -30m
  const relMatch = input.match(/^-(\d+)(m|h|d)$/);
  if (relMatch) {
    const amount = parseInt(relMatch[1]);
    const unit = relMatch[2];
    const ms =
      unit === "m"
        ? amount * 60 * 1000
        : unit === "h"
          ? amount * 3600 * 1000
          : amount * 86400 * 1000;
    return Date.now() - ms;
  }

  // ISO 8601 or unix timestamp
  const ts = Date.parse(input);
  if (!isNaN(ts)) return ts;

  // Try as unix seconds
  const num = Number(input);
  if (!isNaN(num)) return num > 1e12 ? num : num * 1000;

  throw new Error(
    `Cannot parse time: "${input}". Use ISO 8601, relative (-24h, -7d), or unix timestamp.`
  );
}

// --- Start server ---
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
