import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const execFileAsync = promisify(execFile);

const DEFAULT_PARENT_DIR = "/home/daniel/projects";

const DEFAULT_ENV = {
  ...process.env,
  PATH: [
    "/home/daniel/bin",
    "/home/daniel/.local/bin",
    process.env.PATH,
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ]
    .filter(Boolean)
    .join(":"),
  HOME: process.env.HOME || "/home/daniel",
};

async function runCmd(cmd: string, args: string[], cwd?: string) {
  return execFileAsync(cmd, args, { cwd, env: DEFAULT_ENV });
}

const repoItemSchema = z.object({
  name: z.string(),
  nameWithOwner: z.string(),
  url: z.string(),
  isPrivate: z.boolean(),
  description: z.string().nullable(),
  pushedAt: z.string().optional(),
});

export type RepoItem = z.infer<typeof repoItemSchema>;

export const rpcContract = defineRpcContract({
  get_defaults: {
    input: z.null(),
    output: z.object({
      defaultParentDir: z.string(),
      githubUser: z.string().nullable(),
      connectedHostName: z.string(),
    }),
  },
  list_importable_repos: {
    input: z.null(),
    output: z.object({
      repos: z.array(repoItemSchema),
    }),
  },
  create_project: {
    input: z.object({
      name: z.string().trim().min(1).max(100),
      description: z.string().optional(),
      isPrivate: z.boolean().default(true),
      targetDir: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      projectId: z.string(),
      projectName: z.string(),
      projectPath: z.string(),
      gitRemoteUrl: z.string().optional(),
      error: z.string().optional(),
    }),
  },
  import_project: {
    input: z.object({
      nameWithOwner: z.string().trim().min(1),
      targetDir: z.string().optional(),
    }),
    output: z.object({
      ok: z.boolean(),
      projectId: z.string(),
      projectName: z.string(),
      projectPath: z.string(),
      gitRemoteUrl: z.string().optional(),
      error: z.string().optional(),
    }),
  },
});

