import { defineHandler, ExternalEntity } from '@timesheet/integration-sdk';
import { OutlookCalendarConfig } from '../lib/types';

/**
 * The Timesheet side of the category mapping: the tags the user can use. The list holds the
 * tags of every team the user is on, so when they come from more than one team each name
 * carries its team's: two teams' "Documentation" tags would look the same otherwise.
 */
export const listTags = defineHandler<void, ExternalEntity[], OutlookCalendarConfig>(async (_input, context) => {
  const list = await context.data.listTags({ limit: -1 });
  const tags = (list?.items ?? []).filter(tag => !tag.deleted && !tag.archived);
  const withTeam = new Set(tags.map(tag => tag.team?.id ?? '')).size > 1;
  return tags
    .map(tag => {
      const name = tag.name || tag.id;
      return { id: tag.id, name: withTeam && tag.team?.name ? `${name} · ${tag.team.name}` : name };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
});
