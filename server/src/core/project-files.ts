import path from 'path';
import type { Config } from '../types.js';

/** Folder for files kept by tasks that belong to no project. */
const SHARED = 'shared';

/**
 * Where a task puts files that must outlive it: `<paths.projects>/<project-id>/`, or
 * `<paths.projects>/shared/` without a project. Keyed by id, not name, so renaming a
 * project never breaks a cron line. Nothing in the server deletes these folders.
 */
export function projectFilesDir(config: Config, projectId?: string): string {
  const own = !!projectId && /^[\w-]{1,128}$/.test(projectId) && projectId !== 'sessions';
  return path.join(config.paths.projects, own ? projectId : SHARED);
}