async function getAuthenticatedUser(): Promise<string | null> {
  try {
    const { stdout } = await runCmd("gh", ["api", "user", "-q", ".login"]);
    const user = stdout.trim();
    return user.length > 0 ? user : null;
  } catch {
    return "bottlebrushes";
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

const GITHUB_REMOTE = /github\.com[/:]([^/]+)\/(.+?)(?:\.git)?\/?$/i;

function parseGithubRemote(url: string): string | null {
  const m = url.trim().match(GITHUB_REMOTE);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

async function originRepo(dir: string): Promise<string | null> {
  try {
    const { stdout } = await runCmd("git", ["-C", dir, "remote", "get-url", "origin"]);
    return parseGithubRemote(stdout);
  } catch {
    return null;
  }
}

/**
 * Every repository the authenticated user can access (owned, collaborator, and
 * organization member), minus repositories already registered as BB projects.
 */
async function getImportableRepos(bb: BbPluginApi): Promise<RepoItem[]> {
  let allRepos: RepoItem[];
  try {
    const { stdout } = await execFileAsync(
      "gh",
      [
        "api",
        "--paginate",
        "user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100",
        "--jq",
        ".[] | {name, nameWithOwner: .full_name, url: .html_url, isPrivate: .private, description, pushedAt: .pushed_at}",
      ],
      { env: DEFAULT_ENV, maxBuffer: 64 * 1024 * 1024 },
    );
    allRepos = stdout
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => repoItemSchema.parse(JSON.parse(line)));
  } catch (err) {
    bb.log.error("Failed to list GitHub repos via gh CLI", { error: String(err) });
    return [];
  }

  const registered = new Set<string>();
  try {
    for (const p of await bb.sdk.projects.list()) {
      const fromRemote = p.gitRemoteUrl ? parseGithubRemote(p.gitRemoteUrl) : null;
      if (fromRemote) {
        registered.add(fromRemote);
        continue;
      }
      for (const s of p.sources || []) {
        const fromSource = s.path ? await originRepo(s.path) : null;
        if (fromSource) registered.add(fromSource);
      }
    }
  } catch (err) {
    bb.log.warn("Could not inspect bb projects list", { error: String(err) });
  }

  return allRepos.filter((r) => !registered.has(r.nameWithOwner.toLowerCase()));
}

/**
 * Clones `nameWithOwner` into `dir`, or reuses `dir` when it already holds a clone
 * of that repository. Throws when `dir` exists but is a different repository.
 */
async function ensureCheckout(nameWithOwner: string, dir: string): Promise<void> {
  if (!(await pathExists(dir))) {
    await runCmd("gh", ["repo", "clone", nameWithOwner, dir]);
    return;
  }
  const existing = await originRepo(dir);
  if (existing !== nameWithOwner.toLowerCase()) {
    throw new Error(
      `${dir} already exists and is ${existing ? `a clone of ${existing}` : "not a clone of a GitHub repository"}; pass a different target directory for ${nameWithOwner}`,
    );
  }
}

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("bb-plugin-github-projects loaded");

  const settings = bb.settings.define({
    defaultProjectsDir: {
      type: "string",
      label: "Default Projects Directory",
      description: "Parent folder where newly cloned GitHub projects are stored.",
      default: DEFAULT_PARENT_DIR,
    },
    defaultPrivate: {
      type: "boolean",
      label: "Create Private Repositories by Default",
      default: true,
    },
  });

  // Register RPC Handlers
  bb.rpc.register(rpcContract, {
    async get_defaults() {
      const { defaultProjectsDir } = await settings.get();
      const githubUser = await getAuthenticatedUser();
      let connectedHostName = "local";
      try {
        const hosts = await bb.sdk.hosts.list();
        const connected = hosts.find((h) => h.status === "connected");
        if (connected) connectedHostName = connected.name;
      } catch {
        // fallback
      }

      return {
        defaultParentDir: defaultProjectsDir || DEFAULT_PARENT_DIR,
        githubUser,
        connectedHostName,
      };
    },

    async list_importable_repos() {
      const repos = await getImportableRepos(bb);
      return { repos };
    },

    async create_project({ name, description, isPrivate, targetDir }) {
      const { defaultProjectsDir } = await settings.get();
      const parentDir = defaultProjectsDir || DEFAULT_PARENT_DIR;
      const cleanName = name.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
      const resolvedPath = targetDir ? path.resolve(targetDir) : path.join(parentDir, cleanName);

      bb.log.info(`Creating GitHub project ${cleanName} at ${resolvedPath}`);

      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });

      const exists = await pathExists(resolvedPath);
      let gitRemoteUrl = "";

      if (!exists) {
        const ghArgs = [
          "repo",
          "create",
          cleanName,
          isPrivate ? "--private" : "--public",
          "--add-readme",
          "--clone",
        ];
        if (description?.trim()) {
          ghArgs.push("--description", description.trim());
        }

        await runCmd("gh", ghArgs, path.dirname(resolvedPath));

        try {
          const { stdout } = await runCmd("git", ["-C", resolvedPath, "remote", "get-url", "origin"]);
          gitRemoteUrl = stdout.trim();
        } catch {
          // remote url fallback
        }
      } else {
        try {
          const { stdout } = await runCmd("git", ["-C", resolvedPath, "remote", "get-url", "origin"]);
          gitRemoteUrl = stdout.trim();
        } catch {
          await runCmd("git", ["-C", resolvedPath, "init"]);
          const ghArgs = [
            "repo",
            "create",
            cleanName,
            isPrivate ? "--private" : "--public",
            "--source",
            resolvedPath,
            "--push",
          ];
          if (description?.trim()) {
            ghArgs.push("--description", description.trim());
          }
          await runCmd("gh", ghArgs);
          const { stdout } = await runCmd("git", ["-C", resolvedPath, "remote", "get-url", "origin"]);
          gitRemoteUrl = stdout.trim();
        }
      }

      let hostId = "host_7ya5am2erm";
      try {
        const hosts = await bb.sdk.hosts.list();
        const connected = hosts.find((h) => h.status === "connected") ?? hosts[0];
        if (connected) hostId = connected.id;
      } catch {
        // fallback to known host
      }

      const project = await bb.sdk.projects.create({
        name: cleanName,
        source: {
          hostId,
          type: "local_path",
          path: resolvedPath,
        },
      });

      try {
        await runCmd("orca", ["repo", "add", "--path", resolvedPath]);
      } catch {
        // Ignore if Orca daemon isn't running
      }

      return {
        ok: true,
        projectId: project.id,
        projectName: project.name,
        projectPath: resolvedPath,
        gitRemoteUrl: gitRemoteUrl || undefined,
      };
    },

    async import_project({ nameWithOwner, targetDir }) {
      const { defaultProjectsDir } = await settings.get();
      const parentDir = defaultProjectsDir || DEFAULT_PARENT_DIR;
      const repoName = nameWithOwner.includes("/") ? nameWithOwner.split("/")[1] : nameWithOwner;
      const cleanName = repoName.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
      const resolvedPath = targetDir ? path.resolve(targetDir) : path.join(parentDir, cleanName);

      bb.log.info(`Importing GitHub repo ${nameWithOwner} to ${resolvedPath}`);

      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });

      await ensureCheckout(nameWithOwner, resolvedPath);
      let gitRemoteUrl = `https://github.com/${nameWithOwner}.git`;
      try {
        const { stdout } = await runCmd("git", ["-C", resolvedPath, "remote", "get-url", "origin"]);
        gitRemoteUrl = stdout.trim();
      } catch {
        // fallback
      }

      let hostId = "host_7ya5am2erm";
      try {
        const hosts = await bb.sdk.hosts.list();
        const connected = hosts.find((h) => h.status === "connected") ?? hosts[0];
        if (connected) hostId = connected.id;
      } catch {
        // fallback
      }

      const project = await bb.sdk.projects.create({
        name: cleanName,
        source: {
          hostId,
          type: "local_path",
          path: resolvedPath,
        },
      });

      try {
        await runCmd("orca", ["repo", "add", "--path", resolvedPath]);
      } catch {
        // ignore
      }

      return {
        ok: true,
        projectId: project.id,
        projectName: project.name,
        projectPath: resolvedPath,
        gitRemoteUrl,
      };
    },
  });

  // Register CLI commands: bb gh-project
  bb.cli.register({
    name: "gh-project",
    summary: "Create and import GitHub projects in BB",
    commands: [
      {
        name: "create",
        summary: "Create a GitHub repository, clone it locally, and register it as a BB project",
        usage: "bb gh-project create <name> [--public] [--description <desc>] [--dir <path>]",
      },
      {
        name: "import",
        summary: "Clone an existing GitHub repository and register it as a BB project",
        usage: "bb gh-project import <owner/repo> [--dir <path>]",
      },
      {
        name: "list",
        summary: "List registered BB projects with their GitHub remotes",
        usage: "bb gh-project list",
      },
      {
        name: "available",
        summary: "List GitHub repositories you can access that are not registered in BB yet",
        usage: "bb gh-project available",
      },
    ],
    async run(argv) {
      const sub = argv[0];
      if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
        return {
          exitCode: 0,
          stdout: [
            "bb gh-project — Manage GitHub-backed BB projects",
            "",
            "Commands:",
            "  create <name> [--public] [--description <desc>] [--dir <path>]",
            "    Create a new repository on GitHub (defaults to private) and add it to BB",
            "  import <owner/repo> [--dir <path>]",
            "    Clone an existing GitHub repository (or reuse an existing clone at the target) and register it in BB",
            "  available",
            "    List repositories you own, collaborate on, or reach through an organization that are not in BB yet",
            "  list",
            "    List existing BB projects and their repository remotes",
            "",
          ].join("\n"),
        };
      }

      if (sub === "available") {
        const repos = await getImportableRepos(bb);
        const lines = [`Available GitHub repositories to import (${repos.length}):`];
        for (const r of repos) {
          const privTag = r.isPrivate ? "[private]" : "[public]";
          lines.push(`  - ${r.nameWithOwner} ${privTag}`);
        }
        return { exitCode: 0, stdout: lines.join("\n") + "\n" };
      }

      if (sub === "list") {
        const projects = await bb.sdk.projects.list();
        const lines = ["BB Projects:"];
        for (const p of projects) {
          const defaultSource = p.sources?.find((s) => s.isDefault) ?? p.sources?.[0];
          const loc = defaultSource ? defaultSource.path : "(no source)";
          const remote = p.gitRemoteUrl ? ` [${p.gitRemoteUrl}]` : "";
          lines.push(`  - ${p.name} (${p.id}): ${loc}${remote}`);
        }
        return { exitCode: 0, stdout: lines.join("\n") + "\n" };
      }

      if (sub === "import") {
        const nameWithOwner = argv[1];
        if (!nameWithOwner) {
          return { exitCode: 1, stderr: "Error: repository name is required. Usage: bb gh-project import <owner/repo>\n" };
        }

        let dir: string | undefined;
        for (let i = 2; i < argv.length; i++) {
          if (argv[i] === "--dir" && argv[i + 1]) {
            dir = argv[i + 1];
            i++;
          }
        }

        const { defaultProjectsDir } = await settings.get();
        const parentDir = defaultProjectsDir || DEFAULT_PARENT_DIR;
        const repoName = nameWithOwner.includes("/") ? nameWithOwner.split("/")[1] : nameWithOwner;
        const cleanName = repoName.trim().replace(/[^a-zA-Z0-9._-]/g, "-");
        const resolvedPath = dir ? path.resolve(dir) : path.join(parentDir, cleanName);

        await fs.mkdir(path.dirname(resolvedPath), { recursive: true });

        try {
          await ensureCheckout(nameWithOwner, resolvedPath);
        } catch (err) {
          return { exitCode: 1, stderr: `Error: ${err instanceof Error ? err.message : String(err)}\n` };
        }

        let hostId = "host_7ya5am2erm";
        try {
          const hosts = await bb.sdk.hosts.list();
          const connected = hosts.find((h) => h.status === "connected") ?? hosts[0];
          if (connected) hostId = connected.id;
        } catch {
          // fallback
        }

        const project = await bb.sdk.projects.create({
          name: cleanName,
          source: {
            hostId,
            type: "local_path",
            path: resolvedPath,
          },
        });

        try {
          await runCmd("orca", ["repo", "add", "--path", resolvedPath]);
        } catch {
          // ignore
        }

        return {
          exitCode: 0,
          stdout: `Successfully imported and registered BB project: ${project.name} (${project.id}) at ${resolvedPath}\n`,
        };
      }

      if (sub === "create") {
        const name = argv[1];
        if (!name) {
          return { exitCode: 1, stderr: "Error: project name is required. Usage: bb gh-project create <name>\n" };
        }

        const isPublic = argv.includes("--public");
        let description: string | undefined;
        let dir: string | undefined;

        for (let i = 2; i < argv.length; i++) {
          if (argv[i] === "--description" && argv[i + 1]) {
            description = argv[i + 1];
            i++;
          } else if (argv[i] === "--dir" && argv[i + 1]) {
            dir = argv[i + 1];
            i++;
          }
        }

        const { defaultProjectsDir } = await settings.get();
        const parentDir = defaultProjectsDir || DEFAULT_PARENT_DIR;
        const resolvedPath = dir ? path.resolve(dir) : path.join(parentDir, name);

        await fs.mkdir(path.dirname(resolvedPath), { recursive: true });

        const ghArgs = [
          "repo",
          "create",
          name,
          isPublic ? "--public" : "--private",
          "--add-readme",
          "--clone",
        ];
        if (description) ghArgs.push("--description", description);

        await runCmd("gh", ghArgs, path.dirname(resolvedPath));

        let hostId = "host_7ya5am2erm";
        try {
          const hosts = await bb.sdk.hosts.list();
          const connected = hosts.find((h) => h.status === "connected") ?? hosts[0];
          if (connected) hostId = connected.id;
        } catch {
          // fallback
        }

        const project = await bb.sdk.projects.create({
          name,
          source: {
            hostId,
            type: "local_path",
            path: resolvedPath,
          },
        });

        try {
          await runCmd("orca", ["repo", "add", "--path", resolvedPath]);
        } catch {
          // ignore
        }

        return {
          exitCode: 0,
          stdout: `Successfully created GitHub repository and registered BB project: ${project.name} (${project.id}) at ${resolvedPath}\n`,
        };
      }

      return { exitCode: 1, stderr: `Unknown command: ${sub}\n` };
    },
  });
}
