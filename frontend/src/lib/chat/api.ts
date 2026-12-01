/** 自由对话接口：REST + Server-Sent Events。接口字段（snake_case）只在这里出现。 */
import { ApiError } from "@/lib/api/errors";
import { authHeader, mapSource, readDetail, request, statusToKind, type WireSource } from "@/lib/api/http-client";
import { API_BASE_URL } from "@/lib/config";
import type { Problem } from "@/lib/types";
import { mapPlan, mapPlanChanges } from "./plan";
import type { ChatMode } from "./modes";
import type {
  AgentNotesView,
  ChatMessage, Conversation, ConversationSummary, GeneratedFile, KnowledgePoint, LearnerMemory, LearnerMemoryStatus, MemoryChange,
  MemoryWriteItem, SpaceInput, QuizAttemptResult, ReviewProposal, StreamEvent, Subject, TokenUsage, SpaceUsage,
  SpaceMaterialDisposition, SpaceMemorySync, SpaceMemorySyncStatus, SpaceMemoryNotes, SpaceMemoryConsolidation, SpaceThreadNote,
  CuratedMemoryTarget, MemoryImportPreview, MemoryMarkdownFiles, MemoryVersion, MemoryVersionSummary,
  CustomSkill, CustomSkillDraft, CustomSkillVersion, SkillImportPreview, SkillWriteItem,
  SpaceOutline, OutlineEdit, RouteDecision, RouteDraft, RouteItem,
  DailyTaskPlan, LearningActivity,
} from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any -- wire payloads are mapped field by field below */
type Wire = any;

export interface AsideHistoryItem {
  role: "user" | "assistant";
  content: string;
}

export interface AsideBody {
  selection: string;
  question: string;
  history: AsideHistoryItem[];
}

export function mapSpaceOutline(data: Wire): SpaceOutline {
  const event = data.confirmation_event;
  return {
    subjectId: data.subject_id, conversationId: data.conversation_id, revision: data.revision,
    basedOnMaterials: data.based_on_materials, chapters: data.chapters, confirmed: data.confirmed,
    canGenerateRoute: data.can_generate_route,
    confirmationEvent: event ? {
      type: event.type, subjectId: event.subject_id, conversationId: event.conversation_id,
      confirmedAt: event.confirmed_at, knowledgeIds: event.knowledge_ids,
    } : null,
  };
}

export function mapKnowledgePoint(data: Wire): KnowledgePoint {
  return {
    id: data.id, name: data.name, description: data.description, source: data.source,
    sortOrder: data.sort_order, parentId: data.parent_id ?? null, level: data.level,
    score: data.score ?? null, confidence: data.confidence, lastEvidenceAt: data.last_evidence_at ?? null,
    memoryIds: data.memory_ids ?? [], threadIds: data.thread_ids ?? [],
  };
}

export const MEMORY_MARKDOWN_NAMES: Record<CuratedMemoryTarget, string> = { user: "USER.md", memory: "MEMORY.md" };

function mapMemoryVersion(data: Wire): MemoryVersionSummary {
  return { id: data.id, source: data.source, createdAt: data.created_at };
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

interface SendMessageBody {
  content: string;
  client_request_id: string;
  mode?: ChatMode;
}

function mapMemorySync(data: Wire): SpaceMemorySync {
  return {
    syncedAt: data.synced_at ?? null,
    nextSyncAt: data.next_sync_at ?? null,
    entry: data.entry ?? null,
    intervalDays: Number(data.interval_days ?? 1),
  };
}

function mapMemoryNotes(data: Wire): SpaceMemoryNotes {
  return {
    entries: data.entries ?? [],
    size: Number(data.size ?? 0),
    updatedAt: data.updated_at ?? null,
    limit: Number(data.limit ?? 0),
    history: (data.history ?? []).map((item: Wire) => ({
      id: item.id, action: item.action, content: item.content ?? "", oldText: item.old_text ?? "",
      source: item.source, sourceId: item.source_id ?? null, sourceTitle: item.source_title ?? null,
      createdAt: item.created_at, revoked: Boolean(item.revoked),
    })),
  };
}

function mapUsage(data: Wire): TokenUsage {
  return { requests: data.requests, reportedRequests: data.reported_requests,
    inputTokens: data.input_tokens, outputTokens: data.output_tokens, cachedTokens: data.cached_tokens ?? null };
}

function mapMemory(data: Wire): LearnerMemory {
  return {
    id: data.id, kind: data.kind, topic: data.topic, topicKey: data.topic_key, summary: data.summary,
    status: data.status, userCorrected: data.user_corrected, origin: data.origin,
    subjectId: data.subject_id ?? null, tags: data.tags ?? [],
    createdAt: data.created_at, updatedAt: data.updated_at,
    evidence: (data.evidence ?? []).map((item: Wire) => ({
      conversationId: item.conversation_id, messageId: item.message_id, quote: item.quote, reason: item.reason,
      signal: item.signal, createdAt: item.created_at, sourceAvailable: item.source_available,
      source: item.source === "quiz_attempt" ? "quiz_attempt" : item.source === "inferred" ? "inferred" : "message_quote",
    })),
  };
}

function mapMemoryChanges(raw: Wire): MemoryChange[] {
  return (raw ?? []).map((change: Wire): MemoryChange => ({ action: change.action, memory: mapMemory(change.memory) }));
}

function sourceSpaces(raw: Wire): string[] {
  return Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string" && Boolean(name)) : [];
}

export function mapMemoryWrites(raw: Wire): MemoryWriteItem[] {
  return (Array.isArray(raw) ? raw : []).filter((item: Wire) => item && typeof item.id === "string" && item.id)
    .map((item: Wire): MemoryWriteItem => ({
      id: String(item.id),
      layer: item.layer === "MEMORY" ? "MEMORY" : "USER",
      content: String(item.content ?? ""),
      ...(Array.isArray(item.source_spaces) ? { sourceSpaces: sourceSpaces(item.source_spaces) } : {}),
    }));
}

function mapAgentNotes(data: Wire): AgentNotesView {
  const promotions: Wire[] = Array.isArray(data.promotions) ? data.promotions : [];
  const byId = new Map(promotions.filter((item) => item?.id).map((item) => [item.id, item]));
  return {
    user: data.user ?? "",
    memory: data.memory ?? "",
    limits: { user: data.limits?.user ?? 1375, memory: data.limits?.memory ?? 2200 },
    updatedAt: { user: data.updated_at?.user ?? null, memory: data.updated_at?.memory ?? null },
    promotions: mapMemoryWrites(promotions).map((item) => ({
      ...item, resolved: Boolean(byId.get(item.id)?.resolved), updatedAt: byId.get(item.id)?.updated_at ?? null,
    })),
  };
}

function mapReviewProposal(data: Wire): ReviewProposal {
  return {
    status: data.status,
    selectedKnowledgeIds: data.selected_knowledge_ids,
    items: data.items.map((item: Wire) => ({
      knowledgeId: item.knowledge_id, knowledgeName: item.knowledge_name, reason: item.reason,
      dueDate: item.due_date, scheduledDate: item.scheduled_date, durationMinutes: item.duration_minutes,
      reviewStep: item.review_step, missed: item.missed,
    })),
  };
}

function mapRouteItem(data: Wire): RouteItem {
  return {
    knowledgeId: data.knowledge_id, name: data.name, activity: data.activity, minutes: data.minutes,
    prerequisites: data.prerequisites, level: data.level, compressed: data.compressed,
  };
}

function mapRouteDraft(data: Wire): RouteDraft {
  return {
    id: data.id, revision: data.revision, status: data.status, targetDate: data.target_date,
    dailyMinutes: data.daily_minutes, totalMinutes: data.total_minutes, shortfallMinutes: data.shortfall_minutes,
    milestones: data.milestones.map((item: Wire) => ({
      number: item.number, date: item.date, minutes: item.minutes, items: item.items.map(mapRouteItem),
    })),
    unscheduled: data.unscheduled.map(mapRouteItem),
    suggestions: data.suggestions.map((item: Wire) => ({
      knowledgeId: item.knowledge_id, name: item.name, kind: item.kind, reason: item.reason,
      savedMinutes: item.saved_minutes, decision: item.decision,
    })),
    adjustmentReasons: data.adjustment_reasons,
  };
}

function mapSkillWrites(raw: Wire): SkillWriteItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((item: Wire): SkillWriteItem[] => {
    if (!item || typeof item.id !== "string" || typeof item.skill_id !== "string"
      || !["create", "patch", "disable"].includes(item.action)) return [];
    return [{
      id: item.id, skillId: item.skill_id, action: item.action, name: String(item.name ?? ""),
      description: String(item.description ?? ""), content: String(item.content ?? ""), revoked: item.revoked === true,
    }];
  });
}

