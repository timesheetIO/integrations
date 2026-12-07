import {
  IntegrationContext,
  MappingRecord,
  ProjectDto,
  TaskCreateInput,
  TaskDto,
  TaskUpdateInput,
  getLastUpdateMillis,
  isAlreadySyncedLocalChange,
  isStaleExternalChange,
  readMetadataString,
  releaseStateLock,
  tryAcquireStateLock
} from '@timesheet/integration-sdk';
import {
  CalendarRoute,
  CalendarTarget,
  buildCalendarRoutes,
  defaultCalendarId,
  nextCategories,
  parseTarget,
  routeEvent,
  sameCategories
} from './calendarTargets';
import {
  TagLinks,
  buildTagLinks,
  categoriesForTags,
  hasTagLinks,
  mergeTaskTags,
  sameTags,
  tagsForCategories
} from './categoryTags';
import { SubjectMatcher, composeSubject, subjectRest } from './subjectProjects';
import { GraphRequestError, OutlookCalendarClient, TIMESHEET_ID_PROPERTY } from './outlookCalendarClient';
import { formatInZone, isSupportedTimeZone, parseGraphDateTime, toGraphDateTime } from './time';
import {
  OutlookCalendarConfig,
  OutlookCalendarSyncInput,
  OutlookCollection,
  OutlookEvent,
  OutlookNotification,
  OutlookSubscription
} from './types';

const SYSTEM = 'outlook-calendar';
const PROVIDER = 'microsoft';
const PROJECT_ENTITY = 'project';
const TASK_ENTITY = 'task';
const TAG_ENTITY = 'tag';
// In subject mode a task mapping's target names the project its subject names.
const SUBJECT_TARGET_PREFIX = 'project:';

const DAY_MS = 24 * 60 * 60 * 1000;
// The change feed covers a fixed window: a year back (the import bound) and a
// year ahead. It restarts once it is a month old so the window keeps moving.
const WINDOW_PAST_MS = 365 * DAY_MS;
const WINDOW_FUTURE_MS = 365 * DAY_MS;
const WINDOW_MAX_AGE_MS = 30 * DAY_MS;
const SYNC_LOCK_TTL_SECONDS = 15 * 60;
const EVENT_IMPORT_LOCK_TTL_SECONDS = 60 * 60;
const MAX_SYNC_ROUNDS = 5;
// Graph keeps event subscriptions for at most 10,080 minutes.
const SUBSCRIPTION_TTL_MS = 10_000 * 60 * 1000;
// Renew well before expiry: the daily maintenance run gets two chances.
const SUBSCRIPTION_RENEW_WINDOW_MS = 48 * 60 * 60 * 1000;
const MAX_LABEL_LENGTH = 255;

// Where the mapped event was created, stored in the task mapping metadata.
// Outlook-originated events keep their own subject (synced with the task
// description); Timesheet-originated events show the project title.
const ORIGIN_OUTLOOK = 'outlook';
const ORIGIN_TIMESHEET = 'timesheet';

// Thrown when Graph no longer accepts the stored feed link.
const FEED_EXPIRED = new Error('outlook-calendar: change feed expired');

const SYNC_LOCK_KEY = 'outlook-calendar:sync-lock';
const SYNC_PENDING_KEY = 'outlook-calendar:sync-pending';
const SUBSCRIPTION_KEY = 'outlook-calendar:subscription';

export interface OutlookCalendarSyncResult {
  system: string;
  status: string;
  syncedCount: number;
  details?: Record<string, unknown>;
}

export interface SyncBatchCaches {
  /** Every project link, in list order. */
  projectMappings?: MappingRecord[];
  projectMappingByLocalId?: Map<string, MappingRecord>;
  taskMappingByLocalId?: Map<string, MappingRecord>;
  taskMappingByExternalId?: Map<string, MappingRecord>;
  projectById?: Map<string, ProjectDto>;
  /** True when the task mapping caches hold the complete list: a miss then means no mapping exists. */
  taskMappingsComplete?: boolean;
  tagLinks?: TagLinks;
}

interface DeltaState {
  deltaLink: string;
  windowStart: string;
  windowEnd: string;
}

interface StoredSubscription {
  id: string;
  expirationDateTime: string;
  clientState: string;
  notificationUrl: string;
}

interface InboundContext {
  client: OutlookCalendarClient;
  caches: SyncBatchCaches;
  routes: CalendarRoute[];
  tagLinks: TagLinks;
  /** Set in subject mode: the subject, not the calendar link, names the project. */
  matcher?: SubjectMatcher;
  timeZone?: string;
}

/** The project an event belongs to, and the target its task mapping stores. */
interface EventTarget {
  projectId: string;
  key: string;
  /** Subject mode: the subject after the project title, the task description. */
  rest?: string;
}

type Context = IntegrationContext<OutlookCalendarConfig>;

// One client per execution, so the access token is fetched once per run.
const clients = new WeakMap<object, OutlookCalendarClient>();
// The user's Timesheet time zone, read once per run.
const timeZones = new WeakMap<object, Promise<string | undefined>>();

export function allowsOutbound(context: Context): boolean {
  const direction = context.config?.syncDirection ?? 'bidirectional';
  return direction !== 'outlook-to-timesheet' && direction !== 'external-to-timesheet';
}

export function allowsInbound(context: Context): boolean {
  const direction = context.config?.syncDirection ?? 'bidirectional';
  return direction !== 'timesheet-to-outlook' && direction !== 'timesheet-to-external';
}

/** Subject mode: an event's project is the one its subject starts with. */
export function usesSubject(context: Context): boolean {
  return context.config?.projectSource === 'event-subject';
}

