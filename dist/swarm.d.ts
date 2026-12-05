import { type PluginStorage } from "./board.js";
import { type ModelRef, type ResolvedSwarmMode, type SwarmMode } from "./parser.js";
import { type BoostSessionClient } from "./pipeline.js";
export interface SwarmWorktreeClient {
    create(input: {
        projectID: string;
        name?: string;
    }): Promise<{
        directory: string;
        branch?: string;
    }>;
    remove(input: {
        projectID: string;
        directory: string;
        force: boolean;
    }): Promise<void>;
}
export interface SwarmPipelineOptions {
    sessionID: string;
    task: string;
    additionalContext?: string;
    mode?: SwarmMode;
    workers?: number;
    useWorktree?: boolean;
    projectID?: string;
    storage?: PluginStorage;
    worktree?: SwarmWorktreeClient;
    modelOverride?: ModelRef;
    onProgress?: (status: string) => void | Promise<void>;
    signal?: AbortSignal;
}
export interface SwarmWorkerRecord {
    id: string;
    slice: string;
    status: "completed" | "failed";
    sessionID?: string;
    worktreeDirectory?: string;
    worktreeFallback?: boolean;
    output?: string;
    error?: string;
}
export interface SwarmPipelineResult {
    boardId: string;
    boardPostsCount: number;
    worktreesUsed: number;
    mode: ResolvedSwarmMode;
    workerCount: number;
    succeededWorkers: number;
    failedWorkers: number;
    childSessionIDs: string[];
    blackboard: string;
    report: string;
}
export declare function buildSwarmClassifyPrompt(task: string): string;
export declare function buildSwarmSlicePlannerPrompt(task: string, workerCount: number, additionalContext?: string): string;
export declare function buildSwarmWorkerPrompt(task: string, workerId: string, slice: string, stageLabel: string, boardId?: string, additionalContext?: string): string;
export declare function buildSwarmCritiqueWorkerPrompt(task: string, blackboard: string, stage1Outputs: string, additionalContext?: string): string;
export declare function buildSwarmSentinelPrompt(task: string, blackboard: string, stage1Outputs: string, additionalContext?: string): string;
export declare function buildSwarmSynthesizerPrompt(task: string, mode: ResolvedSwarmMode, blackboard: string, workerOutputs: string, critiqueReport?: string, additionalContext?: string): string;
export declare function renderSwarmBlackboard(task: string, mode: ResolvedSwarmMode, records: readonly SwarmWorkerRecord[], stage2Status?: string): string;
export declare function runSwarmPipeline(sessionClient: BoostSessionClient, options: SwarmPipelineOptions): Promise<SwarmPipelineResult>;
