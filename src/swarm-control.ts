import {
  getBoardHead,
  listChannels,
  parseChannelMentions,
  postToBoard,
  type BoardPost,
  type PluginStorage,
} from "./board.js";
import { extractConversationContext } from "./context.js";
import type { ModelRef } from "./parser.js";
import type { BoostSessionClient } from "./pipeline.js";
import {
  registerSwarmWorkerSession,
  unregisterSwarmWorkerSession,
} from "./session-registry.js";

export type RosterMemberStatus = "working" | "waiting" | "failed" | "killed";

export interface SwarmRosterMember {
  readonly boardId: string;
  readonly name: string;
  readonly sessionID: string;
  readonly brief: string;
  model?: ModelRef;
  readonly worktreeDirectory?: string;
  readonly projectID?: string;
  readonly channels: string[];
  status: RosterMemberStatus;
  lastError?: string;
  readonly createdAt: number;
}

export interface SwarmControlSessionClient extends BoostSessionClient {
  synthetic(input: {
    sessionID: string;
    text: string;
    resume?: boolean;
  }): Promise<unknown>;
  switchModel?(input: {
    sessionID: string;
    model: ModelRef;
  }): Promise<unknown>;
}

export interface SwarmSpawnInput {
  parentSessionID: string;
  boardId: string;
  name: string;
  brief: string;
  modelOverride?: ModelRef;
  useWorktree?: boolean;
  projectID?: string;
  channels?: string[];
  forkFrom?: string;
}

export interface SwarmControlWorktreeClient {
  create(input: { projectID: string; name?: string }): Promise<{ directory: string }>;
  remove(input: { projectID: string; directory: string; force: boolean }): Promise<void>;
}

export interface SwarmControlPlane {
  spawn(input: SwarmSpawnInput): Promise<SwarmRosterMember>;
  setTitle(boardId: string, title: string): void;
  getTitle(boardId: string): string | undefined;
  status(boardId: string): Promise<{
    boardId: string;
    title?: string;
    members: SwarmRosterMember[];
    latestSeq: number;
    totalPosts: number;
  }>;
  kill(boardId: string, name: string): Promise<boolean>;
  switchModel(boardId: string, name: string, model: ModelRef, reason?: string): Promise<boolean>;
  notifyMentions(boardId: string, post: BoardPost): Promise<string[]>;
  killAll(): Promise<void>;
}

function normalizeName(name: string): string {
  return name.trim().replace(/^@+/, "").toLowerCase();
}

const VALID_WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;

function validateWorkerName(normalized: string): void {
  if (!VALID_WORKER_NAME.test(normalized)) {
    throw new Error(
      `Invalid worker name "${normalized}". Must match ^[a-z0-9][a-z0-9_-]{0,23}$.`,
    );
  }
  if (
    normalized === "all" ||
    normalized === "coordinator" ||
    normalized.startsWith("coordinator-")
  ) {
    throw new Error(`Worker name "${normalized}" is reserved.`);
  }
}

function matchesPrefixOrExact(mention: string, memberName: string): boolean {
  if (mention === "all" || mention === memberName) return true;
  return (
    memberName.startsWith(`${mention}-`) &&
    /^\d+$/.test(memberName.slice(mention.length + 1))
  );
}

