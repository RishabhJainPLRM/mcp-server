import { execFile } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const MAX_DEPTH = 4; // how many folder levels below each root to look for repos
const MAX_CHARS = 60_000; // cap on the size of any single answer
const SKIP = new Set([
  "node_modules",
  "venv",
  "__pycache__",
  "vendor",
  "target",
  "dist",
  "build",
]);

/** Turn a command-line argument into a real folder path, or throw. */
export function resolveRoot(arg: string): string {
  const expanded = arg.replace(/^~(?=$|[\\/])/, homedir());
  const root = realpathSync(path.resolve(expanded));
  if (!statSync(root).isDirectory()) throw new Error(`${arg} is not a folder`);
  return root;
}

const toPosix = (p: string) => p.split(path.sep).join("/");

/** Scans on every call, so newly cloned repos appear without a restart. */
export function findRepos(roots: string[]): Map<string, string> {
  const found = new Map<string, string>();
  const seen = new Set<string>();

  const walk = (root: string, folder: string, depth: number) => {
    if (seen.has(folder)) return; // the roots overlap
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return; // no permission to read this folder
    }
    // .git is a folder in a normal repo and a file in a worktree
    if (entries.some((e) => e.name === ".git")) {
      seen.add(folder);
      const name =
        toPosix(path.relative(root, folder)) || path.basename(folder);
      found.set(found.has(name) ? toPosix(folder) : name, folder);
      return;
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIP.has(e.name)) {
        walk(root, path.join(folder, e.name), depth + 1);
      }
    }
  };

  for (const root of roots) walk(root, root, 0);
  return new Map([...found].sort(([a], [b]) => a.localeCompare(b)));
}

/** Run git without a shell, so arguments can never be run as commands. */
export function git(
  repo: string,
  args: string[],
  okCodes: number[] = [0],
): Promise<string> {
  // fsmonitor is disabled so a repo's own config can't launch a program.
  const fixed = [
    "--no-pager",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotepath=false",
  ];
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...fixed, ...args],
      {
        cwd: repo,
        timeout: 30_000,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (typeof error.code === "number" && okCodes.includes(error.code))
          return resolve(stdout);
        if (error.code === "ENOENT")
          return reject(
            new Error("git was not found. Is it installed and on PATH?"),
          );
        if (String(error.code) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          return reject(
            new Error("The result is too large; try a narrower request"),
          );
        }
        if (error.killed)
          return reject(
            new Error(
              "git took longer than 30 seconds; try a narrower request",
            ),
          );
        reject(new Error(stderr.trim() || error.message));
      },
    );
    child.stdin?.end();
  });
}

export function clip(text: string): string {
  if (text.length <= MAX_CHARS) return text;
  return `${text.slice(0, MAX_CHARS)}\n[truncated: narrow the request to see the rest]`;
}

/** Files git tracks or would track. Anything in .gitignore is left out. */
export async function visibleFiles(
  repo: string,
  pathspec?: string,
): Promise<string[]> {
  const args = [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
  ];
  const out = await git(repo, pathspec ? [...args, pathspec] : args);
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

/** Resolve a path inside a repo, following symlinks, and refuse anything outside it. */
export function resolveInside(
  repo: string,
  file: string,
): { full: string; relative: string } {
  const wanted = path.resolve(repo, file);
  let full = wanted;
  try {
    full = realpathSync(wanted);
  } catch {
    // It doesn't exist. Still check the location below; the caller reports it as not found.
  }
  const relative = path.relative(repo, full);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("That path is outside the repository.");
  }
  return { full, relative: toPosix(relative) };
}
