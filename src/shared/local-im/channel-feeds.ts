import { z } from 'zod';
import { LocalImIdSchema, LocalImMessageSchema } from './protocol-core';

// ---------------------------------------------------------------------------
// Managed Push Channel Feed & Control Schemas
// ---------------------------------------------------------------------------

export const LocalImManagedChannelIdSchema = z.enum([
  'channel:alerts',
  'channel:briefing',
  'channel:cron',
  'channel:intel',
]);
export type LocalImManagedChannelId = z.infer<typeof LocalImManagedChannelIdSchema>;

export const LocalImAlertRuleSchema = z.object({
  ruleKey: z.string(),
  title: z.string(),
  description: z.string(),
  severity: z.enum(['info', 'warn', 'error']),
  enabled: z.boolean(),
  threshold: z.number().nullable(),
  thresholdUnit: z.string().nullish(),
  cooldownSec: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type LocalImAlertRule = z.infer<typeof LocalImAlertRuleSchema>;

export const LocalImAlertEventSchema = z.object({
  id: z.number().int().positive(),
  ruleKey: z.string(),
  scopeKey: z.string(),
  severity: z.enum(['info', 'warn', 'error']),
  title: z.string(),
  message: z.string(),
  metricValue: z.number().nullish(),
  threshold: z.number().nullish(),
  delivered: z.boolean(),
  deliveryTarget: z.string().nullish(),
  deliveryError: z.string().nullish(),
  acknowledgedAt: z.string().nullish(),
  resolvedAt: z.string().nullish(),
  occurrenceCount: z.number().int().positive().optional(),
  lastSeenAt: z.string().nullish(),
  lastSeenAtMs: z.number().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.string(),
  createdAtMs: z.number(),
});
export type LocalImAlertEvent = z.infer<typeof LocalImAlertEventSchema>;

export const LocalImBriefingProfileSchema = z.object({
  id: z.string(),
  ownerKey: z.string(),
  label: z.string().optional().default(''),
  enabled: z.boolean(),
  cronExpr: z.string(),
  cronDescription: z.string().optional(),
  weatherCities: z.array(z.string()).optional().default([]),
  intelTopicIds: z.array(z.string()).optional().default([]),
  nextRunAt: z.string().nullish(),
  lastSentAt: z.string().nullish(),
  lastError: z.string().nullish(),
});
export type LocalImBriefingProfile = z.infer<typeof LocalImBriefingProfileSchema>;

export const LocalImTodoItemSchema = z.object({
  id: z.string(),
  ownerKey: z.string(),
  title: z.string(),
  status: z.enum(['open', 'done']),
  priority: z.enum(['low', 'normal', 'high']),
  dueAt: z.string().nullish(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullish(),
});
export type LocalImTodoItem = z.infer<typeof LocalImTodoItemSchema>;

export const LocalImCalendarEventSchema = z.object({
  uid: z.string(),
  feedId: z.string(),
  feedName: z.string(),
  ownerKey: z.string(),
  title: z.string(),
  startAt: z.string(),
  endAt: z.string().nullish(),
  allDay: z.boolean(),
  location: z.string().nullish(),
  description: z.string().nullish(),
});
export type LocalImCalendarEvent = z.infer<typeof LocalImCalendarEventSchema>;

export const LocalImCronJobSchema = z.object({
  id: z.string(),
  name: z.string(),
  cronExpr: z.string(),
  cronDescription: z.string(),
  enabled: z.boolean(),
  oneShot: z.boolean(),
  targetPlatform: z.string(),
  targetChatId: z.string(),
  targetSessionKey: z.string(),
  prompt: z.string(),
  lastRunAt: z.string().nullish(),
  nextRunAt: z.string().nullish(),
  lastStatus: z.enum(['ok', 'failed', 'running']).nullish(),
  lastError: z.string().nullish(),
  runCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LocalImCronJob = z.infer<typeof LocalImCronJobSchema>;

export const LocalImCronRunSchema = z.object({
  id: z.number().int().positive(),
  jobId: z.string(),
  jobName: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().nonnegative(),
  status: z.enum(['ok', 'failed']),
  summary: z.string(),
  error: z.string().nullish(),
});
export type LocalImCronRun = z.infer<typeof LocalImCronRunSchema>;

export const LocalImIntelDigestSchema = z.object({
  id: z.number().int().nonnegative(),
  topicId: z.string(),
  bucketKey: z.string(),
  summaryMode: z.enum(['template', 'llm']),
  title: z.string(),
  content: z.string(),
  itemCount: z.number().int().nonnegative(),
  modelUsed: z.string().nullish(),
  durationMs: z.number().nonnegative(),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type LocalImIntelDigest = z.infer<typeof LocalImIntelDigestSchema>;

export const LocalImIntelTopicSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  enabled: z.boolean(),
  refreshCron: z.string(),
  refreshCronDescription: z.string(),
  summaryMode: z.enum(['template', 'llm']),
  lastFetchedAt: z.string().nullish(),
  lastDigestAt: z.string().nullish(),
  lastStatus: z.enum(['ok', 'failed', 'running']).nullish(),
  lastError: z.string().nullish(),
  nextRunAt: z.string().nullish(),
  fetchCount: z.number().int().nonnegative(),
  cacheHits: z.number().int().nonnegative(),
  latestDigest: LocalImIntelDigestSchema.nullish(),
});
export type LocalImIntelTopic = z.infer<typeof LocalImIntelTopicSchema>;

export const LocalImIntelRawItemSchema = z.object({
  itemHash: z.string(),
  topicId: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  sourceType: z.string(),
  title: z.string(),
  url: z.string(),
  summary: z.string(),
  author: z.string().nullish(),
  category: z.string().nullish(),
  publishedAt: z.string().nullish(),
  coverUrl: z.string().nullish(),
  metrics: z.record(z.string(), z.union([z.string(), z.number()])).nullish(),
  fetchedAt: z.string(),
});
export type LocalImIntelRawItem = z.infer<typeof LocalImIntelRawItemSchema>;

export const LocalImIntelFeedStatsSchema = z.object({
  topicCount: z.number().int().nonnegative(),
  enabledTopicCount: z.number().int().nonnegative(),
  subscriptionCount: z.number().int().nonnegative(),
  enabledSubscriptionCount: z.number().int().nonnegative(),
  totalRawItems: z.number().int().nonnegative(),
  totalDigests: z.number().int().nonnegative(),
  totalFetches: z.number().int().nonnegative(),
  totalCacheHits: z.number().int().nonnegative(),
  estimatedTokensSaved: z.number().int().nonnegative(),
});
export type LocalImIntelFeedStats = z.infer<typeof LocalImIntelFeedStatsSchema>;

export const LocalImChannelFeedSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('alerts'),
    channelId: z.literal('channel:alerts'),
    available: z.boolean(),
    unackedCount: z.number().int().nonnegative(),
    alerts: z.array(LocalImAlertEventSchema),
    rules: z.array(LocalImAlertRuleSchema),
  }),
  z.object({
    kind: z.literal('briefing'),
    channelId: z.literal('channel:briefing'),
    available: z.boolean(),
    profiles: z.array(LocalImBriefingProfileSchema),
    briefings: z.array(LocalImMessageSchema),
    todayTodos: z.array(LocalImTodoItemSchema),
    todayEvents: z.array(LocalImCalendarEventSchema),
  }),
  z.object({
    kind: z.literal('cron'),
    channelId: z.literal('channel:cron'),
    available: z.boolean(),
    jobs: z.array(LocalImCronJobSchema),
    runs: z.array(LocalImCronRunSchema),
  }),
  z.object({
    kind: z.literal('intel'),
    channelId: z.literal('channel:intel'),
    available: z.boolean(),
    topics: z.array(LocalImIntelTopicSchema),
    items: z.array(LocalImIntelRawItemSchema),
    stats: LocalImIntelFeedStatsSchema.nullable(),
  }),
]);
export type LocalImChannelFeed = z.infer<typeof LocalImChannelFeedSchema>;

export const LocalImGetChannelFeedInputSchema = z.object({
  channelId: LocalImManagedChannelIdSchema,
  topicId: LocalImIdSchema.nullable().optional(),
});
export type LocalImGetChannelFeedInput = z.infer<typeof LocalImGetChannelFeedInputSchema>;

export const LocalImChannelActionPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ack_alert'),
    alertId: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('ack_alert_group'),
    ruleKey: z.string().trim().min(1).max(120),
    scopeKey: z.string().trim().min(1).max(200),
  }),
  z.object({
    type: z.literal('compact_session'),
    sessionKey: z.string().trim().min(1).max(200),
    alertId: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('ack_all_alerts'),
  }),
  z.object({
    type: z.literal('toggle_alert_rule'),
    ruleKey: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('test_alert'),
    message: z.string().trim().max(500).optional(),
  }),
  z.object({
    type: z.literal('generate_briefing'),
    ownerKey: z.string().trim().max(200).optional(),
  }),
  z.object({
    type: z.literal('generate_weekly'),
    ownerKey: z.string().trim().max(200).optional(),
  }),
  z.object({
    type: z.literal('complete_todo'),
    todoId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('add_todo'),
    title: z.string().trim().min(1).max(300),
    priority: z.enum(['low', 'normal', 'high']).optional(),
    dueAt: z.string().trim().max(64).optional(),
  }),
  z.object({
    type: z.literal('run_cron'),
    jobId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('toggle_cron'),
    jobId: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('create_cron'),
    name: z.string().trim().min(1).max(120),
    cronExpr: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(4000),
    oneShot: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('delete_cron'),
    jobId: z.string().trim().min(1).max(120),
  }),
  z.object({
    type: z.literal('refresh_intel'),
    topicId: z.string().trim().min(1).max(120),
    filterTopicId: z.string().trim().max(120).optional(),
  }),
  z.object({
    type: z.literal('refresh_all_intel'),
    filterTopicId: z.string().trim().max(120).optional(),
  }),
  z.object({
    type: z.literal('toggle_intel_topic'),
    topicId: z.string().trim().min(1).max(120),
    enabled: z.boolean(),
    filterTopicId: z.string().trim().max(120).optional(),
  }),
]);
export type LocalImChannelActionPayload = z.infer<typeof LocalImChannelActionPayloadSchema>;

export const LocalImRunChannelActionInputSchema = z.object({
  channelId: LocalImManagedChannelIdSchema,
  action: LocalImChannelActionPayloadSchema,
});
export type LocalImRunChannelActionInput = z.infer<typeof LocalImRunChannelActionInputSchema>;

export const LocalImChannelActionResponseDataSchema = z.object({
  message: z.string(),
  feed: LocalImChannelFeedSchema,
});
export type LocalImChannelActionResponseData = z.infer<
  typeof LocalImChannelActionResponseDataSchema
>;
