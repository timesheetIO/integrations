import { defineHandler, ExternalEntity } from '@timesheet/integration-sdk';
import { OutlookCalendarConfig } from '../lib/types';
import { createClient } from '../lib/taskSync';
import { listCategories as listOutlookCategories } from '../lib/calendarTargets';

/** The Outlook side of the category mapping: the user's categories. */
export const listCategories = defineHandler<void, ExternalEntity[], OutlookCalendarConfig>(async (_input, context) => {
  return await listOutlookCategories(createClient(context), context.logger);
});