export async function loadTagLinks(context: Context): Promise<TagLinks> {
  return buildTagLinks(await context.mappings.list({ system: SYSTEM, entity: TAG_ENTITY }));
}

export function createClient(context: Context): OutlookCalendarClient {
  let client = clients.get(context);
  if (!client) {
    client = new OutlookCalendarClient({
      getAccessToken: () => context.credentials.getAccessToken(PROVIDER),
      refreshAccessToken: () => context.credentials.refreshToken(PROVIDER)
    });
    clients.set(context, client);
  }
  return client;
}

// ---- Timesheet to Outlook ----------------------------------------------------

export async function syncTaskToOutlook(
  input: OutlookCalendarSyncInput,
  context: Context,
  caches?: SyncBatchCaches
): Promise<OutlookCalendarSyncResult> {
  if (!allowsOutbound(context)) {
    return skipped('sync-direction-mismatch');
  }

  const taskId = input?.taskId || input?.item?.taskId || input?.item?.id;
  if (!taskId) {
    return skipped('missing-task-id');
  }

  const tagLinks = caches?.tagLinks ?? await loadTagLinks(context);
  const task = await loadTask(taskId, input, context, caches, hasTagLinks(tagLinks));
  if (!task) {
    return skipped('task-not-found');
  }

  const projectId = task.project?.id ?? (input.item as Record<string, unknown>)?.projectId as string | undefined;
  if (!projectId) {
    return skipped('missing-project');
  }

  // The whole list: a category change needs every link of the calendar.
  const subjectMode = usesSubject(context);
  const projectMappings = caches?.projectMappings
    ?? await context.mappings.list({ system: SYSTEM, entity: PROJECT_ENTITY });
  const projectMapping = projectMappings.find(mapping => mapping.localId === projectId && mapping.externalId) ?? null;
  // In subject mode every project syncs and links only pick the calendar: a
  // project without one goes to the default calendar.
  const link = projectMapping?.externalId ?? (subjectMode ? defaultCalendarId(projectMappings) : undefined);
  if (!link) {
    return { ...skipped('missing-project-mapping'), details: { reason: 'missing-project-mapping', projectId } };
  }
  const target: CalendarTarget = subjectMode ? { calendarId: parseTarget(link).calendarId } : parseTarget(link);
  const linkKey = subjectMode ? subjectTarget(projectId) : link;
  const calendarId = target.calendarId;

  const client = createClient(context);
  const taskMapping = caches?.taskMappingByLocalId
    ? caches.taskMappingByLocalId.get(task.id) ?? null
    : await context.mappings.get({ system: SYSTEM, entity: TASK_ENTITY, localId: task.id });
  // Where the mapped event lives and which link it was synced through. Older
  // mappings carry no target: they were linked to the whole calendar.
  const eventCalendarId = readMetadataString(taskMapping?.metadata ?? {}, 'calendarId') || calendarId;
  const syncedTarget = readMetadataString(taskMapping?.metadata ?? {}, 'target') || eventCalendarId;

  if (task.running) {
    return skipped('task-running');
  }

  if (task.deleted) {
    if (taskMapping?.externalId) {
      try {
        await client.deleteEvent(taskMapping.externalId);
      } catch (err) {
        // Outlook refuses to delete events of a read-only calendar. Retrying
        // cannot succeed, so the task goes and the event stays in the calendar.
        if (!(err instanceof GraphRequestError && err.status === 403) || await client.canEditCalendar(eventCalendarId)) {
          throw err;
        }
        context.logger.info('Outlook calendar is read-only, dropping the mapping of the deleted task', {
          calendarId: eventCalendarId,
          eventId: taskMapping.externalId
        });
      }
      await context.mappings.delete({ system: SYSTEM, entity: TASK_ENTITY, localId: task.id });
      removeTaskMappingFromCaches(caches, taskMapping);
      return { system: SYSTEM, status: 'deleted', syncedCount: 1 };
    }
    return skipped('already-deleted');
  }

  // A relinked event keeps an unknown origin, so only times and location are written to it.
  const storedOrigin = readMappingOrigin(taskMapping);
  const payloadOrigin = taskMapping?.externalId ? storedOrigin : ORIGIN_TIMESHEET;

  const timeZone = await userTimeZone(context);
  let payload: Record<string, unknown>;
  try {
    payload = buildEventPayload(task, payloadOrigin, timeZone, subjectMode, taskMapping?.externalLabel);
  } catch (err) {
    context.logger.warn('Failed to build event payload', { taskId: task.id, error: String(err) });
    return { ...skipped('invalid-task-data'), details: { reason: 'invalid-task-data', taskId: task.id } };
  }

  const tags = taskTagIds(task, tagLinks);
  let event: OutlookEvent;
  let eventWasCreated = false;
  let eventTarget = linkKey;
  let eventCalendar = calendarId;
  if (taskMapping?.externalId) {
    if (isAlreadySyncedLocalChange(taskMapping.metadata, getLastUpdateMillis(task))) {
      return { ...skipped('already-synced-task-change'), details: { reason: 'already-synced-task-change', taskId: task.id } };
    }
    // An event cannot move to another calendar; it keeps its link there.
    eventCalendar = eventCalendarId;
    eventTarget = syncedTarget;
    let current: string[] | undefined;
    let categories: string[] | undefined;
    if (subjectMode) {
      // The subject now names the task's project, unless the event keeps its own.
      const subject = typeof payload.subject === 'string' ? payload.subject : taskMapping.externalLabel;
      if (subjectRest(subject, task.project?.title) !== undefined) {
        eventTarget = linkKey;
      }
    } else if (eventCalendarId === calendarId && syncedTarget !== link) {
      // The task moved to a project with another link in the same calendar: the
      // categories follow, so the next inbound pass routes the event to it too.
      const route = buildCalendarRoutes(projectMappings).find(candidate => candidate.calendarId === calendarId);
      current = await client.getEventCategories(taskMapping.externalId);
      categories = nextCategories(current, route, target);
      eventTarget = link;
    }
    if (tags) {
      current ??= await client.getEventCategories(taskMapping.externalId);
      categories = categoriesForTags(tagLinks, categories ?? current, tags, projectCategory(subjectMode, eventTarget));
    }
    if (current && categories && !sameCategories(current, categories)) {
      payload.categories = categories;
    }
    context.logger.info('Updating event', { taskId: task.id, eventId: taskMapping.externalId });
    event = await client.updateEvent(taskMapping.externalId, payload);
  } else {
    // A stamped event whose mapping was lost (for example after a reinstall).
    // The stamp does not prove a Timesheet origin, so the origin stays unknown.
    const existing = await client.findEventByTimesheetId(task.id);
    if (existing?.id) {
      context.logger.info('Found existing event by timesheetId', { taskId: task.id, eventId: existing.id });
      event = existing;
    } else {
      let categories = target.category ? [target.category] : [];
      if (tags) {
        categories = categoriesForTags(tagLinks, categories, tags, target.category);
      }
      if (categories.length > 0) {
        payload.categories = categories;
      }
      context.logger.info('Creating event', { taskId: task.id, calendarId });
      event = await client.createEvent(calendarId, payload);
      eventWasCreated = true;
    }
  }

  if (!event?.id) {
    return { system: SYSTEM, status: 'failed', syncedCount: 0, details: { reason: 'missing-external-id' } };
  }

  const mapping: MappingRecord = {
    localId: task.id,
    externalId: event.id,
    externalLabel: label(event.subject ?? task.description ?? task.id),
    metadata: buildTaskMappingMetadata(
      eventCalendar,
      event,
      getLastUpdateMillis(task),
      storedOrigin ?? (eventWasCreated ? ORIGIN_TIMESHEET : undefined),
      eventTarget
    ),
    syncStatus: 'SYNCED'
  };
  await context.mappings.upsert({ system: SYSTEM, entity: TASK_ENTITY, ...mapping });
  putTaskMappingInCaches(caches, mapping);

  return {
    system: SYSTEM,
    status: 'synced',
    syncedCount: 1,
    details: { taskId: task.id, externalTaskId: event.id, calendarId }
  };
}

