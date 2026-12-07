import { defineHandler, ExternalEntity } from '@timesheet/integration-sdk';
import { OutlookCalendarConfig } from '../lib/types';

/** The Timesheet side of the category mapping: the tags the user can use. */
export const listTags = defineHandler<void, ExternalEntity[], OutlookCalendarConfig>(async (_input, context) => {
  const list = await context.data.listTags({ limit: -1 });
  return (list?.items ?? [])
    .filter(tag => !tag.deleted && !tag.archived)
    .map(tag => ({ id: tag.id, name: tag.name || tag.id }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
});
