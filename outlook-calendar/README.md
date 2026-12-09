# Outlook Calendar Sync

> Synchronize Timesheet tasks with Outlook Calendar.

Bidirectional synchronization between Timesheet tasks and Outlook calendar events through Microsoft Graph. Each Timesheet project links to an Outlook calendar or to one category in a calendar, so time entries appear as calendar events and calendar changes flow back into Timesheet. Category links let one calendar hold several clients. In subject mode the event subject names the project instead, and Outlook categories can stand for Timesheet tags. Works with Microsoft 365 work or school accounts in any tenant and with personal Outlook.com accounts.

- Package: `@timesheet/plugin-outlook-calendar`
- Manifest id: `outlook-calendar-sync`
- Category: calendar

## Authentication

OAuth 2.0 against the Microsoft identity platform `common` endpoints (any tenant plus personal accounts), with PKCE. Delegated scopes `offline_access`, `Calendars.ReadWrite` and (since 1.2.0) `MailboxSettings.Read`, which only lists the user's category names. The refresh grant asks for `offline_access Calendars.ReadWrite` only (`refreshParams`): Microsoft rejects a refresh that asks for more than the user granted, and installs connected before 1.2.0 never granted `MailboxSettings.Read`. The client id and secret of the multi-tenant Entra app live on the Integration row; setup is in `backend/doc/integration/outlook.md`.

## Configuration

| Option | Required | Default | Description |
| --- | --- | --- | --- |
| `syncDirection` | yes | `bidirectional` | One of `bidirectional`, `timesheet-to-outlook`, `outlook-to-timesheet`. |
| `projectSource` | no | `calendar-or-category` | Where an event's project comes from: its calendar or category link, or (`event-subject`) its subject. See Subject mode. |

## Mappings

- **Calendar mapping**: Timesheet project to a whole Outlook calendar (external id = calendar id) or to one category in a calendar (external id = `<calendar id>|<category name>`). The list shows every calendar, then `Calendar › Category` for each category of the calendars the user can edit. Categories come from `/me/outlook/masterCategories`; when Graph refuses that (a token without `MailboxSettings.Read`), from the events of the last and next 180 days (5 pages per calendar). Each target can be linked to one project only (unique external id per installation), and a project should have one link.
- Category names match without regard to case. Events store only the name, so renaming a category in Outlook breaks its link until it is picked again.
- **Category mapping** (since 1.3.0, optional): Timesheet tag to an Outlook category (external id = the category name). The lists come from `list-tags` (active tags; when they come from more than one team, each name carries its team's, as in `Documentation · ACME Inc.`) and `list-categories` (the master list, or categories found on events, as above). Several categories can link to one tag; the first one is the category the tag gets in Outlook.

## How it syncs

Needs `dataAccess` `projects`, `tasks`, `tags` (since 1.3.0) and `settings`.

- **Timesheet to Outlook**: task changes create, update or delete events. Events carry a hidden `timesheetId` extended property, so a lost mapping (for example after a reinstall) relinks instead of duplicating.
- **Outlook to Timesheet**: one change feed (`calendarView/delta`) per linked calendar, however many of its categories are linked, covering a year back and a year ahead and restarted monthly. The feed returns each event's `categories`. A new event goes to the project of its first linked category, otherwise to the project linked to the whole calendar; with neither it is not imported. New events become tasks in the user's Timesheet time zone; events cancelled or deleted in Outlook delete their task.
- **Moving between projects**: the task mapping stores the link it was synced through (`metadata.target`; mappings from before 1.2.0 count as the whole calendar). A new linked category in Outlook moves the task to that project. Moving the task in Timesheet to a project linked to another target in the same calendar puts that category first on the event, drops the calendar's other linked categories and keeps the user's own. A project picked in Timesheet stays as long as the event's link is unchanged. An event never moves to another calendar.
- **Notifications**: one Microsoft Graph subscription on the user's mailbox events (`me/events`). A notification only triggers a pass over the change feeds. The worker answers Graph's `validationToken` handshake on the webhook URL.
- **Titles**: events created in Timesheet show the project title with the task description in the body. Events created in Outlook keep their subject, which stays in sync with the task description.
- **Tags**: an event's linked categories become the task's tags; tags no category links to stay on the task. A task's tags become the event's categories: a linked category goes when its tag goes, and the user's other categories stay, as does the category of the project link. Task changes in the sync batch carry no tags, so with category links the plugin reads each changed task in full. A tag change alone comes as a `tasktag` change and only updates the event's categories. The phone apps start no run for a tag change alone; it goes out with the task's next change or the 02:00 run.

## Subject mode

`projectSource: event-subject` (since 1.3.0) is for calendars where the subject names the client file and the categories the kind of work.

- **Matching**: an event goes to the project whose title the subject starts with, without regard to case or repeated spaces. The title has to end at the end of the subject or before a character that is not a letter or digit, and the longest title wins. Separators after it (` - `, `:`, `/` and the like) are dropped and the rest of the subject becomes the task description. Only active projects count; two projects with the same title name neither.
- **Events that name no project** stay out of Timesheet. The calendar and category links only pick the calendars whose feeds are read, and the calendar new events go to.
- **Every project syncs**: a task in a project without a link goes to the default calendar (the first calendar linked as a whole, else the calendar of the first link). The sync triggers carry `allProjects: true`, so the backend sends the changes of every project; in calendar mode the plugin skips the projects without a link itself, as the backend did before.
- **Subjects**: events created in Timesheet show the project title alone (no client name) with the description in the body. Events created in Outlook get `<project title> - <description>`, written only when the subject does not already name the task's project with that description. Moving a task to another project in Timesheet rewrites the subject; a new project in the subject moves the task. The synced project wins while the subject still starts with its title, so a longer title cannot take the task over.
- The task mapping's `target` is `project:<project id>` in subject mode.

## Triggers

- **Task Changed** (event, sync mode, `allProjects`): syncs task create, update, and delete events to Outlook; the `tasktag.*` events add task tag changes to the batch.
- **Outlook Calendar Notifications** (webhook): Microsoft Graph change notifications. `coalesce: true` makes a burst of notifications join a run that is still queued, so a busy mailbox stays under the installation's execution rate limit.
- **Scheduled Full Sync** (daily at 02:00 UTC, `allProjects`): catches up on task and tag changes.
- **Subscription Renewal** (daily at 03:00 UTC): renews the subscription inside 48 hours of its expiry (Graph allows at most 10,080 minutes) and reads the change feeds once, which picks up missed notifications and calendars shared with the user.
- **Manual Sync** (user action): reads the change feeds and sets up the subscription. `{ "fullResync": true }` starts the feeds over.

## Development

```bash
npm install        # or: npm ci
npm run build      # compile TypeScript into dist/
npm run typecheck
```

The package ships `dist/` and `manifest.json`; the sandboxed plugin runtime loads it by package name, version, and integrity. Shared tests live in `integrations/tests/` and run from the `integrations/` root with `npm test`.