/**
 * The task's tag ids when the event's categories follow them: with tag links,
 * and only when the task was read with its tags.
 */
function taskTagIds(task: TaskDto, links: TagLinks): string[] | undefined {
  return hasTagLinks(links) && Array.isArray(task.tags) ? task.tags.map(tag => tag.id) : undefined;
}

/** The category of the event's project link, which tags never remove. */
function projectCategory(subjectMode: boolean, target: string): string | undefined {
  return subjectMode ? undefined : parseTarget(target).category;
}

function subjectTarget(projectId: string): string {
  return `${SUBJECT_TARGET_PREFIX}${projectId}`;
}

function buildEventPayload(
  task: TaskDto,
  origin?: string,
  timeZone?: string,
  subjectMode = false,
  storedSubject?: string
): Record<string, unknown> {
  // Written in the user's zone so Outlook shows and edits the event in it, not in UTC.
  const start = toGraphDateTime(task.startDateTime, timeZone);
  const end = toGraphDateTime(task.endDateTime, timeZone);
  if (!start || !end) {
    throw new Error(`Task ${task.id} is missing start or end datetime.`);
  }

  const payload: Record<string, unknown> = { start, end };
  if (task.location) {
    payload.location = { displayName: task.location };
  }
  // The stamp keeps a lost mapping from turning into a duplicate import.
  const stamp = [{ id: TIMESHEET_ID_PROPERTY, value: task.id }];
  const description = typeof task.description === 'string' ? task.description.trim() : '';

  // Outlook-originated events belong to the user: never overwrite their body.
  // The task description round-trips with the subject, mirroring the import.
  // In subject mode the subject names the project first; it is left alone
  // while it already says that.
  if (origin === ORIGIN_OUTLOOK) {
    if (subjectMode) {
      const title = task.project?.title?.trim();
      if (title && subjectRest(storedSubject, title) !== description) {
        payload.subject = label(composeSubject(title, description));
      }
    } else if (description) {
      payload.subject = label(description);
    }
    payload.singleValueExtendedProperties = stamp;
    return payload;
  }

  // Unknown origin: the event may be the user's own, so only times and location.
  if (origin !== ORIGIN_TIMESHEET) {
    return payload;
  }

  // In subject mode the title alone: it has to name the project when read back.
  const projectSubject = task.project?.title
    ? (subjectMode ? task.project.title.trim() : [task.project.title, task.project.employer].filter(Boolean).join(' - '))
    : '';
  payload.subject = label(projectSubject || description || 'Timesheet task');
  payload.body = { contentType: 'text', content: task.description ?? '' };
  payload.location = { displayName: task.location ?? '' };
  payload.singleValueExtendedProperties = stamp;
  return payload;
}

