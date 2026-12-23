#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import {
  clip,
  findRepos,
  git,
  resolveInside,
  resolveRoot,
  visibleFiles,
} from "./repos.ts";

// stdout carries the MCP messages, so anything for humans must use console.error.
let roots: string[] = [];
try {
  roots = process.argv.slice(2).map(resolveRoot);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
if (roots.length === 0) {
  console.error(
    "Usage: node dist/index.js <folder with your repos> [more folders]",
  );
  process.exit(1);
}

const server = new McpServer(
  { name: "local-repos", version: "1.0.0" },
  {
    instructions:
      "Read-only access to the user's local git repositories. " +
      "Call list_repos first, then use those names in the other tools.",
  },
);

const annotations = { readOnlyHint: true, openWorldHint: false };
const repo = z.string().describe("Repository name from list_repos");
const text = (value: string) => ({
  content: [{ type: "text" as const, text: clip(value) }],
});
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function repoPath(name: string): string {
  const repos = findRepos(roots);
  const found = repos.get(name);
  if (!found)
    throw new Error(
      `Unknown repo '${name}'. Available: ${[...repos.keys()].join(", ") || "none"}`,
    );
  return found;
}

/** Run a job for every repo, a few at a time, keeping the order. */
async function forEachRepo(
  repos: Map<string, string>,
  job: (name: string, dir: string) => Promise<string[]>,
) {
  const entries = [...repos];
  const lines: string[] = [];
  for (let i = 0; i < entries.length; i += 8) {
    const batch = await Promise.all(
      entries.slice(i, i + 8).map(([name, dir]) => job(name, dir)),
    );
    lines.push(...batch.flat());
  }
  return lines;
}

server.registerTool(
  "list_repos",
  {
    description: "List every local git repository with its current branch.",
    inputSchema: z.object({}),
    annotations,
  },
  async () => {
    const lines = await forEachRepo(findRepos(roots), async (name, dir) => {
      try {
        const branch = (await git(dir, ["branch", "--show-current"])).trim();
        return [`${name}  [${branch || "detached HEAD"}]`];
      } catch (error) {
        return [`${name}  [unreadable: ${message(error)}]`];
      }
    });
    return text(
      lines.join("\n") ||
        "No git repositories found under the configured folders.",
    );
  },
);

server.registerTool(
  "list_files",
  {
    description: "List files in a repo.",
    inputSchema: z.object({
      repo,
      pattern: z
        .string()
        .optional()
        .describe("Optional filter, e.g. 'src' or '*.ts'"),
    }),
    annotations,
  },
  async ({ repo, pattern }) => {
    const files = await visibleFiles(repoPath(repo), pattern);
    return text(files.join("\n") || "No matching files.");
  },
);

server.registerTool(
  "read_file",
  {
    description: "Read a text file from a repo, with line numbers.",
    inputSchema: z.object({
      repo,
      path: z.string().describe("File path relative to the repo"),
      start_line: z.number().int().min(1).default(1),
      max_lines: z.number().int().min(1).default(800),
    }),
    annotations,
  },
  async ({ repo, path, start_line, max_lines }) => {
    const dir = repoPath(repo);
    const { full, relative } = resolveInside(dir, path);
    const allowed =
      relative !== "" &&
      (await visibleFiles(dir, `:(literal)${relative}`)).includes(relative);
    const data = allowed
      ? await readFile(full).catch(() => undefined)
      : undefined;
    if (!data) throw new Error("File not found, or ignored by git.");
    if (data.subarray(0, 8000).includes(0))
      throw new Error("That is a binary file.");

    const lines = data
      .toString("utf8")
      .replace(/\r?\n$/, "")
      .split(/\r?\n/);
    const body = lines
      .slice(start_line - 1, start_line - 1 + max_lines)
      .map((line, i) => `${start_line + i}\t${line}`);
    return text([`${relative} (${lines.length} lines)`, ...body].join("\n"));
  },
);

server.registerTool(
  "search_code",
  {
    description:
      "Search file contents, ignoring case. Leave repo out to search all repos.",
    inputSchema: z.object({
      query: z.string().min(1),
      repo: repo.optional(),
      regex: z
        .boolean()
        .default(false)
        .describe("Treat query as an extended regular expression"),
    }),
    annotations,
  },
  async ({ query, repo, regex }) => {
    const targets = repo ? new Map([[repo, repoPath(repo)]]) : findRepos(roots);
    const args = [
      "grep",
      "-n",
      "-I",
      "-i",
      "--untracked",
      "--no-textconv",
      "--max-count=20",
    ];
    const lines = await forEachRepo(targets, async (name, dir) => {
      try {
        const out = await git(
          dir,
          [...args, regex ? "-E" : "-F", "-e", query],
          [0, 1],
        ); // 1 = no matches
        return out
          .split("\n")
          .filter(Boolean)
          .map((line) => `${name}: ${line.slice(0, 300)}`);
      } catch (error) {
        if (repo || regex) throw error;
        return [`${name}: (skipped: ${message(error)})`];
      }
    });
    return text(lines.join("\n") || "No matches.");
  },
);

server.registerTool(
  "git_status",
  {
    description:
      "Show the branch, changed files and uncommitted diff of a repo.",
    inputSchema: z.object({ repo }),
    annotations,
  },
  async ({ repo }) => {
    const dir = repoPath(repo);
    const status = await git(dir, ["status", "--short", "--branch"]);
    const diff = await git(dir, ["diff", "--no-ext-diff", "--no-textconv"]);
    return text(`${status}\n${diff}`);
  },
);

server.registerTool(
  "git_log",
  {
    description: "Show recent commits: hash, date, author and subject.",
    inputSchema: z.object({
      repo,
      count: z.number().int().min(1).max(200).default(20),
    }),
    annotations,
  },
  async ({ repo, count }) =>
    text(
      await git(repoPath(repo), [
        "log",
        `-${count}`,
        "--date=short",
        "--format=%h %ad %an: %s",
      ]),
    ),
);

await server.connect(new StdioServerTransport());
console.error(`local-repos: watching ${roots.join(", ")}`);
