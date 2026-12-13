import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cwdSlug, readSubagentRuns, slugifyCwd } from '../../server/activity/subagents.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('subagents', () => {
  it('slugifies checkout paths replacing every non-alphanumeric character with a hyphen', async () => {
    expect(slugifyCwd('/private/tmp/x')).toBe('-private-tmp-x');
    expect(slugifyCwd('/Users/example/my_repo.v1')).toBe('-Users-example-my-repo-v1');

    const base = await makeTempDir('ai-orch-slug-');
    const target = path.join(base, 'real_dir');
    const link = path.join(base, 'sym-link');
    await fs.mkdir(target);
    await fs.symlink(target, link);

    const realTarget = await fs.realpath(target);
    expect(await cwdSlug(link)).toBe(slugifyCwd(realTarget));
  });

  it('reads subagent meta files and joins requestedEffort from agent-limits.log on toolUseId', async () => {
    const root = await makeTempDir('ai-orch-subagents-');
    const checkout = path.join(root, 'repo');
    const projectsRoot = path.join(root, 'projects');
    const stateRoot = path.join(root, 'state');
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(stateRoot, { recursive: true });

    const acpSessionId = '9f983e0c-184c-490f-9630-0d5ddcac759b';
    const slug = await cwdSlug(checkout);
    const subagentsDir = path.join(projectsRoot, slug, acpSessionId, 'subagents');
    await fs.mkdir(subagentsDir, { recursive: true });

    await fs.writeFile(
      path.join(subagentsDir, 'agent-ad0b1226c91034235.meta.json'),
      JSON.stringify({
        agentType: 'ai-orchestrator:implementer',
        isBuiltIn: false,
        description: 'Implementer OK check',
        toolUseId: 'toolu_01BESwrpdCwCVknSoEYHCXsd',
        spawnDepth: 1,
        requestShape: 'foreground',
        requestNonInteractive: true,
        model: 'claude-haiku-5-5',
        modelNotNamed: true,
        effort: 'low',
        pickedEffortModel: 'claude-haiku-5-5',
        finished: true,
      }),
      'utf8',
    );

    await fs.writeFile(
      path.join(subagentsDir, 'agent-b999.meta.json'),
      JSON.stringify({
        agentType: 'Explore',
        toolUseId: 'toolu_explore_1',
        model: 'claude-sonnet-5-5',
        effort: 'high',
      }),
      'utf8',
    );

    await fs.writeFile(
      path.join(stateRoot, 'agent-limits.log'),
      [
        `2026-11-26T13:13:06Z\t${acpSessionId}\ttoolu_01BESwrpdCwCVknSoEYHCXsd\thigh\tlow`,
        `2026-11-26T13:13:09Z\t${acpSessionId}\ttoolu_other\t-\tlow`,
      ].join('\n') + '\n',
      'utf8',
    );

    const runs = await readSubagentRuns({
      checkoutPath: checkout,
      acpSessionId,
      projectsRoot,
      stateRoot,
    });

    expect(runs).toHaveLength(2);
    const implRun = runs.find((run) => run.id === 'toolu_01BESwrpdCwCVknSoEYHCXsd');
    expect(implRun).toEqual({
      id: 'toolu_01BESwrpdCwCVknSoEYHCXsd',
      type: 'ai-orchestrator:implementer',
      model: 'claude-haiku-5-5',
      effort: 'low',
      requestedEffort: 'high',
      startedAt: '2026-11-26T13:13:06Z',
    });

    const exploreRun = runs.find((run) => run.id === 'toolu_explore_1');
    expect(exploreRun).toMatchObject({
      id: 'toolu_explore_1',
      type: 'Explore',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      requestedEffort: null,
    });
  });

  it('treats dash requested effort in agent-limits.log as null and ignores corrupt or missing files', async () => {
    const root = await makeTempDir('ai-orch-subagents-edge-');
    const checkout = path.join(root, 'repo');
    const projectsRoot = path.join(root, 'projects');
    const stateRoot = path.join(root, 'state');
    await fs.mkdir(checkout, { recursive: true });
    await fs.mkdir(stateRoot, { recursive: true });

    expect(
      await readSubagentRuns({
        checkoutPath: checkout,
        acpSessionId: null,
        projectsRoot,
        stateRoot,
      }),
    ).toEqual([]);

    const acpSessionId = 'sess-edge-1';
    const slug = await cwdSlug(checkout);
    const subagentsDir = path.join(projectsRoot, slug, acpSessionId, 'subagents');
    await fs.mkdir(subagentsDir, { recursive: true });

    await fs.writeFile(path.join(subagentsDir, 'agent-broken.meta.json'), '{truncated', 'utf8');
    await fs.writeFile(
      path.join(subagentsDir, 'agent-a1.meta.json'),
      JSON.stringify({
        agentType: 'ai-orchestrator:implementer',
        toolUseId: 'toolu_dash',
        model: 'claude-haiku-5-5',
        effort: 'low',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(stateRoot, 'agent-limits.log'),
      `2026-11-26T13:20:00Z\t${acpSessionId}\ttoolu_dash\t-\tlow\n`,
      'utf8',
    );

    const runs = await readSubagentRuns({
      checkoutPath: checkout,
      acpSessionId,
      projectsRoot,
      stateRoot,
    });

    expect(runs).toEqual([
      {
        id: 'toolu_dash',
        type: 'ai-orchestrator:implementer',
        model: 'claude-haiku-5-5',
        effort: 'low',
        requestedEffort: null,
        startedAt: '2026-11-26T13:20:00Z',
      },
    ]);
  });
});