async function loadTask(
  taskId: string,
  input: OutlookCalendarSyncInput,
  context: Context,
  caches?: SyncBatchCaches,
  withTags = false
): Promise<TaskDto | null> {
  // Sync changes carry the task inline with a flat projectId; enrich it with
  // the project instead of a full getTask round-trip. The inline task has no
  // tags, so `withTags` reads it in full, except a deleted one.
  const inline = input?.item && typeof input.item === 'object' && input.item.id;
  if (inline && !(withTags && input.event !== 'task.delete' && !input.item!.deleted)) {
    const raw = input.item as Record<string, unknown>;
    const projectId = raw.projectId as string | undefined;
    if (!raw.project && projectId) {
      let project: ProjectDto | undefined = caches?.projectById?.get(projectId);
      if (!project) {
        try {
          project = await context.data.getProject(projectId);
          if (project) {
            caches?.projectById?.set(projectId, project);
          }
        } catch (err) {
          context.logger.warn('Failed to load project for event enrichment', { projectId, error: String(err) });
        }
      }
      raw.project = project ?? { id: projectId };
    }
    return raw as unknown as TaskDto;
  }
  try {
    return await context.data.getTask(taskId);
  } catch {
    return null;
  }
}

/**
 * A tag change alone leaves the task itself unchanged, so the task change
 * guard would skip it: the event's categories follow the task's tags here.
 */
export async function syncTaskCategories(
  taskId: string,
  context: Context,
  caches: SyncBatchCaches
): Promise<OutlookCalendarSyncResult> {
  const tagLinks = caches.tagLinks ?? await loadTagLinks(context);
  const taskMapping = caches.taskMappingByLocalId?.get(taskId)
    ?? await context.mappings.get({ system: SYSTEM, entity: TASK_ENTITY, localId: taskId });
  if (!allowsOutbound(context) || !hasTagLinks(tagLinks) || !taskMapping?.externalId) {
    return skipped('no-linked-event');
  }

  let task: TaskDto | null;
  try {
    task = await context.data.getTask(taskId);
  } catch {
    task = null;
  }
  const tags = task && !task.deleted && !task.running ? taskTagIds(task, tagLinks) : undefined;
  if (!task || !tags) {
    return skipped('task-not-found');
  }

  const client = createClient(context);
  const metadata = taskMapping.metadata ?? {};
  const target = readMetadataString(metadata, 'target') || readMetadataString(metadata, 'calendarId') || '';
  const current = await client.getEventCategories(taskMapping.externalId);
  const categories = categoriesForTags(tagLinks, current, tags, projectCategory(usesSubject(context), target));
  if (sameCategories(current, categories)) {
    return skipped('categories-unchanged');
  }

  context.logger.info('Updating event categories', { taskId, eventId: taskMapping.externalId });
  const event = await client.updateEvent(taskMapping.externalId, { categories });
  const mapping: MappingRecord = {
    localId: taskId,
    externalId: taskMapping.externalId,
    externalLabel: label(event.subject ?? taskMapping.externalLabel ?? taskId),
    // The new event version, so the change notification it causes is not read back.
    metadata: { ...metadata, changeKey: event.changeKey ?? '', updated: event.lastModifiedDateTime ?? '' },
    syncStatus: 'SYNCED'
  };
  await context.mappings.upsert({ system: SYSTEM, entity: TASK_ENTITY, ...mapping });
  putTaskMappingInCaches(caches, mapping);
  return { system: SYSTEM, status: 'synced', syncedCount: 1, details: { taskId, externalTaskId: event.id } };
}

// ---- Outlook to Timesheet ----------------------------------------------------

/**
 * Reads the change feed of every mapped calendar. Runs hold one lock per
 * installation. A run that finds the lock taken leaves a note, and the holder
 * runs one more pass for it, so a change reported mid-sync is not dropped.
 */
export async function runInboundSync(
  context: Context,
  options: { forceFullResync?: boolean; projectMappings?: MappingRecord[] } = {}
): Promise<OutlookCalendarSyncResult> {
  if (!allowsInbound(context)) {
    return skipped('sync-direction-mismatch');
  }

  let inbound: InboundContext | undefined;
  let syncedCount = 0;
  let rounds = 0;
  let forceFullResync = !!options.forceFullResync;
  while (rounds < MAX_SYNC_ROUNDS) {
    if (!(await tryAcquireStateLock(context.state, SYNC_LOCK_KEY, SYNC_LOCK_TTL_SECONDS))) {
      await context.state.set(SYNC_PENDING_KEY, Date.now(), { ttlSeconds: SYNC_LOCK_TTL_SECONDS });
      // The holder may have finished in between; take over if the lock is free now.
      if (!(await tryAcquireStateLock(context.state, SYNC_LOCK_KEY, SYNC_LOCK_TTL_SECONDS))) {
        context.logger.info('Outlook sync already in progress, left a note for another pass');
        return { system: SYSTEM, status: 'deferred', syncedCount, details: { reason: 'sync-in-progress' } };
      }
    }
    rounds += 1;
    try {
      await context.state.delete(SYNC_PENDING_KEY);
      inbound ??= await loadInboundContext(context, options.projectMappings);
      if (inbound.routes.length === 0) {
        return skipped('missing-project-mappings');
      }
      for (const route of inbound.routes) {
        syncedCount += await syncCalendar(context, inbound, route, forceFullResync);
      }
    } finally {
      await releaseStateLock(context.state, SYNC_LOCK_KEY);
    }
    forceFullResync = false;
    if (!(await context.state.get(SYNC_PENDING_KEY))) {
      break;
    }
  }

  return {
    system: SYSTEM,
    status: 'completed',
    syncedCount,
    details: { calendarCount: inbound?.routes.length ?? 0, rounds }
  };
}

