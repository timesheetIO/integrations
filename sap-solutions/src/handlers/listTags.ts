import { defineHandler } from '@timesheet/integration-sdk';
import type { EntityListResult, SapConfig } from '../lib/types';

/**
 * Left side of the activity type / time type mapping: the tags visible to the installer. The
 * list holds the tags of every team the installer is on, so when they come from more than one
 * team each name carries its team's: two teams' "Development" tags would look the same otherwise.
 */
export const listTags = defineHandler<void, EntityListResult, SapConfig>(async (_input, context) => {
  const list = await context.data.listTags({ limit: -1 });
  const tags = (list?.items ?? []).filter(tag => !tag.deleted && !tag.archived);
  const withTeam = new Set(tags.map(tag => tag.team?.id ?? '')).size > 1;
  const items = tags
    .map(tag => {
      const name = tag.name || tag.id;
      return { id: tag.id, name: withTeam && tag.team?.name ? `${name} · ${tag.team.name}` : name };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { items };
});
