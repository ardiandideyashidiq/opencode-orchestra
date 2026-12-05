import type { ResolvedBoostMode } from "./parser.js";
export declare function buildClassifyPrompt(task: string, additionalContext?: string): string;
export declare function buildCoderWorkerL0Prompt(task: string, additionalContext?: string): string;
export declare function buildCoderImprovementPrompt(task: string, priorAttempt: string, round: number, additionalContext?: string, spotCheckFeedback?: string): string;
export declare function buildInvestigatorWorkerL0Prompt(task: string, additionalContext?: string): string;
export declare function buildInvestigatorImprovementPrompt(task: string, priorAttempt: string, round: number, additionalContext?: string, spotCheckFeedback?: string): string;
export declare function buildOrchestratorVerifyPrompt(task: string, mode: ResolvedBoostMode, finalReport: string, additionalContext?: string): string;
