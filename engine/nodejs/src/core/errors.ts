// Engine-level outcomes raised as typed errors and mapped to Interface responses.

export class ElementRejected extends Error {
  constructor(public violations: string[]) {
    super(violations.join("; "));
    this.name = "ElementRejected";
  }
}
export class NotFound extends Error {
  constructor(message = "Not found") {
    super(message);
    this.name = "NotFound";
  }
}
export class NameTaken extends Error {
  constructor(message = "Name taken") {
    super(message);
    this.name = "NameTaken";
  }
}
export class InvalidDefinition extends Error {
  constructor(message = "The name or description is blank.") {
    super(message);
    this.name = "InvalidDefinition";
  }
}
export class StillReferenced extends Error {
  constructor(message = "Still referenced") {
    super(message);
    this.name = "StillReferenced";
  }
}
export class NoSuchRevision extends Error {
  constructor(message = "No such revision") {
    super(message);
    this.name = "NoSuchRevision";
  }
}
// Stale Writes Are Refused: the caller named the version it read, and the stored item has moved on.
export class VersionConflict extends Error {
  constructor(public currentVersion: number, message?: string) {
    super(message ?? `The stored version is ${currentVersion}; nothing was written.`);
    this.name = "VersionConflict";
  }
}

// Change Set outcomes (Open/Stage/Commit/Abandon/Mark Change Set).
export class ChangeSetNotOpen extends Error {
  constructor(message = "The Change Set is not a draft, so it takes no more changes.") {
    super(message);
    this.name = "ChangeSetNotOpen";
  }
}
export class OutsideChangeSetSystem extends Error {
  constructor(message = "The element belongs to a different System than the Change Set.") {
    super(message);
    this.name = "OutsideChangeSetSystem";
  }
}
export class NotADraft extends Error {
  constructor(public status: string) {
    super(`The Change Set is ${status}, not a draft; nothing changed.`);
    this.name = "NotADraft";
  }
}
export class NotCommitted extends Error {
  constructor(public status: string) {
    super(`The Change Set is ${status}, not committed; nothing changed.`);
    this.name = "NotCommitted";
  }
}
// Implemented Means Merged: a Change Set with registered branches is implemented only once each has merged.
export class UnmergedBranches extends Error {
  constructor(public unmerged: { repository: string; branch: string }[]) {
    super(`${unmerged.length} registered branch(es) have not merged: ${unmerged.map((u) => `${u.repository}#${u.branch}`).join(", ")}.`);
    this.name = "UnmergedBranches";
  }
}
export interface MovedTarget {
  targetKind: string; id: string; name: string; baseVersion: number; currentVersion: number;
}
export class BaselineMoved extends Error {
  constructor(public moved: MovedTarget[]) {
    super(`${moved.length} target(s) changed since they were staged; nothing was committed.`);
    this.name = "BaselineMoved";
  }
}
export class NoSuchChangeSet extends Error {
  constructor(message = "No Change Set has this id.") {
    super(message);
    this.name = "NoSuchChangeSet";
  }
}

// Run Assistant Skill outcomes: what a configured provider can answer with instead of an answer.
export class ProviderRefused extends Error {
  constructor(message = "The provider declined to answer.") { super(message); this.name = "ProviderRefused"; }
}
export class ProviderTooLarge extends Error {
  constructor(message = "The context is larger than the provider accepts.") { super(message); this.name = "ProviderTooLarge"; }
}
export class ProviderUnavailable extends Error {
  constructor(message = "The provider could not be reached.") { super(message); this.name = "ProviderUnavailable"; }
}
