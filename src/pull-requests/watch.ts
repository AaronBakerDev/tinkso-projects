// What happens on GitHub to the pull requests threads opened, brought to the thread that opened each: failed checks, a
// conflict with the base branch, a review or comment by someone who may write to the repository. Asked for every two
// minutes on the server, whether or not a page is open.
//
// A message never carries what someone wrote on GitHub, only that they did: anyone may comment on a public repository,
// and a thread has the machine's tools.

import {
	type Ctx,
	contribute,
	type FacetHost,
	idOf,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	reportError,
	SelectionList,
	sessionOf,
	sleep,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ConversationChoice, SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { type News, ProjectKind, Projects } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { newsText } from "./news.ts";

/** How often GitHub is asked; `TINKSO_PROJECTS_WATCH_MS` for tests. */
const EVERY_MS = Number(process.env.TINKSO_PROJECTS_WATCH_MS) || 120_000;

/** Serves the watch on `host`. */
export function serveWatch(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, projectsPlugin.id("pull-watch"), (self) => {
		self.onLive(async (ctx) => {
			for (;;) {
				await sleep(EVERY_MS, ctx);
				await pass(ctx);
			}
		});
		return {};
	});
}

/** One look at every project's pull requests; one that fails leaves the others theirs. */
async function pass(ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const pi = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
	const { workspace } = pi.info.value;
	pi.release();
	const list = await projectList(workspace, ctx);
	try {
		for (const row of await everyRow(list, ctx)) {
			const thing = idOf(ProjectKind, { thing: row.row as never, kind: row.kind } as never);
			if (thing === undefined) continue;
			try {
				await project(row.parent, thing, ctx);
			} catch (error) {
				ctx.abortSignal?.throwIfAborted();
				reportError(`projects: the pull requests of ${thing} could not be looked at`, error, ctx);
			}
		}
	} finally {
		list.release();
	}
}

/** Every project, a page after the other: a list has only its first page until it is asked for more. */
export async function everyRow(list: Awaited<ReturnType<typeof projectList>>, ctx: Ctx<PiRoamPrincipal>) {
	// A list keeps its pages only while it is followed.
	const followed = await list.list.watch(ctx);
	followed.start(async () => {});
	try {
		while (list.list.value.moreAfter) await list.more(ctx);
		return list.list.value.rows;
	} finally {
		await followed.stop();
	}
}

export const projectList = (workspace: WorkspaceId, ctx: Ctx<PiRoamPrincipal>) =>
	ctx.get(SelectionList, { screen: "watch", selection: Projects.name, workspace });

/** Tells one project's threads their news; each is taken as told once its thread has it. */
async function project(
	workspace: Parameters<typeof sessionOf>[0],
	thing: NonNullable<ReturnType<typeof idOf<typeof ProjectKind>>>,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const ref = await ctx.get(ProjectKind.contract, { workspace, thing });
	try {
		const write = withTicks(ref, "write");
		if (write === undefined) return;
		for (const news of await write.pullNews({}, ctx)) {
			try {
				if (await isOpen(sessionOf(workspace), news, ctx)) await tell(sessionOf(workspace), news, ctx);
				await write.newsTold({ news }, ctx);
			} catch (error) {
				// One thread that can't be told must not keep the others' news from them.
				ctx.abortSignal?.throwIfAborted();
				reportError(`projects: the news of ${news.url} could not be told`, error, ctx);
			}
		}
	} finally {
		ref.release();
	}
}

/** Whether the thread isn't resolved: a resolved one is left alone. */
async function isOpen(session: ReturnType<typeof sessionOf>, news: News, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
	const choice = await ctx.get(ConversationChoice, { session, conversation: news.conversation });
	try {
		return !choice.archived.value;
	} finally {
		choice.release();
	}
}

async function tell(session: ReturnType<typeof sessionOf>, news: News, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const control = await ctx.get(SessionControl, { session });
	try {
		await control.send(
			{
				conversation: news.conversation,
				text: newsText(news),
				author: { kind: "plugin", plugin: projectsPlugin.name, name: "Tinkso Projects" },
				// The same news again (a restart between the two steps) is taken once.
				requestId: `${news.url}:${news.kind}:${news.mark}`,
				whenBusy: "followUp",
			},
			ctx,
		);
	} finally {
		control.release();
	}
}