function mapMessage(data: Wire): ChatMessage {
  return {
    id: data.id, conversationId: data.conversation_id, seq: data.seq, role: data.role, kind: data.kind,
    content: data.content, status: data.status, error: data.error ?? null, replyTo: data.reply_to ?? null,
    problemId: data.problem_id ?? null,
    attempt: data.attempt ? {
      problemId: data.attempt.problem_id, assessment: data.attempt.assessment,
      issue: data.attempt.issue ?? null, evidence: data.attempt.evidence,
    } : null,
    memoryChanges: mapMemoryChanges(data.memory_changes),
    memoryWrites: Array.isArray(data.memory_writes) ? mapMemoryWrites(data.memory_writes) : undefined,
    skillWrites: mapSkillWrites(data.skill_writes),
    usedMemoryIds: data.used_memory_ids ?? [],
    suggestedProblemId: data.suggested_problem_id ?? null,
    sources: (data.sources ?? []).map((source: WireSource) => mapSource(source)),
    truncated: Boolean(data.truncated),
    reasoning: String(data.reasoning ?? ""),
    files: (Array.isArray(data.files) ? data.files : []).map(mapFile),
    toolCalls: (data.tool_calls ?? []).map((call: Wire) => ({
      id: String(call.id), name: String(call.name), arguments: String(call.arguments ?? ""),
      output: String(call.output ?? ""), ok: call.ok !== false,
    })),
    toolContextSummary: String(data.tool_context_summary ?? ""),
    pendingApproval: data.pending_approval ? {
      id: String(data.pending_approval.id), name: String(data.pending_approval.name),
      arguments: String(data.pending_approval.arguments ?? ""),
    } : null,
    preferencePrompt: data.preference_prompt && data.preference_prompt.id ? {
      id: String(data.preference_prompt.id), text: String(data.preference_prompt.text ?? ""),
      content: String(data.preference_prompt.content ?? ""),
    } : null,
    nextActions: (Array.isArray(data.next_actions) ? data.next_actions : []).filter((item: string) =>
      item === "quiz" || item === "schedule" || item === "save_note" || item === "weak_points"),
    checkpointAvailable: Boolean(data.checkpoint_available),
    checkpointBlockedReason: data.checkpoint_blocked_reason ?? null,
    threadProposals: (data.thread_proposals ?? []).map((p: Wire) => ({
      id: p.id, title: p.title, task: p.task, reason: p.reason, threadId: p.thread_id ?? null,
    })),
    reviewProposal: data.review_proposal ? mapReviewProposal(data.review_proposal) : null,
    routeDraft: data.route_draft ? mapRouteDraft(data.route_draft) : null,
    dispatchedThreads: (Array.isArray(data.dispatched_threads) ? data.dispatched_threads : [])
      .map((item: Wire) => ({ threadId: String(item.thread_id) })),
    systemEvent: data.system_event && data.system_event.type ? {
      type: String(data.system_event.type),
      reportIds: Array.isArray(data.system_event.report_ids) ? data.system_event.report_ids.map(String) : [],
      threadIds: Array.isArray(data.system_event.thread_ids) ? data.system_event.thread_ids.map(String) : [],
    } : null,
    spaceOutlineCard: data.space_outline_card === true,
    threadSummary: data.thread_summary ? {
      threadId: data.thread_summary.thread_id, title: data.thread_summary.title, summary: data.thread_summary.summary,
      takeaways: data.thread_summary.takeaways ?? [], memoryIds: data.thread_summary.memory_ids ?? [],
    } : null,
    planChanges: mapPlanChanges(data.plan_changes),
    createdAt: data.created_at,
  };
}

function mapSummary(data: Wire): ConversationSummary {
  return {
    id: data.id, title: data.title, titleSource: data.title_source, subjectId: data.subject_id ?? null,
    kind: data.kind ?? "chat", parentId: data.parent_id ?? null, threadStatus: data.thread_status ?? null,
    executionStatus: data.execution_status ?? null,
    anchor: data.anchor ? { messageId: data.anchor.message_id, role: data.anchor.role, excerpt: data.anchor.excerpt } : null,
    activeProblemId: data.active_problem_id,
    legacySessionId: data.legacy_session_id, messageCount: data.message_count, preview: data.preview,
    modelKey: typeof data.model_key === "string" && data.model_key ? data.model_key : null,
    generating: Boolean(data.generating), createdAt: data.created_at, updatedAt: data.updated_at,
  };
}

function mapSubject(data: Wire): Subject {
  return {
    id: data.id, name: data.name, description: data.description, instructions: data.instructions,
    goal: data.goal ?? "", level: data.level ?? null, color: data.color ?? "#3d6fdb",
    icon: data.icon ?? "graduation-cap",
    mainConversationId: data.main_conversation_id ?? null,
    mainModelKey: data.main_model_key ?? null,
    threadModelKey: data.thread_model_key ?? null,
    progress: {
      toReview: data.progress?.to_review ?? 0, improving: data.progress?.improving ?? 0,
      mastered: data.progress?.mastered ?? 0, openThreads: data.progress?.open_threads ?? 0,
      resolvedThreads: data.progress?.resolved_threads ?? 0, lastStudiedAt: data.progress?.last_studied_at ?? null,
    },
    conversationCount: data.conversation_count, memoryCount: data.memory_count, materialCount: data.material_count,
    createdAt: data.created_at, updatedAt: data.updated_at,
  };
}

