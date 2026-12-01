/** 自由对话的视图模型；接口字段映射见 ./api.ts */
import type { SourceReference } from "@/lib/types";
import type { LearningPlan, PlanChange } from "./plan";

export type MessageStatus = "complete" | "streaming" | "failed" | "cancelled";
export type MemoryKind = "misconception" | "mastery" | "preference";

export type MasteryLevel = "unmastered" | "learning" | "mastered" | "insufficient_evidence";

export interface KnowledgePoint {
  id: string;
  name: string;
  description: string;
  source: "memory" | "concept_graph" | "outline" | "quiz";
  sortOrder: number;
  parentId: string | null;
  level: MasteryLevel;
  score: number | null;
  confidence: number;
  lastEvidenceAt: string | null;
  memoryIds: string[];
  threadIds: string[];
}
export type LearnerMemoryStatus = "suspected" | "needs_review" | "improving" | "resolved" | "observed" | "uncertain";
export type Level = "beginner" | "some" | "fluent" | "exam";
export type ConversationKind = "chat" | "main" | "thread";
export type ThreadStatus = "open" | "resolved";
export type SpaceMaterialDisposition = "general" | "delete";

export interface ExerciseAttempt {
  problemId: string;
  assessment: "correct" | "incorrect" | "uncertain";
  issue: string | null;
  evidence: string;
}

export interface MemoryEvidence {
  conversationId: string | null;
  messageId: string | null;
  quote: string;
  reason: string;
  signal: "supports" | "contradicts";
  createdAt: string;
  sourceAvailable: boolean;
  /** message_quote：对话原话；quiz_attempt：随堂微测作答；inferred：依据（不是原话） */
  source: "message_quote" | "quiz_attempt" | "inferred";
}

export interface LearningActivity {
  days: Array<{ date: string; count: number }>;
  total: number;
}

export interface SpaceProgress {
  toReview: number;
  improving: number;
  mastered: number;
  openThreads: number;
  resolvedThreads: number;
  lastStudiedAt: string | null;
}