async function loadInboundContext(
  context: Context,
  preloadedProjectMappings?: MappingRecord[]
): Promise<InboundContext> {
  const [projectMappings, taskMappings, tagLinks] = await Promise.all([
    preloadedProjectMappings ?? context.mappings.list({ system: SYSTEM, entity: PROJECT_ENTITY }),
    context.mappings.list({ system: SYSTEM, entity: TASK_ENTITY }),
    loadTagLinks(context)
  ]);
  // The complete task mapping list makes a cache miss authoritative, which
  // saves a lookup round-trip per event.
  const caches = buildMappingCaches(projectMappings, taskMappings);
  caches.taskMappingsComplete = true;
  // One feed per calendar, however many of its categories are linked.
  const routes = buildCalendarRoutes(projectMappings);
  const active = routes.length > 0;
  return {
    client: createClient(context),
    caches,
    routes,
    tagLinks,
    matcher: active && usesSubject(context) ? new SubjectMatcher(await listActiveProjects(context)) : undefined,
    timeZone: active ? await userTimeZone(context) : undefined
  };
}

/** The projects an event subject can name: every active one the user sees. */
async function listActiveProjects(context: Context): Promise<ProjectDto[]> {
  const list = await context.data.listProjects({ status: 'active', limit: -1 });
  return (list?.items ?? []).filter(project => !project.deleted && !project.archived);
}

/**
 * The project an event belongs to. In subject mode the one its subject starts
 * with, preferring the project the event was synced to; otherwise its first
 * linked category, else the whole calendar. None keeps a new event out.
 */
function targetOfEvent(
  inbound: InboundContext,
  route: CalendarRoute,
  event: OutlookEvent,
  syncedTarget?: string
): EventTarget | undefined {
  if (inbound.matcher) {
    const synced = syncedTarget?.startsWith(SUBJECT_TARGET_PREFIX)
      ? syncedTarget.slice(SUBJECT_TARGET_PREFIX.length)
      : undefined;
    const match = inbound.matcher.match(event.subject, synced);
    return match ? { projectId: match.project.id, key: subjectTarget(match.project.id), rest: match.rest } : undefined;
  }
  const mapping = routeEvent(route, event);
  return mapping?.externalId ? { projectId: mapping.localId, key: mapping.externalId } : undefined;
}

async function syncCalendar(
  context: Context,
  inbound: InboundContext,
  route: CalendarRoute,
  forceFullResync: boolean
): Promise<number> {
  const stateKey = deltaStateKey(route.calendarId);
  const stored = forceFullResync ? null : await context.state.get<DeltaState>(stateKey);
  const resume = stored?.deltaLink && !isWindowExpired(stored) ? stored : undefined;

  try {
    return await readChanges(context, inbound, route, stateKey, resume);
  } catch (err) {
    if (err !== FEED_EXPIRED) {
      throw err;
    }
    // Graph dropped the feed state: start over. Mapped, unchanged events cost no calls.
    context.logger.warn('Outlook change feed expired, starting a new one', { calendarId: route.calendarId });
    await context.state.delete(stateKey);
    return await readChanges(context, inbound, route, stateKey, undefined);
  }
}

async function readChanges(
  context: Context,
  inbound: InboundContext,
  route: CalendarRoute,
  stateKey: string,
  resume: DeltaState | undefined
): Promise<number> {
  const calendarId = route.calendarId;
  const now = Date.now();
  const window = resume
    ? { start: resume.windowStart, end: resume.windowEnd }
    : { start: new Date(now - WINDOW_PAST_MS).toISOString(), end: new Date(now + WINDOW_FUTURE_MS).toISOString() };

  let link = resume?.deltaLink;
  let deltaLink: string | undefined;
  let syncedCount = 0;
  do {
    let page: OutlookCollection<OutlookEvent>;
    try {
      page = await inbound.client.deltaPage(calendarId, link, window);
    } catch (err) {
      if (resume && link === resume.deltaLink && isExpiredDeltaLink(err)) {
        throw FEED_EXPIRED;
      }
      throw err;
    }
    for (const event of page.value ?? []) {
      if (await syncSingleEvent(context, inbound, route, event)) {
        syncedCount += 1;
      }
    }
    link = page['@odata.nextLink'];
    deltaLink = page['@odata.deltaLink'] ?? deltaLink;
  } while (link);

  if (deltaLink) {
    const state: DeltaState = { deltaLink, windowStart: window.start, windowEnd: window.end };
    await context.state.set(stateKey, state);
  }
  return syncedCount;
}

