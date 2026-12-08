export const memoryAreas = ['about', 'preferences', 'people', 'routines', 'lessons'] as const;
export const noteChars = 4000;
export const skillDescriptionChars = 200;
export const skillChars = 6000;

export type MemoryArea = (typeof memoryAreas)[number];
export const areaLabels: Record<MemoryArea, string> = {
  about: 'About you',
  preferences: 'Preferences',
  people: 'People',
  routines: 'Routines',
  lessons: 'Lessons',
};
export type MemoryStatus = 'stated' | 'observed' | 'tentative';
export interface MemoryFact {
  kind: 'fact' | 'preference' | 'plan' | 'event' | 'possession';
  entities: string[];
  occurredOn?: string;
  validFrom?: string;
  validTo?: string;
}
export type MemoryReason =
  | 'superseded'
  | 'merged'
  | 'duplicate'
  | 'expired'
  | 'stale'
  | 'obsolete'
  | 'contradicted'
  | 'manual';

export interface MemorySource {
  id: string;
  text: string | null;
  at: string | null;
  channel: string | null;
  quote?: string;
  canOpenInCurrentChat?: boolean;
}

export interface MemoryNote {
  path: string;
  area: MemoryArea;
  text: string;
  status: MemoryStatus;
  updated: string;
  edited: string | null;
  expires: string | null;
  learnedFrom: 'email' | null;
  sources: MemorySource[];
  fact?: MemoryFact;
}

export interface MemoryArchived {
  path: string;
  area: MemoryArea;
  text: string;
  reason: MemoryReason;
  by: string | null;
  archived: string;
  sources: MemorySource[];
  fact?: MemoryFact;
}

export interface LearnedSkillVersion {
  version: number;
  description: string;
  body: string;
  updated: string;
}

export interface LearnedSkill {
  name: string;
  description: string;
  body: string;
  learned: string;
  updated: string;
  edited: string | null;
  task: string | null;
  overlayFor?: string | null;
  version?: number;
  stale?: boolean;
  history?: LearnedSkillVersion[];
}

export interface ArchivedLearnedSkill {
  name: string;
  description: string;
  body: string;
  archived: string;
}

export interface AddedSkill {
  name: string;
  description: string;
  body: string;
  source: string;
  added: string;
  inUse: boolean;
  hash: string;
}

export interface AddedSkillPreview {
  name: string;
  description: string;
  body: string;
  source: string;
  leftOut: string[];
  notes: string[];
  warnings: string[];
  hash: string;
  replaces?: { description: string; body: string; source: string; added: string };
}

export interface LocalSkill {
  path: string;
  name?: string;
  added?: boolean;
  changed?: boolean;
}

export interface MemoryView {
  saving: boolean;
  sensitive: boolean;
  notes: MemoryNote[];
  archive: MemoryArchived[];
  skills: LearnedSkill[];
  skillArchive: ArchivedLearnedSkill[];
  addedSkills: AddedSkill[];
}

export interface MemoryImported {
  added: number;
  existing: number;
  skipped: number;
}

export interface MemoryUpdate extends MemoryView {
  path?: string;
  imported?: MemoryImported;
}
