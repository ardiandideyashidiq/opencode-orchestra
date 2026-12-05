import { type BoostMode, type ModelRef, type ResolvedBoostMode, type SessionMessageLike } from "./parser.js";
export interface WorkerRuntimeMeta {
    readOnly?: boolean;
    swarmWorker?: {
        boardId: string;
        workerId: string;
        initialSeenSeq?: number;
    };
}
export interface BoostSessionClient {
    get?(input: {
        sessionID: string;
    }): Promise<{
        model?: ModelRef;
        projectID?: string;
    }>;
    create(input: {
        parentID?: string;
        title?: string;
        model?: ModelRef;
        location?: {
            directory: string;
        };
    }): Promise<{
        id: string;
    }>;
    prompt(input: {
        sessionID: string;
        text: string;
    }): Promise<unknown>;
    wait(input: {
        sessionID: string;
    }): Promise<void>;
    interrupt?(input: {
        sessionID: string;
    }): Promise<unknown>;
    context(input: {
        sessionID: string;
    }): Promise<readonly SessionMessageLike[]>;
    generate(input: {
        sessionID: string;
        prompt: string;
    }): Promise<{
        text: string;
    }>;
}
export interface BoostPipelineOptions {
    sessionID: string;
    task: string;
    additionalContext?: string;
    continueSessionID?: string;
    mode?: BoostMode;
    improvementRounds?: number;
    maxExtraVerificationRounds?: number;
    modelOverride?: ModelRef;
    onProgress?: (status: string) => void | Promise<void>;
    signal?: AbortSignal;
}
export interface BoostPipelineResult {
    mode: ResolvedBoostMode;
    roundsExecuted: number;
    childSessionIDs: string[];
    report: string;
    verificationVerdict: "PASS" | "FAIL" | "SKIPPED";
    verificationNote: string;
}
export declare function throwIfAborted(signal?: AbortSignal, label?: string): void;
export declare function runIsolatedWorker(sessionClient: BoostSessionClient, parentID: string, title: string, promptText: string, modelOverride?: ModelRef, signal?: AbortSignal, location?: {
    directory: string;
}, continueSessionID?: string, runtimeMeta?: WorkerRuntimeMeta): Promise<{
    sessionID: string;
    text: string;
}>;
export declare function runBoostPipeline(sessionClient: BoostSessionClient, options: BoostPipelineOptions): Promise<BoostPipelineResult>;