async function syncSingleEvent(
  context: Context,
  inbound: InboundContext,
  route: CalendarRoute,
  event: OutlookEvent
): Promise<boolean> {
  if (!event?.id || event.type === 'seriesMaster') {
    return false;
  }

  const { client, caches } = inbound;
  const taskMapping = await getTaskMappingByExternalId(context, event.id, caches);

  if (event['@removed']) {
    if (!taskMapping?.localId) {
      return false;
    }
    // The feed also reports events that only left its window: delete the task
    // only when the event is gone or cancelled.
    const current = await client.getEvent(event.id);
    if (current && !current.isCancelled) {
      return false;
    }
    await deleteMappedTask(context, taskMapping, caches);
    return true;
  }

  if (event.isCancelled) {
    if (taskMapping?.localId) {
      await deleteMappedTask(context, taskMapping, caches);
      return true;
    }
    return false;
  }

  // Older mappings carry no target: they were linked to the whole calendar.
  const syncedTarget = taskMapping?.localId
    ? readMetadataString(taskMapping.metadata ?? {}, 'target')
      || readMetadataString(taskMapping.metadata ?? {}, 'calendarId')
      || route.calendarId
    : undefined;
  const target = targetOfEvent(inbound, route, event, syncedTarget);
  if (!taskMapping?.localId) {
    return target ? await importEvent(context, inbound, route.calendarId, target, event) : false;
  }

  const range = toTaskDateRange(event, inbound.timeZone);
  if (!range) {
    return false;
  }

  if (isStaleExternalChange({ metadata: taskMapping.metadata, externalUpdatedAt: event.lastModifiedDateTime })) {
    return false;
  }

  const existing = await context.data.getTask(taskMapping.localId);
  if (isStaleExternalChange({
    externalUpdatedAt: event.lastModifiedDateTime,
    localLastUpdateMillis: getLastUpdateMillis(existing)
  })) {
    return false;
  }

  // The task follows the event only when the event's link changed, such as a
  // new category or another project in the subject. A project picked in
  // Timesheet stays otherwise.
  const moveTo = target && target.key !== syncedTarget ? target : undefined;

  // Linked categories set the task's tags; its other tags stay.
  const currentTags = (existing?.tags ?? []).map(tag => tag.id);
  const tags = hasTagLinks(inbound.tagLinks)
    ? mergeTaskTags(inbound.tagLinks, currentTags, event.categories ?? [])
    : currentTags;

  const storedOrigin = readMappingOrigin(taskMapping);
  const updated = await context.data.updateTask(taskMapping.localId, {
    ...(moveTo ? { projectId: moveTo.projectId } : {}),
    ...(sameTags(tags, currentTags) ? {} : { tagIds: tags }),
    startDateTime: range.startDateTime,
    endDateTime: range.endDateTime,
    description: getTaskDescriptionFromEvent(event, storedOrigin, inbound.matcher ? target : undefined),
    location: event.location?.displayName || undefined
  } as TaskUpdateInput);

  const mapping: MappingRecord = {
    localId: taskMapping.localId,
    externalId: event.id,
    externalLabel: label(event.subject ?? event.id),
    metadata: buildTaskMappingMetadata(
      route.calendarId,
      event,
      getLastUpdateMillis(updated as TaskDto | undefined) || Date.now(),
      storedOrigin,
      moveTo?.key ?? syncedTarget
    ),
    syncStatus: 'SYNCED'
  };
  await context.mappings.upsert({ system: SYSTEM, entity: TASK_ENTITY, ...mapping });
  putTaskMappingInCaches(caches, mapping);
  return true;
}

async function importEvent(
  context: Context,
  inbound: InboundContext,
  calendarId: string,
  target: EventTarget,
  listed: OutlookEvent
): Promise<boolean> {
  // Feed items never carry the stamp, so read the event once before importing.
  const event = await inbound.client.getEvent(listed.id);
  if (!event?.id || event.isCancelled) {
    return false;
  }
  // Stamped: created by Timesheet or imported before, and its mapping is gone.
  if (readStamp(event)) {
    return false;
  }
  const range = toTaskDateRange(event, inbound.timeZone);
  if (!range) {
    return false;
  }

  const importLockKey = eventImportLockKey(calendarId, event);
  if (!(await tryAcquireStateLock(context.state, importLockKey, EVENT_IMPORT_LOCK_TTL_SECONDS))) {
    context.logger.info('Outlook event import already in progress, skipping duplicate create', {
      calendarId,
      eventId: event.id
    });
    return false;
  }

  const tags = tagsForCategories(inbound.tagLinks, event.categories ?? listed.categories ?? []);
  let created: TaskDto;
  try {
    created = await context.data.createTask({
      projectId: target.projectId,
      startDateTime: range.startDateTime,
      endDateTime: range.endDateTime,
      description: getTaskDescriptionFromEvent(event, ORIGIN_OUTLOOK, inbound.matcher ? target : undefined),
      location: event.location?.displayName || undefined,
      ...(tags.length > 0 ? { tagIds: tags } : {})
    } as TaskCreateInput);
  } catch (err) {
    // Nothing was created: release the lock so a retry can import the event.
    await releaseStateLock(context.state, importLockKey);
    throw err;
  }

  // Stamp the event with the task id so a reinstall, which loses the mappings,
  // recognizes it as imported. Writing to one occurrence of a series would
  // turn it into an exception, so those stay unstamped. Best-effort: the
  // calendar may be read-only.
  let stamped = event;
  if (event.type !== 'occurrence') {
    try {
      const patched = await inbound.client.updateEvent(event.id, {
        singleValueExtendedProperties: [{ id: TIMESHEET_ID_PROPERTY, value: created.id }]
      });
      // Adopt the post-stamp version only when nothing else changed; otherwise
      // the pending notification must still bring the newer edit in.
      if (patched?.id && eventContentEquals(event, patched)) {
        stamped = patched;
      }
    } catch (err) {
      context.logger.warn('Failed to stamp imported event with timesheetId', {
        calendarId,
        eventId: event.id,
        error: String(err)
      });
    }
  }

  const mapping: MappingRecord = {
    localId: created.id,
    externalId: event.id,
    externalLabel: label(event.subject ?? event.id),
    metadata: buildTaskMappingMetadata(
      calendarId,
      stamped,
      getLastUpdateMillis(created) || Date.now(),
      ORIGIN_OUTLOOK,
      target.key
    ),
    syncStatus: 'SYNCED'
  };
  await context.mappings.upsert({ system: SYSTEM, entity: TASK_ENTITY, ...mapping });
  putTaskMappingInCaches(inbound.caches, mapping);
  return true;
}

async function deleteMappedTask(context: Context, mapping: MappingRecord, caches: SyncBatchCaches): Promise<void> {
  await context.data.deleteTask(mapping.localId);
  await context.mappings.delete({ system: SYSTEM, entity: TASK_ENTITY, localId: mapping.localId });
  removeTaskMappingFromCaches(caches, mapping);
}

function userTimeZone(context: Context): Promise<string | undefined> {
  let timeZone = timeZones.get(context);
  if (!timeZone) {
    timeZone = loadUserTimeZone(context);
    timeZones.set(context, timeZone);
  }
  return timeZone;
}

