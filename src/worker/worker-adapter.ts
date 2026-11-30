import type {
  ApprovalDecision,
  ApprovalRecord,
  CodexTransportInfo,
  InitializeResultSummary,
  TaskMode,
  WorkerKind,
} from '../types.js';
import type {
  NormalizedApprovalRequest,
  NormalizedCodexEvent,
  StartThreadInput,
  StartThreadResult,
  StartTurnInput,
} from '../codex/codex-adapter.js';

export interface IWorkerAdapter {
  readonly workerKind: WorkerKind;
  start(): Promise<InitializeResultSummary>;
  stop(): Promise<void>;
  isRunning(): boolean;
  getTransportInfo(): CodexTransportInfo;
  formatResumeCommand(threadId: string | null): string | null;
  startThread(input: StartThreadInput): Promise<StartThreadResult>;
  resumeThread(threadId: string, cwd: string, mode?: TaskMode): Promise<void>;
  startTurn(input: StartTurnInput): Promise<{ turnId: string }>;
  steerTurn(threadId: string, expectedTurnId: string, prompt: string): Promise<void>;
  interruptTurn(threadId: string, turnId: string): Promise<void>;
  trackApprovalRpcId(approvalId: string, rpcRequestId: string | number): void;
  canAutoApproveSingleUse?(approval: ApprovalRecord): boolean;
  replyApproval(approval: ApprovalRecord, decision: ApprovalDecision): void;
  rejectApprovalIfPending(approvalId: string, fallbackRpcRequestId: string, message: string): void;
  onEvent(handler: (event: NormalizedCodexEvent) => void): () => void;
  onApprovalRequest(handler: (req: NormalizedApprovalRequest) => void): () => void;
  onExit(handler: (info: { code: number | null; signal: string | null }) => void): () => void;
}