function spaceBody(input: SpaceInput): Wire {
  const body: Wire = {};
  if (input.name !== undefined) body.name = input.name;
  if (input.goal !== undefined) body.goal = input.goal;
  if (input.level !== undefined) body.level = input.level;
  if (input.color !== undefined) body.color = input.color;
  if (input.icon !== undefined) body.icon = input.icon;
  if (input.description !== undefined) body.description = input.description;
  if (input.instructions !== undefined) body.instructions = input.instructions;
  if (input.threadModelKey !== undefined) body.thread_model_key = input.threadModelKey;
  return body;
}

function mapConversation(data: Wire): Conversation {
  return { ...mapSummary(data), messages: (data.messages ?? []).map(mapMessage),
    contextSummary: data.context_summary?.summary
      ? { summary: String(data.context_summary.summary), upToSeq: Number(data.context_summary.up_to_seq) }
      : null };
}

const maybe = <T,>(value: Wire, map: (data: Wire) => T): T | null => (value ? map(value) : null);

function mapFile(data: Wire): GeneratedFile {
  return { id: String(data.id), name: String(data.name ?? "文件"), kind: String(data.kind ?? ""), size: Number(data.size ?? 0) };
}

function mapEvent(type: string, data: Wire): StreamEvent | null {
  switch (type) {
    case "thread_dispatched":
      return { type, threadId: String(data.thread_id) };
    case "start":
      return { type, conversation: maybe(data.conversation, mapSummary), userMessage: maybe(data.user_message, mapMessage),
        assistantMessage: maybe(data.assistant_message, mapMessage), discardedIds: data.discarded_ids ?? [],
        replayed: Boolean(data.replayed),
        modelNotice: typeof data.model_notice === "string" && data.model_notice ? data.model_notice : null };
    case "model_notice":
      return { type: "model_notice", detail: String(data.detail ?? "") };
    case "context_compressed":
      return data.message_id
        ? { type, summary: String(data.summary), messageId: String(data.message_id) }
        : { type, summary: String(data.summary), upToSeq: Number(data.up_to_seq) };
    case "delta":
      return { type, text: String(data.text ?? "") };
    case "file":
      return { type, file: mapFile(data) };
    case "reasoning":
      return { type, text: String(data.text ?? "") };
    case "done":
    case "cancelled":
      return {
        type,
        message: maybe(data.message, mapMessage),
        ...(Array.isArray(data.discarded_ids) ? { discardedIds: data.discarded_ids.map(String) } : {}),
      };
    case "error":
      return {
        type, detail: String(data.detail ?? "生成失败"), statusCode: Number(data.status_code ?? 500),
        message: maybe(data.message, mapMessage),
        ...(Array.isArray(data.discarded_ids) ? { discardedIds: data.discarded_ids.map(String) } : {}),
      };
    case "analysis":
      return { type, userMessage: maybe(data.user_message, mapMessage),
        assistantMessage: maybe(data.assistant_message, mapMessage), skipped: Boolean(data.skipped) };
    case "memory_write":
      return { type: "memory_write", items: mapMemoryWrites(data.items) };
    case "tool_start":
      return { type: "tool_start", id: String(data.id), name: String(data.name ?? ""), arguments: String(data.arguments ?? "") };
    case "tool_approval":
      return { type: "tool_approval", id: String(data.id), name: String(data.name ?? ""), arguments: String(data.arguments ?? "") };
    case "tool_end":
      return { type: "tool_end", id: String(data.id), name: String(data.name ?? ""), ok: Boolean(data.ok), output: String(data.output ?? "") };
    case "plan":
      return { type: "plan", plan: mapPlan(data) };
    default:
      return null;
  }
}

const root = API_BASE_URL;

/** 服务端存的一次实验台运行（字段名照搬后端） */
export interface PlaygroundRun {
  id: string;
  playground_id: string;
  status: string;
  passed: number;
  total: number;
  code: string;
  created_at: string;
}
export function mapQuizAttempt(data: Wire): QuizAttemptResult {
  return {
    quizId: data.quiz_id, attemptId: data.attempt_id, optionIndex: data.option_index, correct: Boolean(data.correct),
    answerIndex: data.answer_index, explanation: String(data.explanation ?? ""), repeated: Boolean(data.repeated),
    memoryChanges: mapMemoryChanges(data.memory_changes),
    planStep: data.plan_step && data.plan_step.id ? { id: String(data.plan_step.id), title: String(data.plan_step.title ?? "") } : null,
  };
}

const path = (id: string) => `/api/conversations/${encodeURIComponent(id)}`;

export interface QueuedMessage {
  id: string;
  content: string;
  status: "pending" | "dispatched" | "cancelled";
  run_id: string | null;
}
export interface Outbox { paused: boolean; items: QueuedMessage[] }

export interface SystemSkill {
  id: string;
  category: "read" | "make";
  name: string;
  nameEn: string;
  summary: string;
  summaryEn: string;
  content: string;
}

function mapCustomSkillSnapshot(item: Wire): CustomSkillVersion["snapshot"] {
  return {
    name: item.name,
    role: item.role === "chat" || item.role === "main" ? item.role : "thread",
    triggerKeywords: item.trigger_keywords ?? "",
    description: item.description ?? "",
    content: item.content ?? "",
    enabled: Boolean(item.enabled),
    source: item.source === "ai" || item.source === "community" ? item.source : "manual",
  };
}

function mapCustomSkill(item: Wire): CustomSkill {
  return { id: item.id, ...mapCustomSkillSnapshot(item) };
}

function toSystemSkill(item: Wire): SystemSkill {
  return {
    id: String(item.id),
    category: item.category === "make" ? "make" : "read",
    name: String(item.name ?? ""),
    nameEn: String(item.name_en ?? item.name ?? ""),
    summary: String(item.summary ?? ""),
    summaryEn: String(item.summary_en ?? item.summary ?? ""),
    content: String(item.content ?? ""),
  };
}

export function mapDailyTasks(data: Wire): DailyTaskPlan {
  return {
    day: data.day,
    revision: data.revision,
    availableMinutes: data.available_minutes,
    items: data.items.map((item: Wire) => ({
      id: item.id, layer: item.layer, knowledgeId: item.knowledge_id, title: item.title, basis: item.basis,
      completionStandard: item.completion_standard, durationMinutes: item.duration_minutes,
      status: item.status, rescheduleTaskId: item.reschedule_task_id ?? null,
    })),
  };
}