async function loadUserTimeZone(context: Context): Promise<string | undefined> {
  try {
    const settings = await context.data.getSettings();
    return isSupportedTimeZone(settings?.timezone) ? settings.timezone : undefined;
  } catch (err) {
    context.logger.warn('Could not read the time zone setting, importing times in UTC', { error: String(err) });
    return undefined;
  }
}

// ---- Change notifications ----------------------------------------------------

/**
 * Graph posts notifications for every change in the user's mailbox. They only
 * tell us that something changed: each accepted batch runs the change feeds
 * of the mapped calendars.
 */
export async function handleOutlookNotifications(
  input: OutlookCalendarSyncInput,
  context: Context
): Promise<OutlookCalendarSyncResult> {
  if (!allowsInbound(context)) {
    return skipped('sync-direction-mismatch');
  }

  const notifications = readNotifications(input?.body);
  if (notifications.length === 0) {
    return { system: SYSTEM, status: 'ignored', syncedCount: 0, details: { reason: 'no-notifications' } };
  }

  const subscription = await context.state.get<StoredSubscription>(SUBSCRIPTION_KEY);
  let accepted = 0;
  const staleSubscriptionIds = new Set<string>();
  for (const notification of notifications) {
    // clientState is the shared secret set on the subscription; anything else is not from Graph.
    if (!subscription || notification.clientState !== subscription.clientState) {
      continue;
    }
    if (notification.subscriptionId !== subscription.id) {
      if (notification.subscriptionId) {
        staleSubscriptionIds.add(notification.subscriptionId);
      }
      continue;
    }
    accepted += 1;
  }

  // Older subscriptions of this installation would each trigger their own runs.
  for (const subscriptionId of staleSubscriptionIds) {
    try {
      await createClient(context).deleteSubscription(subscriptionId);
      context.logger.info('Deleted stale Outlook subscription', { subscriptionId });
    } catch (err) {
      context.logger.warn('Failed to delete stale Outlook subscription', { subscriptionId, error: String(err) });
    }
  }

  if (accepted === 0) {
    return {
      system: SYSTEM,
      status: 'ignored',
      syncedCount: 0,
      details: { reason: staleSubscriptionIds.size > 0 ? 'stale-subscription' : 'unknown-subscription' }
    };
  }

  const result = await runInboundSync(context);
  return { ...result, details: { ...result.details, notifications: accepted } };
}

/**
 * Keeps the installation's mailbox subscription alive: renews it inside the
 * renewal window and creates it when it is missing or Graph lost it.
 */
export async function ensureSubscription(
  context: Context
): Promise<'skipped' | 'current' | 'renewed' | 'created'> {
  const notificationUrl = context.metadata?.webhooks?.['integration-webhook'];
  if (!notificationUrl) {
    context.logger.info('No webhook URL available, skipping the Outlook subscription');
    return 'skipped';
  }

  const stored = await context.state.get<StoredSubscription>(SUBSCRIPTION_KEY);
  const now = Date.now();
  const sameUrl = stored?.notificationUrl === notificationUrl;
  if (stored?.id && sameUrl
      && Date.parse(stored.expirationDateTime) > now + SUBSCRIPTION_RENEW_WINDOW_MS) {
    return 'current';
  }

  const client = createClient(context);
  const expirationDateTime = new Date(now + SUBSCRIPTION_TTL_MS).toISOString();
  // Keep the secret across renewals so notifications of older subscriptions still verify.
  const clientState = stored?.clientState || newClientState();

  if (stored?.id && sameUrl) {
    const renewed = await client.renewSubscription(stored.id, expirationDateTime);
    if (renewed?.id) {
      await context.state.set(SUBSCRIPTION_KEY, {
        ...stored,
        expirationDateTime: renewed.expirationDateTime ?? expirationDateTime
      } satisfies StoredSubscription);
      context.logger.info('Renewed Outlook subscription', { subscriptionId: stored.id });
      return 'renewed';
    }
  } else if (stored?.id) {
    await client.deleteSubscription(stored.id).catch(err =>
      context.logger.warn('Failed to delete Outlook subscription for an old webhook URL', { error: String(err) })
    );
  }

  const input = { notificationUrl, clientState, expirationDateTime };
  let created: OutlookSubscription;
  try {
    created = await client.createSubscription(input);
  } catch (err) {
    if (!(err instanceof GraphRequestError && err.status === 409)) {
      throw err;
    }
    // A leftover subscription for the same URL blocks a new one: remove it and retry once.
    for (const existing of await client.listSubscriptions()) {
      if (existing.notificationUrl === notificationUrl) {
        await client.deleteSubscription(existing.id);
      }
    }
    created = await client.createSubscription(input);
  }

  await context.state.set(SUBSCRIPTION_KEY, {
    id: created.id,
    expirationDateTime: created.expirationDateTime ?? expirationDateTime,
    clientState,
    notificationUrl
  } satisfies StoredSubscription);
  context.logger.info('Created Outlook subscription', { subscriptionId: created.id });
  return 'created';
}

function readNotifications(body: unknown): OutlookNotification[] {
  let parsed = body;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  const value = (parsed as { value?: unknown })?.value;
  return Array.isArray(value)
    ? value.filter((item): item is OutlookNotification => !!item && typeof item === 'object')
    : [];
}

function newClientState(): string {
  return `${globalThis.crypto.randomUUID()}${globalThis.crypto.randomUUID()}`.replace(/-/g, '');
}

// ---- Helpers -------------------------------------------------------------------

