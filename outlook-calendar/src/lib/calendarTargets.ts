import { ExternalEntity, MappingRecord } from '@timesheet/integration-sdk';
import { GraphRequestError, OutlookCalendarClient } from './outlookCalendarClient';
import { OutlookEvent } from './types';

/**
 * A project links to a whole calendar, stored as the calendar id, or to one
 * category in it, stored as `<calendar id>|<category name>`. Graph calendar
 * ids never contain the separator; a category name may, so only the first one
 * splits.
 */
const CATEGORY_SEPARATOR = '|';

const DAY_MS = 24 * 60 * 60 * 1000;
// Without the master list, the categories come from events around today.
const USED_CATEGORIES_WINDOW_MS = 180 * DAY_MS;
const USED_CATEGORIES_MAX_PAGES = 5;

export interface CalendarTarget {
  calendarId: string;
  category?: string;
}

export function parseTarget(externalId: string): CalendarTarget {
  const index = externalId.indexOf(CATEGORY_SEPARATOR);
  if (index < 0) {
    return { calendarId: externalId };
  }
  const category = externalId.slice(index + 1);
  return category ? { calendarId: externalId.slice(0, index), category } : { calendarId: externalId.slice(0, index) };
}

export function targetId(calendarId: string, category?: string): string {
  return category ? `${calendarId}${CATEGORY_SEPARATOR}${category}` : calendarId;
}

/** Category names match without regard to case or surrounding spaces. */
export function categoryKey(name: string): string {
  return name.trim().toLowerCase();
}

/** The project links of one calendar. */
export interface CalendarRoute {
  calendarId: string;
  /** The project linked to the whole calendar. */
  whole?: MappingRecord;
  /** The projects linked to one category, by category key. */
  byCategory: Map<string, MappingRecord>;
}

/**
 * Where a task of a project without a link goes in subject mode: the first
 * calendar linked as a whole, otherwise the calendar of the first link.
 */
export function defaultCalendarId(projectMappings: MappingRecord[]): string | undefined {
  const targets = projectMappings
    .filter(mapping => mapping.externalId)
    .map(mapping => parseTarget(mapping.externalId!))
    .filter(target => target.calendarId);
  return (targets.find(target => !target.category) ?? targets[0])?.calendarId;
}

/** One route per linked calendar; the first link of a target wins. */
export function buildCalendarRoutes(projectMappings: MappingRecord[]): CalendarRoute[] {
  const routes = new Map<string, CalendarRoute>();
  for (const mapping of projectMappings) {
    if (!mapping.externalId) {
      continue;
    }
    const { calendarId, category } = parseTarget(mapping.externalId);
    if (!calendarId) {
      continue;
    }
    let route = routes.get(calendarId);
    if (!route) {
      route = { calendarId, byCategory: new Map() };
      routes.set(calendarId, route);
    }
    if (category) {
      const key = categoryKey(category);
      if (!route.byCategory.has(key)) {
        route.byCategory.set(key, mapping);
      }
    } else if (!route.whole) {
      route.whole = mapping;
    }
  }
  return [...routes.values()];
}

/**
 * The project link an event belongs to: its first linked category, otherwise
 * the whole calendar. None means the event stays out of Timesheet.
 */
export function routeEvent(route: CalendarRoute, event: OutlookEvent): MappingRecord | undefined {
  for (const name of event.categories ?? []) {
    const mapping = route.byCategory.get(categoryKey(name));
    if (mapping) {
      return mapping;
    }
  }
  return route.whole;
}

/**
 * The event's categories once its task belongs to `target`: the target's
 * category first, the calendar's other linked categories removed, and the
 * user's own categories kept.
 */
export function nextCategories(current: string[], route: CalendarRoute | undefined, target: CalendarTarget): string[] {
  const targetKey = target.category ? categoryKey(target.category) : undefined;
  const kept = current.filter(name => {
    const key = categoryKey(name);
    return key !== targetKey && !route?.byCategory.has(key);
  });
  return target.category ? [target.category, ...kept] : kept;
}

export function sameCategories(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, index) => name === b[index]);
}

/**
 * Everything a project can link to: each calendar, then each category inside
 * the calendars the user can edit.
 */
export async function listCalendarTargets(
  client: OutlookCalendarClient,
  logger: { info: (message: string, data?: Record<string, unknown>) => void }
): Promise<ExternalEntity[]> {
  const calendars = await client.listCalendars();
  const editable = calendars.filter(calendar => calendar.canEdit === true);
  const { names: categories, source } = editable.length > 0
    ? await readCategories(client, editable)
    : { names: [], source: 'none' };
  logger.info('Listed Outlook calendars and categories', {
    calendarCount: calendars.length,
    categoryCount: categories.length,
    categorySource: source
  });

  const targets: ExternalEntity[] = [];
  for (const calendar of calendars) {
    targets.push(calendar);
    if (calendar.canEdit !== true) {
      continue;
    }
    for (const category of categories) {
      targets.push({
        id: targetId(calendar.id, category),
        name: `${calendar.name} › ${category}`,
        calendarId: calendar.id,
        category,
        canEdit: true
      });
    }
  }
  return targets;
}

/** The categories a tag can link to, by name. */
export async function listCategories(
  client: OutlookCalendarClient,
  logger: { info: (message: string, data?: Record<string, unknown>) => void }
): Promise<ExternalEntity[]> {
  const editable = (await client.listCalendars()).filter(calendar => calendar.canEdit === true);
  const { names, source } = await readCategories(client, editable);
  logger.info('Listed Outlook categories', { categoryCount: names.length, categorySource: source });
  return names.map(name => ({ id: name, name }));
}

/**
 * The user's categories, sorted by name. They come from the master list
 * (MailboxSettings.Read); a token without that permission falls back to the
 * categories found on the events of `calendars`.
 */
async function readCategories(
  client: OutlookCalendarClient,
  calendars: ExternalEntity[]
): Promise<{ names: string[]; source: string }> {
  let names: string[];
  let source: string;
  try {
    names = await client.listMasterCategories();
    source = 'master';
  } catch (err) {
    if (!(err instanceof GraphRequestError) || err.status >= 500) {
      throw err;
    }
    const now = Date.now();
    const window = {
      start: new Date(now - USED_CATEGORIES_WINDOW_MS).toISOString(),
      end: new Date(now + USED_CATEGORIES_WINDOW_MS).toISOString()
    };
    const found = new Map<string, string>();
    for (const calendar of calendars) {
      for (const name of await client.listUsedCategories(calendar.id, window, USED_CATEGORIES_MAX_PAGES)) {
        found.set(categoryKey(name), found.get(categoryKey(name)) ?? name);
      }
    }
    names = [...found.values()];
    source = 'events';
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  return { names, source };
}
