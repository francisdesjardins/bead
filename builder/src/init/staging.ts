// ── Staging ───────────────────────────────────────────────────────────────────

// Where init stages what it writes, all or nothing (decision 0058): `.beadc/init-<pid>-<time>/`,
// inside the project, since the image's `/tmp` is another file system, which `rename(2)` refuses.
// A run that ended before it removed its own leaves it; the next init sweeps it, as a work area is
// swept, and `beadc clean` alike. This module touches nothing but the file system, so `clean` loads
// it without the targets.

// dependencies

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { BEADC_FOLDER } from '../config.ts';

// constants

/** The prefix of a staging folder of init's, under `.beadc/`. */
export const STAGING_PREFIX = 'init-';

// a staging folder's name: its run's process, then when it began
const STAGING = /^init-(\d+)-\d+$/u;

// helpers

// whether `pid` names a running process: a signal 0 delivered, or refused for want of the right
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
};

// definition

/** The staging folder of this run, under `folder`'s `.beadc/`. */
export const stagingOf = (folder: string): string => {
  return join(
    folder,
    BEADC_FOLDER,
    `${STAGING_PREFIX}${String(process.pid)}-${String(Date.now())}`
  );
};

/**
 * Takes out each staging folder of init's under `folder`'s `.beadc/` whose run is gone; gives each
 * one taken out, from `folder`, with slashes.
 */
export const sweepStaging = (folder: string): string[] => {
  const beadc = join(folder, BEADC_FOLDER);

  if (!existsSync(beadc)) {
    return [];
  }

  return readdirSync(beadc).flatMap((name) => {
    const pid = STAGING.exec(name)?.[1];

    if (pid === undefined || isRunning(Number(pid))) {
      return [];
    }

    rmSync(join(beadc, name), { recursive: true, force: true });

    return [`${BEADC_FOLDER}/${name}`];
  });
};