export function buildMappingCaches(projectMappings: MappingRecord[], taskMappings: MappingRecord[] = []): SyncBatchCaches {
  const caches: SyncBatchCaches = {
    projectMappings,
    projectMappingByLocalId: new Map(),
    taskMappingByLocalId: new Map(),
    taskMappingByExternalId: new Map()
  };
  for (const mapping of projectMappings) {
    caches.projectMappingByLocalId!.set(mapping.localId, mapping);
  }
  for (const mapping of taskMappings) {
    putTaskMappingInCaches(caches, mapping);
  }
  return caches;
}

async function getTaskMappingByExternalId(
  context: Context,
  externalId: string,
  caches: SyncBatchCaches
): Promise<MappingRecord | null> {
  if (caches.taskMappingByExternalId?.has(externalId)) {
    return caches.taskMappingByExternalId.get(externalId) ?? null;
  }
  if (caches.taskMappingsComplete) {
    return null;
  }
  const mapping = await context.mappings.findByExternal({ system: SYSTEM, entity: TASK_ENTITY, externalId });
  if (mapping) {
    putTaskMappingInCaches(caches, mapping);
  }
  return mapping;
}

function putTaskMappingInCaches(caches: SyncBatchCaches | undefined, mapping: MappingRecord): void {
  caches?.taskMappingByLocalId?.set(mapping.localId, mapping);
  if (mapping.externalId) {
    caches?.taskMappingByExternalId?.set(mapping.externalId, mapping);
  }
}

function removeTaskMappingFromCaches(caches: SyncBatchCaches | undefined, mapping: MappingRecord): void {
  caches?.taskMappingByLocalId?.delete(mapping.localId);
  if (mapping.externalId) {
    caches?.taskMappingByExternalId?.delete(mapping.externalId);
  }
}

function toTaskDateRange(event: OutlookEvent, timeZone?: string): { startDateTime: string; endDateTime: string } | null {
  const start = parseGraphDateTime(event.start);
  const end = parseGraphDateTime(event.end);
  if (start === null || end === null) {
    return null;
  }
  return { startDateTime: formatInZone(start, timeZone), endDateTime: formatInZone(end, timeZone) };
}

/**
 * `named` is set in subject mode, when the subject names a project: the
 * description is the rest of the subject after the project title.
 */
function getTaskDescriptionFromEvent(event: OutlookEvent, origin?: string, named?: EventTarget): string {
  // Outlook-originated events keep the task description in the subject.
  // Timesheet-originated events carry the project title there and the task
  // description in the body; reading the subject back would overwrite it.
  if (origin === ORIGIN_OUTLOOK) {
    if (named?.rest !== undefined) {
      return named.rest;
    }
    return event.subject?.trim() || bodyText(event);
  }
  return bodyText(event);
}

function bodyText(event: OutlookEvent): string {
  return (event.body?.content ?? '').replace(/\r\n/g, '\n').trim();
}

function readStamp(event: OutlookEvent): string | undefined {
  return event.singleValueExtendedProperties
    ?.find(property => property.id?.toLowerCase() === TIMESHEET_ID_PROPERTY.toLowerCase())
    ?.value || undefined;
}

function eventContentEquals(a: OutlookEvent, b: OutlookEvent): boolean {
  return (a.subject ?? '') === (b.subject ?? '')
    && (a.location?.displayName ?? '') === (b.location?.displayName ?? '')
    && !!a.isCancelled === !!b.isCancelled
    && parseGraphDateTime(a.start) === parseGraphDateTime(b.start)
    && parseGraphDateTime(a.end) === parseGraphDateTime(b.end);
}

/**
 * `calendarId` is where the event lives; `target` is the project link it was
 * synced through (the calendar, or a category in it).
 */
function buildTaskMappingMetadata(
  calendarId: string,
  event: OutlookEvent,
  timesheetUpdatedAt?: number,
  origin?: string,
  target?: string
): Record<string, string> {
  return {
    calendarId,
    target: target ?? calendarId,
    changeKey: event.changeKey ?? '',
    updated: event.lastModifiedDateTime ?? '',
    timesheetUpdatedAt: timesheetUpdatedAt && Number.isFinite(timesheetUpdatedAt)
      ? String(Math.floor(timesheetUpdatedAt))
      : '',
    origin: origin ?? ''
  };
}

function readMappingOrigin(mapping: MappingRecord | null | undefined): string | undefined {
  return mapping ? readMetadataString(mapping.metadata ?? {}, 'origin') : undefined;
}

function isWindowExpired(state: DeltaState): boolean {
  const start = Date.parse(state.windowStart);
  return !Number.isFinite(start) || start < Date.now() - WINDOW_PAST_MS - WINDOW_MAX_AGE_MS;
}

function isExpiredDeltaLink(err: unknown): boolean {
  if (!(err instanceof GraphRequestError)) {
    return false;
  }
  return err.status === 410
    || /syncstate|resync/i.test(err.code ?? '')
    || err.status === 400
    || err.status === 404;
}

function label(value: string): string {
  return value.length > MAX_LABEL_LENGTH ? value.slice(0, MAX_LABEL_LENGTH) : value;
}

function skipped(reason: string): OutlookCalendarSyncResult {
  return { system: SYSTEM, status: 'skipped', syncedCount: 0, details: { reason } };
}

// Graph ids are long; state keys are capped at 255 characters.
function deltaStateKey(calendarId: string): string {
  return `outlook-calendar:delta:${stableHash(calendarId)}`;
}

function eventImportLockKey(calendarId: string, event: OutlookEvent): string {
  const version = event.lastModifiedDateTime ?? event.changeKey ?? 'unknown';
  return `outlook-calendar:event-import:${stableHash(`${calendarId}:${event.id}:${version}`)}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
