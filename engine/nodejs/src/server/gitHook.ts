// Git merge webhook: tells the engine a branch landed on its repository's main branch, so the Change
// Sets carrying it finish (core/changeSets: reportBranchMerged). The engine never calls git.
//
//   POST /hooks/git/merged        (secret: header x-contour-webhook-secret, or ?secret=)
//
// Accepts a generic body { repository, branch, mergeSha, prUrl?, targetBranch? }, a GitHub
// `pull_request` (closed + merged) event and a Bitbucket Server `pr:merged` event. A merge into a
// branch other than main (CONTOUR_MAIN_BRANCHES, default "main,master") is ignored. Disabled unless
// CONTOUR_GIT_WEBHOOK_SECRET is set. Always answers 200 for a well-formed delivery, so the sender
// does not retry deliveries that match no Change Set.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import * as cs from "../core/changeSets.js";
import { NotFound } from "../core/errors.js";

export interface MergeEvent {
  repository: string; branch: string; mergeSha: string; prUrl?: string; targetBranch?: string;
}
type J = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Returns the merge the delivery reports, "ignore" for a well-formed event that is not a merge, or
// null when the payload is not recognised.
export function parseMergeEvent(headers: Record<string, unknown>, body: unknown): MergeEvent | "ignore" | null {
  const b = (body ?? {}) as J;
  // GitHub
  if (headers["x-github-event"]) {
    if (headers["x-github-event"] !== "pull_request") return "ignore";
    const pr = b.pull_request as J | undefined;
    if (b.action !== "closed" || !pr?.merged) return "ignore";
    return {
      repository: b.repository?.clone_url ?? b.repository?.html_url, branch: pr.head?.ref,
      mergeSha: pr.merge_commit_sha, prUrl: pr.html_url, targetBranch: pr.base?.ref,
    };
  }
  // Bitbucket Server / Data Center
  if (typeof b.eventKey === "string") {
    if (b.eventKey !== "pr:merged") return "ignore";
    const pr = b.pullRequest as J;
    const clones = (pr?.toRef?.repository?.links?.clone ?? []) as { name: string; href: string }[];
    const href = (clones.find((c) => c.name === "http") ?? clones[0])?.href;
    return {
      repository: href, branch: pr?.fromRef?.displayId, mergeSha: pr?.properties?.mergeCommit?.id,
      prUrl: pr?.links?.self?.[0]?.href, targetBranch: pr?.toRef?.displayId,
    };
  }
  // Generic
  if (b.repository && b.branch && b.mergeSha) {
    return { repository: String(b.repository), branch: String(b.branch), mergeSha: String(b.mergeSha),
      prUrl: b.prUrl ? String(b.prUrl) : undefined, targetBranch: b.targetBranch ? String(b.targetBranch) : undefined };
  }
  return null;
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function registerGitHook(app: FastifyInstance): Promise<void> {
  app.post("/hooks/git/merged", async (req, reply) => {
    const secret = process.env.CONTOUR_GIT_WEBHOOK_SECRET;
    if (!secret) return reply.code(404).send({ outcome: "Disabled" });
    const given = String(req.headers["x-contour-webhook-secret"] ?? (req.query as Record<string, string>)?.secret ?? "");
    if (!given || !same(given, secret)) return reply.code(401).send({ outcome: "Unauthorized" });

    const ev = parseMergeEvent(req.headers, req.body);
    if (ev === "ignore") return { outcome: "Ignored" };
    if (!ev || !ev.repository || !ev.branch || !ev.mergeSha) return reply.code(400).send({ outcome: "Unrecognised Payload" });

    const mains = (process.env.CONTOUR_MAIN_BRANCHES ?? "main,master").split(",").map((s) => s.trim()).filter(Boolean);
    if (ev.targetBranch && !mains.includes(ev.targetBranch.replace(/^refs\/heads\//, ""))) return { outcome: "Ignored" };

    try {
      return { outcome: "Reported", results: await cs.reportBranchMerged({ ...ev, mergedBy: "Git webhook" }) };
    } catch (e) {
      if (e instanceof NotFound) return { outcome: "No Matching Change Set", detail: e.message };
      throw e;
    }
  });
}
