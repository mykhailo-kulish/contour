// Git linkage (Link Change Set Branch, Report Branch Merged, Mark Implemented, Component baselines,
// merge webhook payloads). The pure parts run anywhere; the rest need a disposable PostgreSQL —
// never point this at a shared database. See storeConcurrency.test.ts.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const url = process.env.CONTOUR_TEST_DATABASE_URL;
const skip = url ? false : "CONTOUR_TEST_DATABASE_URL not set (needs a disposable PostgreSQL)";

type Svc = typeof import("../src/core/service.js");
type Cs = typeof import("../src/core/changeSets.js");
type Hook = typeof import("../src/server/gitHook.js");
let svc: Svc;
let cs: Cs;
let hook: Hook;

before(async () => {
  process.env.CONTOUR_DATABASE_URL = url ?? "postgres://unused@localhost/unused";
  delete process.env.CONTOUR_DB_IAM_AUTH;
  if (url) { const { migrate } = await import("../src/server/migrate.js"); await migrate(); }
  svc = await import("../src/core/service.js");
  cs = await import("../src/core/changeSets.js");
  hook = await import("../src/server/gitHook.js");
});
after(async () => { if (svc) await svc.pool.end(); });

const T = (t: string) => t as never;
const newSystem = () => svc.storeElement({
  element: { name: `Git ${randomUUID().slice(0, 8)}`, elementType: T("System") }, record: { description: "s" } });
const newComponent = (systemId: string, name: string) => svc.storeElement({
  element: { name, elementType: T("Component"), systemId }, record: { description: "c" } });
const stageFn = (changeSetId: string, name: string) => cs.stageChange({
  changeSetId, targetKind: "Element", operation: "store",
  payload: { name, elementType: "Function", record: { description: "f", result: "Done" } } });

test("repository URLs meet in one spelling", () => {
  const want = "bitbucket.example.com/proj/repo";
  for (const u of [
    "https://bitbucket.example.com/proj/repo.git", "https://user@bitbucket.example.com/proj/repo",
    "ssh://git@bitbucket.example.com:7999/proj/repo.git", "git@bitbucket.example.com:proj/repo.git",
    "bitbucket.example.com/proj/repo/",
  ]) assert.equal(cs.normalizeRepository(u), want, u);
  // An all-digit folder after the colon is part of the path, not a port.
  assert.equal(cs.normalizeRepository("git@h.example:123456/repo.git"), "h.example/123456/repo");
});

test("webhook payloads: generic, GitHub, Bitbucket Server; non-merges ignored", () => {
  assert.deepEqual(hook.parseMergeEvent({}, { repository: "r", branch: "b", mergeSha: "s" }),
    { repository: "r", branch: "b", mergeSha: "s", prUrl: undefined, targetBranch: undefined });
  const gh = { action: "closed", repository: { clone_url: "https://h/o/r.git" },
    pull_request: { merged: true, head: { ref: "feat" }, base: { ref: "main" }, merge_commit_sha: "abc", html_url: "u" } };
  assert.deepEqual(hook.parseMergeEvent({ "x-github-event": "pull_request" }, gh),
    { repository: "https://h/o/r.git", branch: "feat", mergeSha: "abc", prUrl: "u", targetBranch: "main" });
  assert.equal(hook.parseMergeEvent({ "x-github-event": "pull_request" }, { ...gh, pull_request: { ...gh.pull_request, merged: false } }), "ignore");
  const bb = { eventKey: "pr:merged", pullRequest: { fromRef: { displayId: "feat" }, toRef: { displayId: "main",
    repository: { links: { clone: [{ name: "ssh", href: "ssh://x" }, { name: "http", href: "https://h/o/r.git" }] } } },
    properties: { mergeCommit: { id: "def" } }, links: { self: [{ href: "pr" }] } } };
  assert.deepEqual(hook.parseMergeEvent({}, bb),
    { repository: "https://h/o/r.git", branch: "feat", mergeSha: "def", prUrl: "pr", targetBranch: "main" });
  assert.equal(hook.parseMergeEvent({}, { eventKey: "pr:opened" }), "ignore");
  assert.equal(hook.parseMergeEvent({}, { nonsense: 1 }), null);
});