export function createSwarmControlPlane(
  sessionClient: SwarmControlSessionClient,
  storage: PluginStorage,
  worktreeClient?: SwarmControlWorktreeClient,
): SwarmControlPlane {
  const boards = new Map<string, Map<string, SwarmRosterMember>>();
  const titles = new Map<string, string>();

  const getBoardMap = (boardId: string): Map<string, SwarmRosterMember> => {
    let map = boards.get(boardId);
    if (!map) {
      map = new Map();
      boards.set(boardId, map);
    }
    return map;
  };

  return {
    async spawn(input) {
      const normalized = normalizeName(input.name);
      validateWorkerName(normalized);
      const roster = getBoardMap(input.boardId);
      const existing = roster.get(normalized);
      if (existing) {
        if (existing.status === "killed") {
          throw new Error(
            `Worker name "${normalized}" was previously killed on board "${input.boardId}" and cannot be reused.`,
          );
        }
        throw new Error(
          `Worker "${normalized}" already exists on board "${input.boardId}" (status=${existing.status}).`,
        );
      }

      const parent = sessionClient.get
        ? await sessionClient.get({ sessionID: input.parentSessionID }).catch(() => undefined)
        : undefined;
      const effectiveModel = input.modelOverride ?? parent?.model;
      const effectiveProjectID = input.projectID ?? parent?.projectID;

      let worktreeDirectory: string | undefined;
      if (input.useWorktree && worktreeClient && effectiveProjectID) {
        try {
          const wt = await worktreeClient.create({
            projectID: effectiveProjectID,
            name: `${input.boardId}-${normalized}`,
          });
          worktreeDirectory = wt.directory;
        } catch {
          worktreeDirectory = undefined;
        }
      }

      const child = await sessionClient.create({
        ...(worktreeDirectory
          ? { location: { directory: worktreeDirectory } }
          : { parentID: input.parentSessionID }),
        title: `Swarm Worker (${normalized})`,
        ...(effectiveModel ? { model: effectiveModel } : {}),
      });

      const channels = Array.isArray(input.channels) && input.channels.length > 0
        ? Array.from(new Set(input.channels.map((c) => c.trim().replace(/^#+/, "").toLowerCase()).filter(Boolean)))
        : ["main"];

      let forkedContext: string | undefined;
      if (input.forkFrom) {
        const forkTarget = normalizeName(input.forkFrom);
        const sourceSessionID =
          forkTarget === "coordinator"
            ? input.parentSessionID
            : roster.get(forkTarget)?.sessionID;
        if (sourceSessionID) {
          forkedContext = await extractConversationContext(sessionClient, sourceSessionID);
        }
      }

      const post = await postToBoard(storage, input.boardId, {
        author: "coordinator",
        to: normalized,
        ...(channels[0] && channels[0] !== "main" ? { channel: channels[0] } : {}),
        message: `Assigned @${normalized}: ${input.brief}`,
      });

      const member: SwarmRosterMember = {
        boardId: input.boardId,
        name: normalized,
        sessionID: child.id,
        brief: input.brief,
        model: effectiveModel,
        ...(worktreeDirectory ? { worktreeDirectory } : {}),
        ...(effectiveProjectID ? { projectID: effectiveProjectID } : {}),
        channels,
        status: "working",
        createdAt: Date.now(),
      };
      roster.set(normalized, member);
      registerSwarmWorkerSession(child.id, input.boardId, normalized, post.seq);

      const promptText = [
        `You are Swarm Worker **${normalized}** on shared board \`${input.boardId}\` (channels: ${channels.join(", ")}).`,
        `## Assignment\n${input.brief}`,
        ...(forkedContext ? ["", `## Forked Context (from ${input.forkFrom})\n${forkedContext}`] : []),
        "",
        "## Board Protocol",
        `- Use \`swarm_board_post(boardId="${input.boardId}", author="${normalized}", message="...")\` to report progress, findings, or @mention peers.`,
        `- Use \`swarm_board_read(boardId="${input.boardId}", workerId="${normalized}")\` to read peer updates. Cite prior posts by \`#seq\` rather than copy-pasting.`,
        "- When your current assignment is complete, post a concise summary to the board and stop (you will be woken automatically if @mentioned).",
      ].join("\n");

      void Promise.resolve()
        .then(async () => {
          await sessionClient.prompt({ sessionID: child.id, text: promptText });
          await sessionClient.wait({ sessionID: child.id });
        })
        .then(() => {
          if (member.status === "working") {
            member.status = "waiting";
          }
        })
        .catch(async (err) => {
          if (member.status === "killed") return;
          member.status = "failed";
          member.lastError = err instanceof Error ? err.message : String(err);
          await postToBoard(storage, input.boardId, {
            author: normalized,
            message: `Worker @${normalized} failed: ${member.lastError}`,
          }).catch(() => {});
        });

      return member;
    },

    setTitle(boardId, title) {
      titles.set(boardId, title.trim());
    },

    getTitle(boardId) {
      return titles.get(boardId);
    },

    async status(boardId) {
      const roster = boards.get(boardId);
      const head = await getBoardHead(storage, boardId);
      return {
        boardId,
        ...(titles.get(boardId) ? { title: titles.get(boardId) } : {}),
        members: roster ? Array.from(roster.values()) : [],
        latestSeq: head.latestSeq,
        totalPosts: head.totalPosts,
      };
    },

    async kill(boardId, name) {
      const normalized = normalizeName(name);
      const roster = boards.get(boardId);
      if (!roster) return false;
      const exact = roster.get(normalized);
      const targets = exact
        ? [exact]
        : Array.from(roster.values()).filter(
            (m) =>
              m.status !== "killed" &&
              m.name.startsWith(`${normalized}-`) &&
              /^\d+$/.test(m.name.slice(normalized.length + 1)),
          );
      if (targets.length === 0) return false;

      let killedAny = false;
      for (const member of targets) {
        if (member.status === "killed") continue;
        member.status = "killed";
        killedAny = true;
        unregisterSwarmWorkerSession(member.sessionID);
        await Promise.resolve(
          sessionClient.interrupt?.({ sessionID: member.sessionID }),
        ).catch(() => {});
        if (member.worktreeDirectory && member.projectID && worktreeClient) {
          await worktreeClient
            .remove({
              projectID: member.projectID,
              directory: member.worktreeDirectory,
              force: true,
            })
            .catch(() => {});
        }
        await postToBoard(storage, boardId, {
          author: "coordinator",
          message: `Worker @${member.name} was stopped.`,
        }).catch(() => {});
      }
      return killedAny;
    },

    async switchModel(boardId, name, model, reason) {
      const normalized = normalizeName(name);
      const roster = boards.get(boardId);
      const member = roster?.get(normalized);
      if (!member || member.status === "killed") return false;
      if (member.status === "working") {
        throw new Error(`Worker "@${normalized}" is currently working; wait until it is waiting or failed before switching models.`);
      }
      if (typeof sessionClient.switchModel === "function") {
        await sessionClient.switchModel({ sessionID: member.sessionID, model });
      }
      member.model = model;
      member.status = "working";
      member.lastError = undefined;
      await postToBoard(storage, boardId, {
        author: "coordinator",
        to: normalized,
        message: `Switched @${normalized} to model ${model.providerID}/${model.id}${reason ? ` (${reason})` : ""}.`,
      }).catch(() => {});
      void Promise.resolve()
        .then(async () => {
          await sessionClient.synthetic({
            sessionID: member.sessionID,
            resume: true,
            text: `[Swarm Model Switch] Your model was switched to ${model.providerID}/${model.id}${reason ? ` (${reason})` : ""}. Continue any unfinished work on board "${boardId}".`,
          });
          await sessionClient.wait({ sessionID: member.sessionID });
        })
        .then(() => {
          if (member.status === "working") member.status = "waiting";
        })
        .catch(async (err) => {
          if (member.status === "killed") return;
          member.status = "failed";
          member.lastError = err instanceof Error ? err.message : String(err);
        });
      return true;
    },

    async notifyMentions(boardId, post) {
      const roster = boards.get(boardId);
      if (!roster || roster.size === 0) return [];
      const authorNorm = normalizeName(post.author);
      const targets = new Set<string>();
      if (post.to) targets.add(normalizeName(post.to));
      if (Array.isArray(post.mentions)) {
        for (const m of post.mentions) targets.add(normalizeName(m));
      }
      const channelMentions = parseChannelMentions(post.message);
      if (channelMentions.length > 0) {
        const channels = await listChannels(storage, boardId);
        for (const chName of channelMentions) {
          const ch = channels.find((c) => c.name === chName && !c.archived);
          if (ch) {
            for (const sub of ch.subscribers) targets.add(normalizeName(sub));
          }
        }
      }
      if (targets.size === 0) return [];

      const woken: string[] = [];
      for (const member of roster.values()) {
        if (member.status !== "waiting") continue;
        if (member.name === authorNorm) continue;
        const matched = Array.from(targets).some((t) =>
          matchesPrefixOrExact(t, member.name),
        );
        if (!matched) continue;

        member.status = "working";
        woken.push(member.name);
        void Promise.resolve()
          .then(async () => {
            await sessionClient.synthetic({
              sessionID: member.sessionID,
              resume: true,
              text: `[Swarm Board @mention #${post.seq}] From @${post.author}${post.channel ? ` in #${post.channel}` : ""}:\n${post.message}\n\nRespond on board "${boardId}" if action is needed, then stop.`,
            });
            await sessionClient.wait({ sessionID: member.sessionID });
          })
          .then(() => {
            if (member.status === "working") {
              member.status = "waiting";
            }
          })
          .catch(async (err) => {
            if (member.status === "killed") return;
            member.status = "failed";
            member.lastError = err instanceof Error ? err.message : String(err);
            await postToBoard(storage, boardId, {
              author: member.name,
              message: `Worker @${member.name} failed during @mention wakeup: ${member.lastError}`,
            }).catch(() => {});
          });
      }
      return woken;
    },

    async killAll() {
      for (const [boardId, roster] of boards.entries()) {
        for (const member of roster.values()) {
          if (member.status !== "killed") {
            member.status = "killed";
            unregisterSwarmWorkerSession(member.sessionID);
            await Promise.resolve(
              sessionClient.interrupt?.({ sessionID: member.sessionID }),
            ).catch(() => {});
            if (member.worktreeDirectory && member.projectID && worktreeClient) {
              await worktreeClient
                .remove({
                  projectID: member.projectID,
                  directory: member.worktreeDirectory,
                  force: true,
                })
                .catch(() => {});
            }
          }
        }
        boards.delete(boardId);
      }
    },
  };
}