export const chatApi = {
  async getDailyTasks(subjectId: string, language: "zh" | "en"): Promise<DailyTaskPlan> {
    return mapDailyTasks(await request(root, `/api/subjects/${encodeURIComponent(subjectId)}/daily-tasks?language=${language}`, {
      cache: "no-store",
    }));
  },
  async confirmDailyTasks(subjectId: string, day: string, revision: number, selectedIds: string[]): Promise<DailyTaskPlan> {
    return mapDailyTasks(await request(root, `/api/subjects/${encodeURIComponent(subjectId)}/daily-tasks/confirm`, {
      method: "POST", body: JSON.stringify({ day, revision, selected_ids: selectedIds }),
    }));
  },
  async decideReviewProposal(conversationId: string, messageId: string, selectedKnowledgeIds: string[] | null): Promise<ReviewProposal> {
    return mapReviewProposal(await request(root, `${path(conversationId)}/messages/${encodeURIComponent(messageId)}/review-proposal`, {
      method: "POST", body: JSON.stringify({ selected_knowledge_ids: selectedKnowledgeIds }),
    }));
  },
  async decideRouteDraft(conversationId: string, messageId: string, decision: RouteDecision): Promise<RouteDraft> {
    const { action, revision } = decision;
    const details = decision.action === "tradeoff" ? { knowledge_id: decision.knowledgeId, accept: decision.accept }
      : decision.action === "target" ? { target_date: decision.targetDate } : {};
    return mapRouteDraft(await request(root, path(conversationId) + "/messages/" + encodeURIComponent(messageId) + "/route-draft", {
      method: "POST", body: JSON.stringify({ action, revision, ...details }),
    }));
  },
  outbox(id: string): Promise<Outbox> {
    return request(root, `${path(id)}/outbox`, { cache: "no-store" });
  },
  enqueue(id: string, content: string, clientRequestId: string, mode?: ChatMode): Promise<QueuedMessage> {
    return request(root, `${path(id)}/outbox`, {
      method: "POST", body: JSON.stringify({ content, client_request_id: clientRequestId, mode }),
    });
  },
  editQueued(id: string, itemId: string, content: string): Promise<Outbox> {
    return request(root, `${path(id)}/outbox/${encodeURIComponent(itemId)}`, { method: "PATCH", body: JSON.stringify({ content }) });
  },
  removeQueued(id: string, itemId: string): Promise<Outbox> {
    return request(root, `${path(id)}/outbox/${encodeURIComponent(itemId)}`, { method: "DELETE" });
  },
  resumeQueue(id: string): Promise<Outbox> {
    return request(root, `${path(id)}/outbox/resume`, { method: "POST" });
  },
  subscribe(id: string, runId: string, onEvent: (event: StreamEvent) => void, signal: AbortSignal) {
    return stream(`${path(id)}/runs/${encodeURIComponent(runId)}/events`, undefined, onEvent, signal, "GET");
  },
  /** 提交微测作答；同一 actionId 重发安全，题目已作答时返回首次结果（repeated） */
  async submitQuizAttempt(quizId: string, input: { actionId: string; optionIndex: number }): Promise<QuizAttemptResult> {
    return mapQuizAttempt(await request(root, `/api/quizzes/${encodeURIComponent(quizId)}/attempts`, {
      method: "POST", body: JSON.stringify({ action_id: input.actionId, option_index: input.optionIndex }),
    }));
  },
  /** 会话内所有已作答的微测，key 为 quizId，刷新后用来恢复作答状态 */
  async listQuizAttempts(conversationId: string): Promise<Record<string, QuizAttemptResult>> {
    const data = await request<Record<string, Wire>>(root, `${path(conversationId)}/quiz-attempts`, { cache: "no-store" });
    return Object.fromEntries(Object.entries(data).map(([quizId, item]) => [quizId, mapQuizAttempt(item)]));
  },
  /** 记一次代码实验台运行；下一轮对话会把它交给 AI */
  reportPlaygroundRun(playgroundId: string, report: object): Promise<PlaygroundRun> {
    return request(root, `/api/playgrounds/${encodeURIComponent(playgroundId)}/runs`, {
      method: "POST", body: JSON.stringify(report),
    });
  },
  /** 会话内每个代码实验台最近一次运行，key 为 playgroundId，打开时用来恢复代码 */
  listPlaygroundRuns(conversationId: string): Promise<Record<string, PlaygroundRun>> {
    return request(root, `${path(conversationId)}/playground-runs`, { cache: "no-store" });
  },
  async listConversations(): Promise<ConversationSummary[]> {
    return (await request<Wire[]>(root, "/api/conversations", { cache: "no-store" })).map(mapSummary);
  },
  async getConversation(id: string): Promise<Conversation> {
    return mapConversation(await request(root, path(id), { cache: "no-store" }));
  },
  async createConversation(input: { problemId?: string; clientRequestId?: string; subjectId?: string | null }): Promise<Conversation> {
    return mapConversation(await request(root, "/api/conversations", {
      method: "POST",
      body: JSON.stringify({
        ...(input.problemId ? { problem_id: input.problemId } : {}),
        ...(input.subjectId ? { subject_id: input.subjectId } : {}),
        ...(input.clientRequestId ? { client_request_id: input.clientRequestId } : {}),
      }),
    }));
  },
  async updateConversation(id: string, patch: { title?: string; subjectId?: string | null }): Promise<Conversation> {
    return mapConversation(await request(root, path(id), {
      method: "PATCH",
      body: JSON.stringify({
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.subjectId !== undefined ? { subject_id: patch.subjectId } : {}),
      }),
    }));
  },
  async listSubjects(): Promise<Subject[]> {
    return (await request<Wire[]>(root, "/api/subjects", { cache: "no-store" })).map(mapSubject);
  },
  async createSubject(input: SpaceInput & { name: string }): Promise<Subject> {
    return mapSubject(await request(root, "/api/subjects", { method: "POST", body: JSON.stringify(spaceBody(input)) }));
  },
  async generateSpaceOutline(subjectId: string, language: "zh" | "en", draft?: SpaceOutline): Promise<SpaceOutline> {
    return mapSpaceOutline(await request(root, `/api/subjects/${encodeURIComponent(subjectId)}/outline`, {
      method: "POST", timeoutMs: 15 * 60_000,
      body: JSON.stringify({
        language, ...(draft ? { conversation_id: draft.conversationId, revision: draft.revision } : {}),
      }),
    }));
  },
  async editSpaceOutline(draft: SpaceOutline, edit: OutlineEdit): Promise<SpaceOutline> {
    return mapSpaceOutline(await request(root, `/api/subjects/${encodeURIComponent(draft.subjectId)}/outline`, {
      method: "PATCH",
      body: JSON.stringify({
        conversation_id: draft.conversationId, revision: draft.revision, action: edit.action,
        ...("pointId" in edit ? { point_id: edit.pointId } : {}),
        ...(edit.action === "rename" ? { name: edit.name } : {}),
      }),
    }));
  },
  async updateSubject(id: string, patch: SpaceInput): Promise<Subject> {
    return mapSubject(await request(root, `/api/subjects/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify(spaceBody(patch)),
    }));
  },
  async listThreads(subjectId: string): Promise<ConversationSummary[]> {
    return (await request<Wire[]>(root, `/api/subjects/${encodeURIComponent(subjectId)}/threads`, { cache: "no-store" })).map(mapSummary);
  },
  async spaceKnowledge(subjectId: string): Promise<KnowledgePoint[]> {
    const data = await request<Wire>(root, `/api/subjects/${encodeURIComponent(subjectId)}/knowledge`, { cache: "no-store" });
    return data.knowledge.map(mapKnowledgePoint);
  },
  async createThread(subjectId: string, input: { title?: string; anchorMessageId?: string; clientRequestId: string }): Promise<Conversation> {
    return mapConversation(await request(root, `/api/subjects/${encodeURIComponent(subjectId)}/threads`, {
      method: "POST",
      body: JSON.stringify({
        ...(input.title ? { title: input.title } : {}),
        ...(input.anchorMessageId ? { anchor_message_id: input.anchorMessageId } : {}),
        client_request_id: input.clientRequestId,
      }),
    }));
  },
  async draftResolution(id: string): Promise<{ title: string; summary: string; takeaways: string[] }> {
    const data = await request<Wire>(root, `${path(id)}/resolve/draft`, { method: "POST" });
    return { title: data.title, summary: data.summary, takeaways: data.takeaways ?? [] };
  },
  async resolveThread(id: string, body: { title: string; summary: string; takeaways: string[] }): Promise<{ messageId: string | null }> {
    const data = await request<Wire>(root, `${path(id)}/resolve`, { method: "POST", body: JSON.stringify(body) });
    return { messageId: data.message_id ?? null };
  },
  async reopenThread(id: string): Promise<Conversation> {
    return mapConversation(await request(root, `${path(id)}/reopen`, { method: "POST" }));
  },
  async deleteSubject(id: string, materials?: SpaceMaterialDisposition): Promise<void> {
    const query = materials ? `?materials=${materials}` : "";
    await request(root, `/api/subjects/${encodeURIComponent(id)}${query}`, { method: "DELETE" });
  },
  async deleteConversation(id: string): Promise<void> {
    await request(root, path(id), { method: "DELETE" });
  },
  async setConversationModel(id: string, modelKey: string | null): Promise<{ modelKey: string | null }> {
    const data = await request<{ model_key: string | null }>(root, `${path(id)}/model`, {
      method: "PUT",
      body: JSON.stringify({ model_key: modelKey }),
    });
    return { modelKey: data.model_key ?? null };
  },
  async startExercise(id: string, problemId: string): Promise<Conversation> {
    return mapConversation(await request(root, `${path(id)}/exercises`, {
      method: "POST", body: JSON.stringify({ problem_id: problemId }),
    }));
  },
  async stop(id: string, runId?: string, clientRequestId?: string): Promise<boolean> {
    return (await request<{ stopped: boolean }>(root, `${path(id)}/stop`, {
      method: "POST", ...((runId || clientRequestId) ? { body: JSON.stringify({ run_id: runId, client_request_id: clientRequestId }) } : {}),
    })).stopped;
  },
  async listProblems(): Promise<Problem[]> {
    const data = await request<Wire[]>(root, "/api/problems");
    return data.map((problem) => ({ id: problem.id, title: problem.title, topicKey: problem.topic_key,
      statement: problem.prompt, inputSequence: problem.input_sequence, outputSequence: problem.output_sequence }));
  },
  async listMemories(): Promise<LearnerMemory[]> {
    return (await request<Wire[]>(root, "/api/learner-memories", { cache: "no-store" })).map(mapMemory);
  },
  async updateMemory(
    id: string, patch: { summary?: string; status?: LearnerMemoryStatus; subjectId?: string | null },
  ): Promise<LearnerMemory> {
    const { subjectId, ...rest } = patch;
    return mapMemory(await request(root, `/api/learner-memories/${encodeURIComponent(id)}`, {
      method: "PATCH", body: JSON.stringify({ ...rest, ...(subjectId !== undefined ? { subject_id: subjectId } : {}) }),
    }));
  },
  async deleteMemory(id: string): Promise<void> {
    await request(root, `/api/learner-memories/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  async agentNotes(): Promise<AgentNotesView> {
    return mapAgentNotes(await request<Wire>(root, "/api/agent-memory", { cache: "no-store" }));
  },
  async saveAgentNote(target: CuratedMemoryTarget, content: string, preservePromotions = false): Promise<AgentNotesView> {
    return mapAgentNotes(await request<Wire>(root, "/api/agent-memory", {
      method: "PUT", body: JSON.stringify({ target, content, preserve_promotions: preservePromotions }),
    }));
  },
  async exportAgentMemory(target: CuratedMemoryTarget): Promise<void> {
    const response = await fetch(`${root}/api/agent-memory/export/${target}`, {
      headers: authHeader(), cache: "no-store",
    });
    if (!response.ok) throw new ApiError("server", "导出记忆失败。", response.status);
    saveBlob(await response.blob(), MEMORY_MARKDOWN_NAMES[target]);
  },
  async previewAgentMemoryImport(files: MemoryMarkdownFiles): Promise<MemoryImportPreview> {
    return request<MemoryImportPreview>(root, "/api/agent-memory/import/preview", {
      method: "POST", body: JSON.stringify({ files }),
    });
  },
  async importAgentMemory(files: MemoryMarkdownFiles, token: string): Promise<AgentNotesView> {
    return mapAgentNotes(await request<Wire>(root, "/api/agent-memory/import", {
      method: "POST", body: JSON.stringify({ files, token }),
    }));
  },
  async agentMemoryVersions(target: CuratedMemoryTarget): Promise<MemoryVersionSummary[]> {
    const versions = await request<Wire[]>(root, `/api/agent-memory/history/${target}`, { cache: "no-store" });
    return versions.map(mapMemoryVersion);
  },
  async agentMemoryVersion(target: CuratedMemoryTarget, id: number): Promise<MemoryVersion> {
    const version = await request<Wire>(root, `/api/agent-memory/history/${target}/${id}`, { cache: "no-store" });
    return { ...mapMemoryVersion(version), content: version.content };
  },
  async restoreAgentMemory(target: CuratedMemoryTarget, id: number): Promise<AgentNotesView> {
    return mapAgentNotes(await request<Wire>(root, `/api/agent-memory/history/${target}/${id}/restore`, {
      method: "POST",
    }));
  },
  async instructAgentMemory(instruction: string): Promise<AgentNotesView & {
    summary: string;
    applied: number;
    changes: Array<{ action: "add" | "patch" | "remove"; target: "user" | "memory"; text: string }>;
    failed: string[];
  }> {
    const data = await request<Wire>(root, "/api/agent-memory/instruct", {
      method: "POST",
      body: JSON.stringify({ instruction }),
    });
    return {
      summary: data.summary ?? "",
      applied: Number(data.applied ?? 0),
      changes: Array.isArray(data.changes) ? data.changes : [],
      failed: Array.isArray(data.failed) ? data.failed.map(String) : [],
      ...mapAgentNotes(data),
    };
  },
  /** 撤销单条通用记忆；后端上线 B5 前会返回 404 */
  async deleteAgentMemory(noteId: string): Promise<void> {
    await request<void>(root, `/api/agent-memory/${encodeURIComponent(noteId)}`, { method: "DELETE" });
  },
  async pendingNotes(): Promise<Array<{ id: string; action: string; target: string; content: string; oldText: string; sourceSpaces: string[] }>> {
    const data = await request<Wire[]>(root, "/api/agent-memory/pending", { cache: "no-store" });
    return data.map((item) => ({
      id: item.id, action: item.action, target: item.target, content: item.content ?? "", oldText: item.old_text ?? "",
      sourceSpaces: sourceSpaces(item.source_spaces),
    }));
  },
  async decidePreference(id: string, allow: boolean): Promise<void> {
    await request(root, `/api/preferences/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ allow }) });
  },
  async decidePending(id: string, allow: boolean): Promise<void> {
    await request(root, `/api/agent-memory/pending/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ allow }),
    });
  },
  async agentSettings(): Promise<{ workspace: string; autoApprove: boolean; memoryWriteApproval: boolean; runCodeApproval: boolean; reasoningEffort: "off" | "low" | "medium" | "high" }> {
    const data = await request<Wire>(root, "/api/agent/settings", { cache: "no-store" });
    const effort = data.reasoning_effort;
    return {
      workspace: data.workspace ?? "",
      autoApprove: Boolean(data.auto_approve),
      memoryWriteApproval: Boolean(data.memory_write_approval),
      runCodeApproval: Boolean(data.run_code_approval),
      reasoningEffort: effort === "off" || effort === "low" || effort === "medium" || effort === "high" ? effort : "medium",
    };
  },
  async saveAgentSettings(input: { workspace: string; autoApprove: boolean; memoryWriteApproval: boolean }): Promise<{ workspace: string; autoApprove: boolean; memoryWriteApproval: boolean }> {
    const data = await request<Wire>(root, "/api/agent/settings", {
      method: "PUT", body: JSON.stringify({
        workspace: input.workspace, auto_approve: input.autoApprove, memory_write_approval: input.memoryWriteApproval,
      }),
    });
    return { workspace: data.workspace ?? "", autoApprove: Boolean(data.auto_approve), memoryWriteApproval: Boolean(data.memory_write_approval) };
  },
  /** 只改「写入前确认」，不碰工作区和自动批准 */
  async saveMemoryApproval(enabled: boolean): Promise<boolean> {
    const data = await request<Wire>(root, "/api/agent/settings", {
      method: "PUT", body: JSON.stringify({ memory_write_approval: enabled }),
    });
    return Boolean(data.memory_write_approval);
  },
  async saveReasoningEffort(effort: "off" | "low" | "medium" | "high"): Promise<void> {
    await request<Wire>(root, "/api/agent/settings", {
      method: "PUT", body: JSON.stringify({ reasoning_effort: effort }),
    });
  },
  async saveRunCodeApproval(enabled: boolean): Promise<boolean> {
    const data = await request<Wire>(root, "/api/agent/settings", {
      method: "PUT", body: JSON.stringify({ run_code_approval: enabled }),
    });
    return Boolean(data.run_code_approval);
  },
  async onboardingStatus(): Promise<{ onboarded: boolean; conversationId: string | null; hasUserProfile: boolean; status: string; stage: string | null; ready: boolean; version: number; draft: Record<string, { value: string; quote: string; declined: boolean }> }> {
    const data = await request<Wire>(root, "/api/onboarding", { cache: "no-store" });
    return {
      onboarded: Boolean(data.onboarded),
      conversationId: data.conversation_id ?? null,
      hasUserProfile: Boolean(data.has_user_profile),
      status: data.status, stage: data.stage, ready: data.ready, version: data.version, draft: data.draft ?? {},
    };
  },
  async skipOnboarding(): Promise<void> {
    await request(root, "/api/onboarding/skip", { method: "POST" });
  },
  /** 只统计学生自己做过的事，导入的演示数据不算；space 在旧后端上可能缺失 */
  async checklist(): Promise<{ space: boolean | null; explained: boolean; answered: boolean; scheduled: boolean }> {
    const data = await request<Wire>(root, "/api/onboarding/checklist", { cache: "no-store" });
    return {
      space: typeof data.space === "boolean" ? data.space : null,
      explained: Boolean(data.explained), answered: Boolean(data.answered),
      scheduled: Boolean(data.scheduled),
    };
  },
  async ackOnboarding(): Promise<void> {
    await request(root, "/api/onboarding/ack", { method: "POST" });
  },
  async startOnboarding(restart = false): Promise<{ conversationId: string; status: string }> {
    const data = await request<Wire>(root, "/api/onboarding/start", {
      method: "POST",
      body: JSON.stringify({ restart }),
    });
    return {
      conversationId: data.conversation_id,
      status: data.onboarding?.status ?? "in_progress",
    };
  },
  async welcome(text: string): Promise<{ subjectId: string; conversationId: string; name: string; goal: string; opener: string }> {
    const data = await request<Wire>(root, "/api/onboarding/welcome", { method: "POST", body: JSON.stringify({ text }) });
    return {
      subjectId: data.subject_id, conversationId: data.conversation_id,
      name: data.name, goal: data.goal ?? "", opener: data.opener,
    };
  },
  async learningPreferences(): Promise<{ background: string; explanation: string; interaction: string }> {
    const data = await request<Wire>(root, "/api/onboarding/preferences", { cache: "no-store" });
    return { background: data.background ?? "", explanation: data.explanation ?? "", interaction: data.interaction ?? "" };
  },
  async saveLearningPreferences(entries: { background: string; explanation: string; interaction: string }): Promise<{ background: string; explanation: string; interaction: string }> {
    const data = await request<Wire>(root, "/api/onboarding/preferences", { method: "PUT", body: JSON.stringify(entries) });
    return { background: data.background ?? "", explanation: data.explanation ?? "", interaction: data.interaction ?? "" };
  },
  async seedDemo(): Promise<{ subjectId: string; conversationId: string; name: string }> {
    const data = await request<Wire>(root, "/api/demo/seed", { method: "POST" });
    return { subjectId: data.subject_id, conversationId: data.conversation_id, name: data.name };
  },
  async resetDemo(): Promise<void> {
    await request(root, "/api/demo/seed", { method: "DELETE" });
  },
  async resumeThread(id: string, messageId: string): Promise<void> {
    await request(root, `${path(id)}/messages/${encodeURIComponent(messageId)}/resume`, { method: "POST" });
  },
  async accountUsage(): Promise<{ total: TokenUsage; spaces: Array<TokenUsage & { id: string; name: string }> }> {
    const data = await request<Wire>(root, "/api/usage", { cache: "no-store" });
    return {
      total: mapUsage(data.total),
      spaces: (data.spaces ?? []).map((item: Wire) => ({ id: item.id, name: item.name, ...mapUsage(item) })),
    };
  },
  learningActivity(days: number, tzOffsetMinutes: number, signal?: AbortSignal): Promise<LearningActivity> {
    return request(root, `/api/learning/activity?days=${days}&tz_offset=${tzOffsetMinutes}`, {
      cache: "no-store", signal,
    });
  },
  async listCustomSkills(): Promise<CustomSkill[]> {
    const data = await request<Wire>(root, "/api/skills", { cache: "no-store" });
    return (data.custom_skills ?? []).map(mapCustomSkill);
  },
  async previewSkillImport(kind: "markdown" | "zip", file: Blob): Promise<SkillImportPreview> {
    const data = await request<Wire>(root, `/api/skills/import/preview?kind=${kind}`, {
      method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" }, cache: "no-store",
    });
    return {
      token: data.token, fullText: data.full_text, targetName: data.target_name, nameConflict: data.name_conflict,
      attachments: data.attachments, ignoredScripts: data.ignored_scripts, ignoredFiles: data.ignored_files,
      toolDeclaration: data.tool_declaration, allowedTools: data.allowed_tools, ignoredTools: data.ignored_tools,
      findings: data.findings, truncations: data.truncations,
    };
  },
  async confirmSkillImport(token: string): Promise<CustomSkill> {
    const item = await request<Wire>(root, "/api/skills/import/confirm", {
      method: "POST", body: JSON.stringify({ token }),
    });
    return mapCustomSkill(item);
  },
  async createCustomSkill(input: CustomSkillDraft): Promise<CustomSkill> {
    const { triggerKeywords, ...fields } = input;
    const item = await request<Wire>(root, "/api/skills", {
      method: "POST",
      body: JSON.stringify({ ...fields, trigger_keywords: triggerKeywords }),
    });
    return mapCustomSkill(item);
  },
  async updateCustomSkill(id: string, patch: Partial<CustomSkillDraft & Pick<CustomSkill, "enabled">>): Promise<CustomSkill> {
    const { triggerKeywords, ...fields } = patch;
    const item = await request<Wire>(root, `/api/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ ...fields, trigger_keywords: triggerKeywords }),
    });
    return mapCustomSkill(item);
  },
  async listCustomSkillVersions(id: string): Promise<CustomSkillVersion[]> {
    const data = await request<Wire>(root, `/api/skills/${encodeURIComponent(id)}/versions`, { cache: "no-store" });
    return (data.versions ?? []).map((version: Wire) => ({
      id: version.id, action: version.action, createdAt: version.created_at,
      snapshot: mapCustomSkillSnapshot(version.snapshot),
    }));
  },
  async restoreCustomSkillVersion(id: string, versionId: string): Promise<CustomSkill> {
    const item = await request<Wire>(root, `/api/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`, {
      method: "POST",
    });
    return mapCustomSkill(item);
  },
  async undoCustomSkillWrite(id: string, messageId: string, writeId: string): Promise<CustomSkill> {
    const item = await request<Wire>(root, `/api/skills/${encodeURIComponent(id)}/undo`, {
      method: "POST",
      body: JSON.stringify({ message_id: messageId, write_id: writeId }),
    });
    return mapCustomSkill(item);
  },
  async deleteCustomSkill(id: string): Promise<void> {
    await request(root, `/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
  },
  /** 系统技能：读、做常用文件的做法，始终可用，AI 用 load_skill 按需加载；这里只供查看 */
  async listSystemSkills(): Promise<SystemSkill[]> {
    const data = await request<Wire>(root, "/api/skills", { cache: "no-store" });
    return (data.system_skills ?? []).map(toSystemSkill);
  },
  async workspaceTree(): Promise<{
    workspace: string;
    name: string;
    entries: Array<{ name: string; path: string; kind: "dir" | "file"; children?: Array<{ name: string; path: string; kind: "dir" | "file" }> }>;
  }> {
    return await request(root, "/api/workspace/tree", { cache: "no-store" });
  },
  async suggestReply(conversationId: string): Promise<{ suggestion: string; messageId: string | null }> {
    const data = await request<Wire>(
      root,
      `/api/conversations/${encodeURIComponent(conversationId)}/suggest-reply`,
      { cache: "no-store" },
    );
    return {
      suggestion: typeof data.suggestion === "string" ? data.suggestion : "",
      messageId: (data.message_id as string | null | undefined) ?? null,
    };
  },
  async askAside(conversationId: string, body: AsideBody, onChunk: (text: string) => void, signal: AbortSignal): Promise<void> {
    try {
      const response = await fetch(`${root}${path(conversationId)}/aside`, {
        method: "POST", body: JSON.stringify(body), signal,
        headers: { Accept: "text/plain", ...authHeader(), "Content-Type": "application/json" },
      });
      if (!response.ok) {
        const detail = await readDetail(response);
        throw new ApiError(statusToKind(response.status), detail ?? `请求失败（HTTP ${response.status}）`, response.status);
      }
      if (!response.body) throw new ApiError("server", "后端返回了无法读取的数据，请稍后重试");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          if (text) onChunk(text);
        }
        const tail = decoder.decode();
        if (tail) onChunk(tail);
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (signal.aborted) throw new ApiError("cancelled", "已取消。");
      if (error instanceof ApiError) throw error;
      throw new ApiError("network", "无法连接到后端服务");
    }
  },
  async contextSummary(conversationId: string): Promise<{ summary: string; upToSeq: number }> {
    const data = await request<Wire>(
      root,
      `${path(conversationId)}/context-summary`,
      { cache: "no-store" },
    );
    return {
      summary: typeof data.summary === "string" ? data.summary : "",
      upToSeq: Number(data.up_to_seq ?? 0),
    };
  },
  async compressConversation(conversationId: string): Promise<{ summary: string; compressedTurns: number; upToSeq: number }> {
    const data = await request<Wire>(
      root,
      `${path(conversationId)}/compress`,
      { method: "POST" },
    );
    return {
      summary: typeof data.summary === "string" ? data.summary : "",
      compressedTurns: Number(data.compressed_turns ?? 0),
      upToSeq: Number(data.up_to_seq ?? 0),
    };
  },
  async spaceUsage(id: string): Promise<SpaceUsage> {
    const data = await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/usage`, { cache: "no-store" });
    return { total: mapUsage(data.total), conversations: Object.fromEntries(
      Object.entries(data.conversations).map(([cid, value]) => [cid, mapUsage(value)]),
    ) };
  },
  async spaceMemoryNotes(id: string): Promise<SpaceMemoryNotes> {
    return mapMemoryNotes(await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/memory-notes`, { cache: "no-store" }));
  },
  async consolidateSpaceMemoryNotes(id: string): Promise<SpaceMemoryConsolidation> {
    const data = await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/memory-notes/consolidate`, {
      method: "POST", timeoutMs: 75_000,
    });
    return { ...mapMemoryNotes(data), added: data.added, modified: data.modified, deleted: data.deleted };
  },
  async saveSpaceMemoryNotes(id: string, content: string): Promise<SpaceMemoryNotes> {
    return mapMemoryNotes(await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/memory-notes`, {
      method: "PUT", body: JSON.stringify({ content }),
    }));
  },
  async revokeSpaceMemoryNote(id: string, logId: string): Promise<SpaceMemoryNotes> {
    return mapMemoryNotes(await request<Wire>(
      root, `/api/subjects/${encodeURIComponent(id)}/memory-notes/${encodeURIComponent(logId)}/revoke`, { method: "POST" },
    ));
  },
  async spaceThreadNotes(id: string): Promise<SpaceThreadNote[]> {
    const data = await request<Wire[]>(root, `/api/subjects/${encodeURIComponent(id)}/thread-notes`, { cache: "no-store" });
    return data.map((item) => ({
      threadId: item.thread_id, messageId: item.message_id, title: item.title ?? "", summary: item.summary ?? "",
      takeaways: item.takeaways ?? [], mergedAt: item.merged_at, status: item.status ?? "resolved",
    }));
  },
  async spaceMemorySync(id: string): Promise<SpaceMemorySync> {
    const data = await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/memory-sync`, { cache: "no-store" });
    return mapMemorySync(data);
  },
  async syncSpaceMemory(id: string): Promise<SpaceMemorySync & { status: SpaceMemorySyncStatus; message: string }> {
    const data = await request<Wire>(root, `/api/subjects/${encodeURIComponent(id)}/memory-sync`, { method: "POST" });
    return { ...mapMemorySync(data), status: data.status, message: data.message ?? "" };
  },
  async confirmProposal(id: string, messageId: string, proposalId: string): Promise<string> {
    const data = await request<Wire>(root, `${path(id)}/confirm-proposal`, {
      method: "POST", body: JSON.stringify({ message_id: messageId, proposal_id: proposalId }),
    });
    return data.thread_id;
  },
  /** 下载 AI 生成的文件：带登录凭证取回文件内容，再交给浏览器保存 */
  async downloadFile(file: Pick<GeneratedFile, "id" | "name">): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${root}/api/files/${encodeURIComponent(file.id)}/download`, { headers: authHeader() });
    } catch {
      throw new ApiError("network", "无法连接到后端服务，文件没有下载。");
    }
    if (!response.ok) {
      throw new ApiError(response.status === 404 ? "not_found" : "server", response.status === 404 ? "文件已经不在了，请让 AI 重新生成。" : `下载失败（HTTP ${response.status}）`, response.status);
    }
    saveBlob(await response.blob(), file.name);
  },
  async decideTool(approvalId: string, allow: boolean): Promise<void> {
    await request(root, `/api/chat/tool-approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST", body: JSON.stringify({ allow }),
    });
  },
  sendMessage(id: string, content: string, clientRequestId: string, onEvent: (event: StreamEvent) => void, signal: AbortSignal, mode?: ChatMode) {
    const body: SendMessageBody = {
      content,
      client_request_id: clientRequestId,
      ...(mode ? { mode } : {}),
    };
    return stream(`${path(id)}/messages`, JSON.stringify(body), onEvent, signal);
  },
  regenerate(id: string, onEvent: (event: StreamEvent) => void, signal: AbortSignal) {
    return stream(`${path(id)}/regenerate`, undefined, onEvent, signal);
  },
};

/** 连接建立前失败会抛出 ApiError（此时服务端可能尚未保存消息）；建立后的问题通过事件或 "interrupted" 返回 */
async function stream(
  url: string, body: string | undefined, onEvent: (event: StreamEvent) => void, signal: AbortSignal,
  method: "GET" | "POST" = "POST",
): Promise<"ended" | "interrupted"> {
  let cursor = "";
  let currentUrl = url;
  let reconnecting = false;
  for (let attempt = 0; attempt < 5 && !signal.aborted; attempt++) {
    try {
      const result = await readStream(currentUrl, attempt ? undefined : body, (event) => {
        if (reconnecting) { reconnecting = false; onEvent({ type: "connection", reconnecting: false }); }
        onEvent(event);
      }, signal,
        attempt ? "GET" : method, (id) => { cursor = id; });
      if (result === "ended" || signal.aborted || !cursor) return result;
    } catch (error) {
      if (!cursor || signal.aborted) throw error;
    }
    const split = cursor.lastIndexOf(":");
    const runId = cursor.slice(0, split);
    const after = Number(cursor.slice(split + 1));
    if (split < 0 || !Number.isSafeInteger(after)) return "interrupted";
    const conversationPath = url.split(/\/(messages|regenerate|runs)\b/)[0];
    currentUrl = `${conversationPath}/runs/${encodeURIComponent(runId)}/events?after=${after}`;
    onEvent({ type: "connection", reconnecting: true });
    if (signal.aborted) return "interrupted";
    reconnecting = true;
    await new Promise<void>((resolve) => {
      const done = () => { window.clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
      const timer = window.setTimeout(done, Math.min(500 * 2 ** attempt, 4000));
      signal.addEventListener("abort", done, { once: true });
    });
  }
  return "interrupted";
}

async function readStream(
  url: string, body: string | undefined, onEvent: (event: StreamEvent) => void, signal: AbortSignal,
  method: "GET" | "POST", onCursor: (id: string) => void,
): Promise<"ended" | "interrupted"> {
  let response: Response;
  // Only the connection phase has a deadline; a long answer may legitimately stream for minutes.
  const connectTimeout = new AbortController();
  const timer = window.setTimeout(() => connectTimeout.abort(), 30_000);
  const abort = () => connectTimeout.abort();
  signal.addEventListener("abort", abort);
  try {
    response = await fetch(`${root}${url}`, {
      method, body, signal: connectTimeout.signal,
      headers: { Accept: "text/event-stream", ...authHeader(), ...(body ? { "Content-Type": "application/json" } : {}) },
    });
  } catch {
    signal.removeEventListener("abort", abort);
    if (signal.aborted) throw new ApiError("unknown", "已取消发送");
    if (connectTimeout.signal.aborted) throw new ApiError("timeout", "连接后端超时，输入已保留，可以重试。");
    throw new ApiError("network", "无法连接到后端服务，输入已保留，可以重试。");
  } finally {
    window.clearTimeout(timer);
  }
  if (!response.ok || !response.body) {
    signal.removeEventListener("abort", abort);
    let detail = `请求失败（HTTP ${response.status}）`;
    try {
      const data = await response.json();
      if (typeof data?.detail === "string") detail = data.detail;
    } catch { /* keep the generic message */ }
    const kind = response.status === 409 ? "conflict" : response.status === 404 ? "not_found"
      : response.status === 422 ? "validation" : "server";
    throw new ApiError(kind, detail, response.status);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let terminal = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer = (buffer + value).replace(/\r\n/g, "\n");
      let index;
      while ((index = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let type = "message";
        let eventId = "";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) type = line.slice(6).trim();
          else if (line.startsWith("id:")) eventId = line.slice(3).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        const event = mapEvent(type, JSON.parse(data.join("\n")));
        if (!event) continue;
        if (event.type === "done" || event.type === "cancelled" || event.type === "error") terminal = true;
        onEvent(event);
        if (eventId) onCursor(eventId);
      }
    }
    return terminal ? "ended" : "interrupted";
  } catch {
    return terminal ? "ended" : "interrupted";
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