test("a draft with branches commits and implements when its last branch merges", { skip }, async () => {
  const sys = await newSystem();
  const a = await newComponent(sys.id, "Svc A");
  const b = await newComponent(sys.id, "Svc B");
  const set = await cs.openChangeSet({ systemId: sys.id, title: "Two repos" });
  await stageFn(set.id, "Do It");
  const repoA = `h/${randomUUID().slice(0, 6)}/a`;
  const repoB = `h/${randomUUID().slice(0, 6)}/b`;
  await cs.linkChangeSetBranch({ changeSetId: set.id, repository: `https://${repoA}.git`, branch: "refs/heads/feat-1", componentId: a.id, baseSha: "a0" });
  await cs.linkChangeSetBranch({ changeSetId: set.id, repository: repoB, branch: "feat-1", componentId: b.id });

  const first = await cs.reportBranchMerged({ repository: `git@${repoA.replace("/", ":")}.git`, branch: "feat-1", mergeSha: "m1" });
  assert.equal(first[0].result, "Waiting");
  assert.equal(first[0].remaining.length, 1);
  assert.equal((await cs.changeSetSummary(set.id)).status, "draft", "still a draft: one branch has not merged");

  const again = await cs.reportBranchMerged({ repository: repoA, branch: "feat-1", mergeSha: "other" });
  assert.equal(again[0].ref.mergeSha, "m1", "re-reporting keeps the first merge");

  const last = await cs.reportBranchMerged({ repository: repoB, branch: "feat-1", mergeSha: "m2" });
  assert.equal(last[0].result, "Implemented");
  const done = await cs.changeSetSummary(set.id);
  assert.equal(done.status, "implemented");
  assert.equal(done.revision, "m2");
  assert.equal((await svc.retrieveElements([a.id])).length, 1);

  const base = await cs.getComponentBaselines(sys.id);
  assert.deepEqual(base.map((x) => [x.componentId, x.revision]).sort(), [[a.id, "m1"], [b.id, "m2"]].sort());
});

test("a committed top-down Change Set is implemented by the merge; implemented needs merged", { skip }, async () => {
  const sys = await newSystem();
  const set = await cs.openChangeSet({ systemId: sys.id, title: "Model first" });
  await stageFn(set.id, "Design It");
  await cs.commitChangeSet(set.id);
  assert.deepEqual(await cs.commitWarnings(set.id), ["No git branch is registered for this Change Set; it cannot become implemented by a merge. Use link_change_set_branch."]);

  const repo = `h/${randomUUID().slice(0, 6)}/c`;
  await cs.linkChangeSetBranch({ changeSetId: set.id, repository: repo, branch: "impl" });
  assert.deepEqual(await cs.commitWarnings(set.id), []);
  await assert.rejects(() => cs.markChangeSetImplemented(set.id), (e) => e instanceof Error && e.name === "UnmergedBranches");

  const r = await cs.reportBranchMerged({ repository: repo, branch: "impl", mergeSha: "z9" });
  assert.equal(r[0].result, "Implemented");
  assert.equal((await cs.changeSetSummary(set.id)).status, "implemented");
  await assert.rejects(() => cs.linkChangeSetBranch({ changeSetId: set.id, repository: repo, branch: "late" }),
    (e) => e instanceof Error && e.name === "ChangeSetNotOpen");
});

test("force marks implemented despite an unmerged branch; ephemeral sets still mark freely", { skip }, async () => {
  const sys = await newSystem();
  const forced = await cs.openChangeSet({ systemId: sys.id, title: "Forced" });
  await stageFn(forced.id, "F1");
  await cs.commitChangeSet(forced.id);
  await cs.linkChangeSetBranch({ changeSetId: forced.id, repository: `h/${randomUUID().slice(0, 6)}/d`, branch: "x" });
  assert.equal((await cs.markChangeSetImplemented(forced.id, "manual", { force: true })).status, "implemented");

  const free = await cs.openChangeSet({ systemId: sys.id, title: "Ephemeral" });
  await stageFn(free.id, "F2");
  await cs.commitChangeSet(free.id);
  assert.equal((await cs.markChangeSetImplemented(free.id, "r1")).revision, "r1");
});

test("a refused commit leaves the merge recorded and the Change Set a draft", { skip }, async () => {
  const sys = await newSystem();
  const fn = await svc.storeElement({
    element: { name: "Existing", elementType: T("Function"), systemId: sys.id }, record: { description: "f", result: "Done" } });
  const set = await cs.openChangeSet({ systemId: sys.id, title: "Will move" });
  await cs.stageChange({ changeSetId: set.id, targetKind: "Element", operation: "store", id: fn.id,
    payload: { name: "Existing", elementType: "Function", record: { description: "changed", result: "Done" } } });
  const repo = `h/${randomUUID().slice(0, 6)}/e`;
  await cs.linkChangeSetBranch({ changeSetId: set.id, repository: repo, branch: "b" });
  await svc.storeElement({ element: { id: fn.id, name: "Existing", elementType: T("Function"), systemId: sys.id },
    record: { description: "moved under it", result: "Done" } });

  const r = await cs.reportBranchMerged({ repository: repo, branch: "b", mergeSha: "q1" });
  assert.equal(r[0].result, "Commit Failed");
  assert.equal((await cs.changeSetSummary(set.id)).status, "draft");
  const list = await cs.listChangeSets(sys.id, "draft");
  assert.equal(list[0].refs[0].mergeSha, "q1");
});

test("unknown branch reports not found", { skip }, async () => {
  await assert.rejects(() => cs.reportBranchMerged({ repository: "h/none/none", branch: "nope", mergeSha: "x" }),
    (e) => e instanceof Error && e.name === "NotFound");
});
