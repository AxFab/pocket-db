/**
 * Decisions taken by `release-all.ts`, kept free of any git, npm or file access
 * so that they can be tested.
 */

/** `"0.4"` for `"0.4.1"`, `"^0.4.0"` or `"~0.4.2"`. */
export function minorOf(version: string): string {
  const match = /^[\^~]?(\d+)\.(\d+)\.\d+/.exec(version);

  if (match === null) {
    throw new Error(`Not a version pocket-db releases use: "${version}".`);
  }

  return `${match[1]}.${match[2]}`;
}

/** Whether a changelog has a section for `version`, such as `## [0.4.0] — 2027-01-03`. */
export function hasChangelogEntry(changelog: string, version: string): boolean {
  return changelog.split(/\r?\n/).some((line) => line.startsWith(`## [${version}]`));
}

/** What git and npm know about the version written in `package.json`. */
export interface ReleaseFacts {
  version: string;
  /** Current commit. */
  head: string;
  /** Commit of the tag `v<version>` in the local repository, if it exists. */
  localTag?: string;
  /** Commit of the tag `v<version>` on `origin`, if it exists. */
  remoteTag?: string;
  /** Whether npm already has this version; `undefined` for a project that is not on npm. */
  onNpm?: boolean;
  /** Whether files that reach the users changed between the tag and `head`. */
  changedSinceTag: boolean;
}

export type ReleaseStep = "tag" | "publish" | "push-tag";

/** The steps left to release a version (none: it is released), or why it cannot be. */
export type ReleaseDecision = { steps: ReleaseStep[] } | { blocked: string };

/**
 * Compares the version with what is already published.
 *
 * A release that stopped halfway (published, but the tag was not pushed) gives
 * only the missing steps, so running the script again finishes the work.
 */
export function decideRelease(facts: ReleaseFacts): ReleaseDecision {
  const { version, head, localTag, remoteTag, onNpm, changedSinceTag } = facts;
  const tag = `v${version}`;
  const isNpmPackage = onNpm !== undefined;

  if (localTag !== undefined && remoteTag !== undefined && localTag !== remoteTag) {
    return { blocked: `tag ${tag} is not on the same commit here and on origin` };
  }

  const tagged = localTag ?? remoteTag;

  if (tagged === undefined) {
    return onNpm === true
      ? { blocked: `${version} is on npm but tag ${tag} does not exist: tag its commit, or change the version` }
      : { steps: isNpmPackage ? ["tag", "publish", "push-tag"] : ["tag", "push-tag"] };
  }

  const isReleased = isNpmPackage ? onNpm === true : remoteTag !== undefined;

  if (tagged !== head) {
    if (!isReleased) {
      return { blocked: `tag ${tag} is on another commit (${tagged.slice(0, 7)}): delete it, or change the version` };
    }

    if (changedSinceTag) {
      return { blocked: `the code changed since ${tag}: change the version` };
    }
  }

  const steps: ReleaseStep[] = [];

  if (onNpm === false) {
    steps.push("publish");
  }

  if (remoteTag === undefined) {
    steps.push("push-tag");
  }

  return { steps };
}
