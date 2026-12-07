import { ProjectDto } from '@timesheet/integration-sdk';

/** The project an event subject names, and the rest of the subject after its title. */
export interface SubjectMatch {
  project: ProjectDto;
  rest: string;
}

interface Candidate {
  project: ProjectDto;
  /** The title without case or repeated spaces; projects with the same key are one title. */
  key: string;
  pattern: RegExp;
}

// A title ends where the subject does or at a character that is not part of a word.
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
// What separates the title from the rest: "Title - rest", "Title: rest", "Title / rest".
const LEADING_SEPARATORS = /^[\s\-–—:|/,.;]+/u;

/**
 * Finds the project an event subject starts with. Titles match without regard
 * to case or repeated spaces; the longest title wins.
 */
export class SubjectMatcher {
  private readonly candidates: Candidate[];
  private readonly byId = new Map<string, Candidate>();

  constructor(projects: ProjectDto[]) {
    this.candidates = projects
      .map(project => ({ project, key: titleKey(project.title) }))
      .filter(candidate => candidate.key.length > 0)
      .map(candidate => ({ ...candidate, pattern: titlePattern(candidate.project.title) }))
      .sort((a, b) => b.key.length - a.key.length);
    for (const candidate of this.candidates) {
      this.byId.set(candidate.project.id, candidate);
    }
  }

  /**
   * The project the subject starts with. `preferredId`, the project the event
   * was synced to, wins while the subject still starts with its title. Two
   * projects with the same title name neither.
   */
  match(subject: string | undefined, preferredId?: string): SubjectMatch | undefined {
    if (!subject) {
      return undefined;
    }
    const preferred = preferredId ? this.byId.get(preferredId) : undefined;
    const preferredRest = preferred ? restAfter(subject, preferred.pattern) : undefined;
    if (preferred && preferredRest !== undefined) {
      return { project: preferred.project, rest: preferredRest };
    }
    for (const candidate of this.candidates) {
      const rest = restAfter(subject, candidate.pattern);
      if (rest === undefined) {
        continue;
      }
      const sameTitle = this.candidates.filter(other => other.key === candidate.key);
      return sameTitle.length === 1 ? { project: candidate.project, rest } : undefined;
    }
    return undefined;
  }
}

/** The rest of the subject after `title`, or undefined when the subject does not start with it. */
export function subjectRest(subject: string | undefined, title: string | undefined): string | undefined {
  return subject && title && titleKey(title) ? restAfter(subject, titlePattern(title)) : undefined;
}

/** The subject of an event in subject mode: the project title, then the description. */
export function composeSubject(title: string, description: string): string {
  return description ? `${title} - ${description}` : title;
}

function restAfter(subject: string, pattern: RegExp): string | undefined {
  const found = pattern.exec(subject);
  if (!found) {
    return undefined;
  }
  const after = subject.slice(found[0].length);
  if (after && WORD_CHARACTER.test(after[0])) {
    return undefined;
  }
  return after.replace(LEADING_SEPARATORS, '').trim();
}

function titleKey(title: string | undefined): string {
  return (title ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function titlePattern(title: string): RegExp {
  const words = title.trim().split(/\s+/).map(escapeRegExp);
  return new RegExp(`^\\s*${words.join('\\s+')}`, 'iu');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
