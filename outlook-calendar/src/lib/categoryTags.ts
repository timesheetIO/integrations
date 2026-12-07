import { MappingRecord } from '@timesheet/integration-sdk';
import { categoryKey } from './calendarTargets';

/**
 * The tag links of the installation: each row links an Outlook category
 * (external id, the category name) to a Timesheet tag (local id). Several
 * categories may link to one tag.
 */
export interface TagLinks {
  /** The tag of each linked category, by category key. */
  tagByCategory: Map<string, string>;
  /** The category a tag gets in Outlook: its first linked one. */
  categoryByTag: Map<string, string>;
}

export function buildTagLinks(mappings: MappingRecord[]): TagLinks {
  const links: TagLinks = { tagByCategory: new Map(), categoryByTag: new Map() };
  for (const mapping of mappings) {
    const name = mapping.externalId?.trim();
    if (!mapping.localId || !name) {
      continue;
    }
    const key = categoryKey(name);
    if (!links.tagByCategory.has(key)) {
      links.tagByCategory.set(key, mapping.localId);
    }
    if (!links.categoryByTag.has(mapping.localId)) {
      links.categoryByTag.set(mapping.localId, name);
    }
  }
  return links;
}

export function hasTagLinks(links: TagLinks): boolean {
  return links.tagByCategory.size > 0;
}

/** The tags of the event's linked categories, in category order. */
export function tagsForCategories(links: TagLinks, categories: string[]): string[] {
  const tags: string[] = [];
  for (const name of categories) {
    const tag = links.tagByCategory.get(categoryKey(name));
    if (tag && !tags.includes(tag)) {
      tags.push(tag);
    }
  }
  return tags;
}

/**
 * The task's tags once the event's categories came in: tags no category links
 * to stay, the linked ones follow the event.
 */
export function mergeTaskTags(links: TagLinks, current: string[], categories: string[]): string[] {
  const linked = new Set(links.tagByCategory.values());
  const kept = current.filter(tag => !linked.has(tag));
  return [...kept, ...tagsForCategories(links, categories).filter(tag => !kept.includes(tag))];
}

/**
 * The event's categories once they follow the task's tags: a linked category
 * stays while the task has its tag and goes otherwise, a tag without one on
 * the event adds its category, and the user's other categories stay. `keep`
 * (the category of the event's project link) always stays.
 */
export function categoriesForTags(links: TagLinks, current: string[], tags: string[], keep?: string): string[] {
  const keepKey = keep ? categoryKey(keep) : undefined;
  const wanted = new Set(tags);
  const covered = new Set<string>();
  const result: string[] = [];
  for (const name of current) {
    const key = categoryKey(name);
    const tag = links.tagByCategory.get(key);
    if (tag && key !== keepKey && !wanted.has(tag)) {
      continue;
    }
    if (tag) {
      covered.add(tag);
    }
    result.push(name);
  }
  for (const tag of tags) {
    const name = links.categoryByTag.get(tag);
    if (name && !covered.has(tag)) {
      result.push(name);
      covered.add(tag);
    }
  }
  return result;
}

export function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every(tag => b.includes(tag));
}