/** 学习空间：一条主线、若干支线、说明、资料和记忆 */
export interface Subject {
  id: string;
  name: string;
  description: string;
  instructions: string;
  goal: string;
  level: Level | null;
  color: string;
  icon?: string;
  mainConversationId: string | null;
  /** 主线对话的模型；null 表示用全局默认。 */
  mainModelKey: string | null;
  /** 本空间支线的默认模型；null 表示跟随主线。 */
  threadModelKey: string | null;
  progress: SpaceProgress;
  conversationCount: number;
  memoryCount: number;
  materialCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceInput {
  name?: string;
  goal?: string;
  level?: Level | null;
  color?: string;
  icon?: string;
  description?: string;
  instructions?: string;
  /** 本空间支线的默认模型；null 表示跟随主线。 */
  threadModelKey?: string | null;
}

export interface OutlineConfirmation {
  type: "outline_confirmed";
  subjectId: string;
  conversationId: string;
  confirmedAt: string;
  knowledgeIds: string[];
}

export interface SpaceOutline {
  subjectId: string;
  conversationId: string;
  revision: number;
  basedOnMaterials: boolean;
  chapters: Array<{
    title: string;
    points: Array<{ id: string; name: string; description: string; source: { id: string; title: string } | null }>;
  }>;
  confirmed: boolean;
  canGenerateRoute: boolean;
  confirmationEvent: OutlineConfirmation | null;
}

export type OutlineEdit =
  | { action: "confirm" }
  | { action: "delete"; pointId: string }
  | { action: "rename"; pointId: string; name: string };

export type DailyTaskLayer = "review" | "learn" | "apply" | "challenge";

export interface DailyTaskItem {
  id: string;
  layer: DailyTaskLayer;
  knowledgeId: string;
  title: string;
  basis: string;
  completionStandard: string;
  durationMinutes: number;
  status: "pending" | "confirmed" | "excluded";
  rescheduleTaskId: string | null;
}

export interface DailyTaskPlan {
  day: string;
  revision: number;
  availableMinutes: number;
  items: DailyTaskItem[];
}

export interface RouteItem {
  knowledgeId: string;
  name: string;
  activity: "learn" | "review";
  minutes: number;
  prerequisites: string[];
  level: KnowledgePoint["level"];
  compressed: boolean;
}

export interface RouteDraft {
  id: string;
  revision: number;
  status: "draft" | "confirmed";
  targetDate: string;
  dailyMinutes: number;
  totalMinutes: number;
  shortfallMinutes: number;
  milestones: Array<{ number: number; date: string; minutes: number; items: RouteItem[] }>;
  unscheduled: RouteItem[];
  suggestions: Array<{
    knowledgeId: string;
    name: string;
    kind: "compress" | "drop";
    reason: "prerequisite" | "weak" | "optional_review" | "leaf";
    savedMinutes: number;
    decision: "pending" | "accepted" | "rejected";
  }>;
  adjustmentReasons: Array<"mastery_changed" | "milestone_missed">;
}

export type RouteDecision = { revision: number } & (
  | { action: "confirm" }
  | { action: "tradeoff"; knowledgeId: string; accept: boolean }
  | { action: "target"; targetDate: string }
);

export interface LearnerMemory {
  id: string;
  kind: MemoryKind;
  topic: string;
  topicKey: string | null;
  summary: string;
  status: LearnerMemoryStatus;
  userCorrected: boolean;
  origin: "chat" | "diagnosis";
  /** null：通用记忆，在所有 Subject 中都可参考 */
  subjectId: string | null;
  tags: string[];
  evidence: MemoryEvidence[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryChange {
  action: "created" | "updated";
  memory: LearnerMemory;
}

/** 通用用户记忆（USER / MEMORY）的一次写入；只用于「已写入用户记忆」提示 */
export interface MemoryWriteItem {
  id: string;
  layer: "USER" | "MEMORY";
  content: string;
  sourceSpaces?: string[];
}

export interface MemoryPromotion extends MemoryWriteItem {
  resolved: boolean;
  updatedAt: string | null;
}

export type CuratedMemoryTarget = "user" | "memory";
export type MemoryMarkdownFiles = Partial<Record<CuratedMemoryTarget, string>>;

export interface AgentNotesView extends Record<CuratedMemoryTarget, string> {
  limits: Record<CuratedMemoryTarget, number>;
  updatedAt: Record<CuratedMemoryTarget, string | null>;
  promotions: MemoryPromotion[];
}

export interface MemoryImportPreview {
  token: string;
  items: Array<{
    target: CuratedMemoryTarget;
    index: number;
    status: "add" | "duplicate" | "overflow" | "blocked";
    text: string;
    reason: "format" | "injection" | "secret" | null;
  }>;
}

export interface MemoryVersionSummary {
  id: number;
  createdAt: string;
  source: "initial" | "migration" | "add" | "patch" | "remove" | "edit" | "delete" | "revoke"
    | "import" | "restore" | "before_compaction" | "compaction";
}

export interface MemoryVersion extends MemoryVersionSummary {
  content: string;
}

export interface CustomSkillDraft {
  name: string;
  role: "thread" | "chat" | "main";
  triggerKeywords: string;
  description: string;
  content: string;
}

export interface CustomSkill extends CustomSkillDraft {
  id: string;
  enabled: boolean;
  source: "manual" | "ai" | "community";
}

export interface CustomSkillVersion {
  id: string;
  action: "legacy" | "create" | "edit" | "patch" | "disable" | "enable" | "restore" | "undo";
  createdAt: string;
  snapshot: Omit<CustomSkill, "id">;
}

export interface SkillImportPreview {
  token: string | null;
  fullText: string;
  targetName: string;
  nameConflict: boolean;
  attachments: string[];
  ignoredScripts: string[];
  ignoredFiles: string[];
  toolDeclaration: boolean;
  allowedTools: string[];
  ignoredTools: string[];
  findings: { path: string; line: number; category: "injection" | "secret" | "permissions" }[];
  truncations: { path: string; field: "name" | "description" | "content" | "attachment"; original: number; limit: number }[];
}

export interface SkillWriteItem {
  id: string;
  skillId: string;
  action: "create" | "patch" | "disable";
  name: string;
  description: string;
  content: string;
  revoked: boolean;
}

export interface TokenUsage {
  requests: number;
  reportedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number | null;
}

export interface SpaceUsage {
  total: TokenUsage;
  conversations: Record<string, TokenUsage>;
}

/** 学习空间记忆汇总进总记忆（USER 笔记）的状态。 */
export interface SpaceMemorySync {
  syncedAt: string | null;
  nextSyncAt: string | null;
  /** 当前写在总记忆里的那条摘要；还没同步过或空间没有可汇总的记忆时为 null。 */
  entry: string | null;
  intervalDays: number;
}

export type SpaceMemorySyncStatus = "synced" | "unchanged" | "not_due" | "error";

/** 本空间 Memory.md 的一次写入：来自支线合并、主线整理或用户手动编辑。 */
export interface SpaceMemoryNoteWrite {
  id: string;
  action: "add" | "patch" | "remove" | "replace";
  content: string;
  oldText: string;
  source: "thread" | "main" | "user";
  sourceId: string | null;
  sourceTitle: string | null;
  createdAt: string;
  revoked: boolean;
}

/** 学习空间的 Memory.md：主线整理的学习记录，主线和支线每轮都会读取。 */
export interface SpaceMemoryNotes {
  entries: string[];
  /** 当前字数（每条一行）。 */
  size: number;
  updatedAt: string | null;
  limit: number;
  history: SpaceMemoryNoteWrite[];
}

export interface SpaceMemoryConsolidation extends SpaceMemoryNotes {
  added: number;
  modified: number;
  deleted: number;
}

/** 已合并支线的小结卡，也就是每条支线的记忆。 */
export interface SpaceThreadNote {
  threadId: string;
  messageId: string;
  title: string;
  summary: string;
  takeaways: string[];
  mergedAt: string;
  status: string;
}

export interface ThreadProposal {
  id: string;
  title: string;
  task: string;
  reason: string;
  threadId: string | null;
}

export interface ReviewProposalItem {
  knowledgeId: string;
  knowledgeName: string;
  reason: "misconception" | "quiz_mistake" | "mastery";
  dueDate: string;
  scheduledDate: string;
  durationMinutes: number;
  reviewStep: number;
  missed: boolean;
}

export interface ReviewProposal {
  status: "pending" | "confirmed" | "deferred";
  items: ReviewProposalItem[];
  selectedKnowledgeIds: string[];
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  seq: number;
  role: "user" | "assistant";
  kind: "text" | "exercise";
  content: string;
  status: MessageStatus;
  error: string | null;
  replyTo: string | null;
  problemId: string | null;
  attempt: ExerciseAttempt | null;
  memoryChanges: MemoryChange[];
  /** 该条回复触发的通用记忆写入；历史消息可能没有此字段 */
  memoryWrites?: MemoryWriteItem[];
  skillWrites?: SkillWriteItem[];
  usedMemoryIds: string[];
  suggestedProblemId: string | null;
  sources: SourceReference[];
  truncated: boolean;
  /** 模型返回的思考过程（服务商不提供时为空）；只用于展示，不会再发给模型 */
  reasoning?: string;
  files?: GeneratedFile[];
  toolCalls: ToolCallView[];
  toolContextSummary?: string;
  pendingApproval: ToolApproval | null;
  preferencePrompt: { id: string; text: string; content: string } | null;
  nextActions: Array<"quiz" | "schedule" | "save_note" | "weak_points">;
  threadSummary: ThreadSummary | null;
  checkpointAvailable?: boolean;
  checkpointBlockedReason?: string | null;
  threadProposals?: ThreadProposal[];
  reviewProposal?: ReviewProposal | null;
  routeDraft?: RouteDraft | null;
  /** 主线用户消息下要展示的支线卡；标题与状态按 id 从支线列表实时取 */
  dispatchedThreads?: Array<{ threadId: string }>;
  /** 隐藏的系统事件消息（如支线汇报唤醒协调者），学习者看不到 */
  systemEvent?: SystemEvent | null;
  spaceOutlineCard?: boolean;
  planChanges?: PlanChange[];
  createdAt: string;
}

/** AI 生成或修改出来的文件（docx / pptx / xlsx / pdf / md），可以下载 */
export interface GeneratedFile {
  id: string;
  name: string;
  kind: string;
  size: number;
}

export interface ToolCallView {
  id: string;
  name: string;
  arguments: string;
  output: string;
  ok: boolean;
}

export interface ToolApproval {
  id: string;
  name: string;
  arguments: string;
}

export interface ThreadSummary {
  threadId: string;
  title: string;
  summary: string;
  takeaways: string[];
  memoryIds: string[];
}

/** 服务端写入的隐藏系统事件；目前只有支线汇报唤醒协调者一种 */
export interface SystemEvent {
  type: string;
  reportIds: string[];
  threadIds: string[];
}

export interface MessageAnchor {
  messageId: string;
  role: "user" | "assistant";
  excerpt: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  titleSource: "pending" | "auto" | "user";
  subjectId: string | null;
  kind: ConversationKind;
  parentId: string | null;
  threadStatus: ThreadStatus | null;
  executionStatus?: ExecutionStatus | null;
  anchor: MessageAnchor | null;
  activeProblemId: string | null;
  legacySessionId: string | null;
  messageCount: number;
  preview: string;
  modelKey: string | null;
  generating: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ContextSummary {
  summary: string;
  upToSeq: number;
}

export interface Conversation extends ConversationSummary {
  messages: ChatMessage[];
  contextSummary?: ContextSummary | null;
}

/** 微测作答结果；answerIndex / explanation 只在作答后由服务端给出 */
export interface QuizAttemptResult {
  quizId: string;
  attemptId: string;
  optionIndex: number;
  correct: boolean;
  answerIndex: number;
  explanation: string;
  /** 该题此前已作答，返回的是首次结果 */
  repeated: boolean;
  /** 本次提交写入的记忆变化；重放和刷新恢复时为空 */
  memoryChanges: MemoryChange[];
  /** 本次提交推进完成的计划步骤 */
  planStep: { id: string; title: string } | null;
}

export type ExecutionStatus = "queued" | "working" | "waiting" | "idle" | "failed" | "cancelled";

/** 一次发送 / 重新生成的流式事件，已映射为视图模型 */
export type StreamEvent =
  | { type: "connection"; reconnecting: boolean }
  | { type: "thread_dispatched"; threadId: string }
  | { type: "start"; conversation: ConversationSummary | null; userMessage: ChatMessage | null;
      assistantMessage: ChatMessage | null; discardedIds: string[]; replayed: boolean; modelNotice: string | null }
  | { type: "model_notice"; detail: string }
  | ({ type: "context_compressed" } & ContextSummary)
  | { type: "context_compressed"; messageId: string; summary: string }
  | { type: "delta"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "file"; file: GeneratedFile }
  | { type: "done"; message: ChatMessage | null; discardedIds?: string[] }
  | { type: "cancelled"; message: ChatMessage | null; discardedIds?: string[] }
  | { type: "error"; detail: string; statusCode: number; message: ChatMessage | null; discardedIds?: string[] }
  | { type: "analysis"; userMessage: ChatMessage | null; assistantMessage: ChatMessage | null; skipped: boolean }
  | { type: "memory_write"; items: MemoryWriteItem[] }
  | { type: "tool_start"; id: string; name: string; arguments: string }
  | { type: "tool_end"; id: string; name: string; ok: boolean; output: string }
  | { type: "tool_approval"; id: string; name: string; arguments: string }
  | { type: "plan"; plan: LearningPlan };
