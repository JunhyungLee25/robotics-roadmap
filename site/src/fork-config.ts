// Fork-only configuration kept separate from upstream's src/config.ts to prevent merge conflicts.

export const FORK_CONFIG = {
  // GitHub progress-data branch sync (no external backend; PAT stays in browser localStorage only)
  sync: {
    owner: 'JunhyungLee25',
    repo: 'robotics-roadmap',
    branch: 'progress-data',
    path: 'state.json',
    forkUrl: 'https://github.com/JunhyungLee25/robotics-roadmap',
    stateKey: 'pafs.sync-state.v1',
    configKey: 'pafs.sync-config.v1',
    dirtyKey: 'pafs.sync-dirty.v1',
    srsIntervals: [1, 3, 7, 14, 30] as readonly number[],
  },
} as const
