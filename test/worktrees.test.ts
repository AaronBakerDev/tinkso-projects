// A thread's worktree in a real repository: its own folder and branch from the remote's default branch, and no removal
// while work in it isn't committed.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BRANCH_PATTERN, makeWorktree, REPO_PATTERN, removeWorktree } from "../src/agents/worktrees.ts";

let base: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** An environment that runs commands here, with a home of its own. */
const env = {
	exec: async (argv: readonly string[], options: { env?: object; onOutput?: (...args: unknown[]) => void }) => {
		const [program, ...args] = argv;
		const ran = spawnSync(program!, args, { env: { ...process.env, ...options.env, HOME: join(base, "home") } });
		options.onOutput?.(String(ran.stdout), context, { stream: "stdout" });
		options.onOutput?.(String(ran.stderr), context, { stream: "stderr" });
		return { ok: true, value: { exitCode: ran.status } };
	},
} as unknown as Parameters<typeof makeWorktree>[0];

/** The same without holding this process, so that several run at once. */
const together = {
	exec: (argv: readonly string[], options: { env?: object; onOutput?: (...args: unknown[]) => void }) =>
		new Promise((done) => {
			const [program, ...args] = argv;
			const ran = spawn(program!, args, { env: { ...process.env, ...options.env, HOME: join(base, "home") } });
			ran.stdout.on("data", (text) => options.onOutput?.(String(text), context, { stream: "stdout" }));
			ran.stderr.on("data", (text) => options.onOutput?.(String(text), context, { stream: "stderr" }));
			ran.on("close", (exitCode) => done({ ok: true, value: { exitCode } }));
		}),
} as unknown as typeof env;

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "tinkso-projects-git-")));
	const origin = join(base, "origin");
	execFileSync("git", ["init", "-q", "-b", "main", origin]);
	writeFileSync(join(origin, "a.txt"), "one\n");
	git(origin, "add", ".");
	git(origin, "commit", "-qm", "one");
	repo = join(base, "films");
	execFileSync("git", ["clone", "-q", origin, repo]);
	// The remote moves on, and the clone has work of its own on another branch.
	writeFileSync(join(origin, "b.txt"), "two\n");
	git(origin, "add", ".");
	git(origin, "commit", "-qm", "two");
	git(repo, "checkout", "-qb", "mine");
	writeFileSync(join(repo, "a.txt"), "changed\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

it("starts from the remote's newest default branch and leaves the repository's own work alone", async () => {
	const made = await makeWorktree(env, repo, "threads/trailer", context);
	assert.deepEqual(made, {
		folder: join(base, "home/.tinkso-projects/films/threads-trailer"),
		base: "origin/main",
		fresh: true,
	});
	assert.ok(existsSync(join(made.folder, "b.txt")), "the newest commit");
	assert.equal(git(made.folder, "branch", "--show-current"), "threads/trailer");
	assert.equal(git(repo, "status", "--short"), "M a.txt");
	await assert.rejects(makeWorktree(env, repo, "threads/trailer", context), /already exists/);
});

it("removes a worktree only once its work is committed, and never another folder", async () => {
	const { folder } = await makeWorktree(env, repo, "cut", context);
	writeFileSync(join(folder, "c.txt"), "three\n");
	await assert.rejects(removeWorktree(env, folder, context), /untracked|modified/);
	git(folder, "add", ".");
	git(folder, "commit", "-qm", "three");
	assert.equal(await removeWorktree(env, folder, context), repo, "back to the repository");
	assert.equal(existsSync(folder), false);
	assert.match(git(repo, "log", "-1", "--format=%s", "cut"), /three/, "the branch stays");
	await assert.rejects(removeWorktree(env, repo, context), /not a worktree made here/);
});

it("clones a repository named by its address, once per machine", async () => {
	mkdirSync(join(base, "home"));
	// GitHub, for this test, is the repository next door.
	writeFileSync(
		join(base, "home/.gitconfig"),
		`[url "${join(base, "origin")}"]\n\tinsteadOf = https://github.com/acme/films.git\n`,
	);
	const first = await makeWorktree(env, "https://github.com/acme/films.git", "one", context);
	assert.equal(first.folder, join(base, "home/.tinkso-projects/acme--films/one"));
	assert.ok(existsSync(join(first.folder, "b.txt")));
	const second = await makeWorktree(env, "https://github.com/acme/films.git", "two", context);
	assert.equal(git(second.folder, "branch", "--show-current"), "two");
	for (const good of ["https://github.com/acme/films", "git@github.com:acme/films.git"])
		assert.match(good, new RegExp(REPO_PATTERN));
	for (const bad of ["https://evil.com/a/b", "https://github.com/a/b/../c", "ext::sh -c x"])
		assert.doesNotMatch(bad, new RegExp(REPO_PATTERN));
});

it("takes no branch git or a shell would read as something else", () => {
	const pattern = new RegExp(BRANCH_PATTERN);
	for (const good of ["fix-login", "threads/v1.2_x"]) assert.match(good, pattern);
	for (const bad of ["-D", "a b", "a;b", "../x", "a//b", "a/"]) assert.doesNotMatch(bad, pattern);
});

it("clones once for threads that start together", async () => {
	mkdirSync(join(base, "home"));
	// Big enough that the clones overlap.
	writeFileSync(join(base, "origin/big"), randomBytes(20_000_000));
	git(join(base, "origin"), "add", ".");
	git(join(base, "origin"), "commit", "-qm", "big");
	writeFileSync(
		join(base, "home/.gitconfig"),
		`[url "file://${join(base, "origin")}"]\n\tinsteadOf = https://github.com/acme/films\n`,
	);
	const names = ["one", "two", "three", "four", "five"];
	const made = await Promise.all(
		names.map((name) => makeWorktree(together, "https://github.com/acme/films", name, context)),
	);
	for (const [at, { folder }] of made.entries()) {
		assert.equal(git(folder, "branch", "--show-current"), names[at]);
		assert.ok(existsSync(join(folder, "big")));
	}
	assert.deepEqual(readdirSync(join(base, "home/.tinkso-projects/.clones")), ["acme--films"], "nothing left over");
	assert.equal(git(join(base, "home/.tinkso-projects/.clones/acme--films"), "status", "--short"), "");
});

it("never takes one repository for another", async () => {
	mkdirSync(join(base, "home"));
	const other = join(base, "other");
	execFileSync("git", ["init", "-q", "-b", "main", other]);
	writeFileSync(join(other, "other.txt"), "other\n");
	git(other, "add", ".");
	git(other, "commit", "-qm", "other");
	writeFileSync(
		join(base, "home/.gitconfig"),
		`[url "${join(base, "origin")}"]\n\tinsteadOf = https://github.com/a-b/c\n[url "${other}"]\n\tinsteadOf = https://github.com/a/b-c\n`,
	);
	await makeWorktree(env, "https://github.com/a-b/c", "one", context);
	const { folder } = await makeWorktree(env, "https://github.com/a/b-c", "one", context);
	assert.ok(existsSync(join(folder, "other.txt")));
});

it("removes no worktree outside its own folder, whatever path leads there", async () => {
	await makeWorktree(env, repo, "cut", context);
	const mine = join(base, "home/mine");
	git(repo, "worktree", "add", "-q", "-b", "my-own", mine);
	await assert.rejects(
		removeWorktree(env, `${join(base, "home/.tinkso-projects")}/../mine`, context),
		/not a worktree/,
	);
	symlinkSync(mine, join(base, "home/.tinkso-projects/link"));
	await assert.rejects(removeWorktree(env, join(base, "home/.tinkso-projects/link"), context), /not a worktree/);
	assert.ok(existsSync(join(mine, "a.txt")));
});
