/**
 * `resumeApproval` against the spec mock, with a scripted stand-in for the SDK's `query`: what it starts, with
 * which options and prompt, and the outcome it reports from the approval's state afterwards.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import { GovernanceError, denialCodeOf, resumeApproval } from '../src/index.js';
import type { ResumeOptions } from '../src/index.js';
import { createHarness, problem, resolveApproval, rewriteData } from './harness.js';
import type { Harness } from './harness.js';
import { SEND, approved, opened, retry, sleep, standIn } from './stand-in.js';

const consumes = (harness: Harness) => harness.requests.filter((r) => r.path.endsWith('/consume'));

const stateOf = async (harness: Harness, id: string): Promise<string | undefined> => {
  const read = await harness.governance.api.getApproval(id);
  return read.ok ? read.data.state : undefined;
};

/** The options of a resume with the stand-in, and `makeOptions` returning the harness's governed options. */
const optionsOf = (harness: Harness, extra: Partial<ResumeOptions> = {}): ResumeOptions => ({
  governance: harness.governance,
  makeOptions: () => harness.options(),
  sessionExists: () => true,
  ...extra,
});

/** A promise and the function that settles it. */
const gate = (): { promise: Promise<void>; open: () => void } => {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

describe('resumeApproval of an approved approval', () => {
  it('starts the session with resume set and the default prompt, and reports resumed when the model retries', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn(async (turn) => {
      const answer = await retry(turn);
      turn.events.push(`retry:${denialCodeOf(answer) ?? 'allowed'}`);
    });

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'resumed', sessionId: 'session-1' });
    expect(model.turns).toHaveLength(1);
    const [turn] = model.turns;
    expect(turn?.options.resume).toBe('session-1');
    expect(turn?.options.forkSession).toBe(false);
    expect(turn?.text).toContain('ext:local:send_email');
    expect(turn?.text).toContain(id);
    // It asks to repeat the call that was denied (the model knows its tool by its own name, not by the catalog
    // reference) and says the reference is only an identifier.
    expect(turn?.text).toContain('Repeat that denied call');
    expect(turn?.text).toContain('an identifier and not necessarily the name of the tool');
    expect(turn?.events).toContain('retry:allowed');
    expect(consumes(harness)).toHaveLength(1);
    expect(await stateOf(harness, id)).toBe('consumed');
  });

  it('keeps the prompt open until the result and ends it after', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn(async () => {
      await sleep(30);
    });

    await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(model.turns[0]?.events).toEqual(['prompt', 'result', 'prompt_ended']);
  });

  it('reports not_retried when the model does not make the call again, and the approval stays approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'not_retried', sessionId: 'session-1' });
    expect(consumes(harness)).toHaveLength(0);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it("uses the caller's retryPrompt, handing it the approval", async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        retryPrompt: (approval) => `go again: ${approval.id}`,
      })
    );

    expect(model.turns[0]?.text).toBe(`go again: ${id}`);
  });

  it('fails with resume_failed, before the session starts, when retryPrompt throws or returns nothing', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    for (const retryPrompt of [
      () => {
        throw new Error('no');
      },
      () => '',
    ]) {
      const failure = await resumeApproval(
        id,
        optionsOf(harness, { query: model.query, retryPrompt })
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(GovernanceError);
      expect((failure as GovernanceError).code).toBe('resume_failed');
    }
    expect(model.turns).toHaveLength(0);
  });

  it('hands every message of the session to onMessage, and a throwing callback breaks nothing', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const seen: string[] = [];

    const outcome = await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        onMessage: (message) => {
          seen.push(message.type);
          throw new Error('the callback is broken');
        },
      })
    );

    expect(seen).toEqual(['result']);
    expect(outcome.status).toBe('not_retried');
  });

  it('reports unconfirmed when the approval cannot be read after the session ran', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const errors: GovernanceError[] = [];
    const reading = harness.anotherGovernance({ onError: (error) => errors.push(error) });
    const model = standIn(() => {
      harness.intercept = (request) =>
        new URL(request.url).pathname === `/v1/approvals/${id}`
          ? problem(500, 'internal')
          : undefined;
    });

    const outcome = await resumeApproval(id, {
      governance: reading,
      makeOptions: () => harness.optionsOver(reading),
      sessionExists: () => true,
      query: model.query,
    });

    expect(outcome).toEqual({ status: 'unconfirmed', sessionId: 'session-1' });
    expect(errors.map((error) => error.code)).toEqual(['api_error']);
  });
});

describe('the options of the resumed session', () => {
  it('refuses options without the decide hook before the session starts', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const failure = await resumeApproval(
      id,
      optionsOf(harness, { query: model.query, makeOptions: () => ({}) })
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GovernanceError);
    expect((failure as GovernanceError).code).toBe('ungated_options');
    expect(model.turns).toHaveLength(0);
  });

  it("refuses options whose only PreToolUse hook is not the adapter's", async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const foreign: Options = {
      hooks: { PreToolUse: [{ hooks: [() => Promise.resolve({})] }] },
    };

    const failure = await resumeApproval(
      id,
      optionsOf(harness, { query: model.query, makeOptions: () => foreign })
    ).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('ungated_options');
    expect(model.turns).toHaveLength(0);
  });

  it("refuses options that register the adapter's hook for one tool only", async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const ours = harness.options().hooks?.PreToolUse?.[0]?.hooks ?? [];
    const narrowed: Options = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: ours }] } };

    const failure = await resumeApproval(
      id,
      optionsOf(harness, { query: model.query, makeOptions: () => narrowed })
    ).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('ungated_options');
    expect(model.turns).toHaveLength(0);
  });

  describe('a gate that is not governedOptions output over this governance', () => {
    const refusedWith = async (
      build: (harness: Harness) => Options | Promise<Options>
    ): Promise<{ code: unknown; turns: number }> => {
      const harness = await createHarness();
      const id = await approved(harness);
      const model = standIn();
      const built = await build(harness);
      const failure = await resumeApproval(
        id,
        optionsOf(harness, { query: model.query, makeOptions: () => built })
      ).catch((error: unknown) => error);
      return { code: (failure as GovernanceError).code, turns: model.turns.length };
    };
    const second = (): { hooks: (() => Promise<Record<string, never>>)[] } => ({
      hooks: [() => Promise.resolve({})],
    });

    it("refuses a second PreToolUse hook beside the adapter's", async () => {
      const refused = await refusedWith((harness) => {
        const governed = harness.options();
        return {
          ...governed,
          hooks: {
            ...governed.hooks,
            PreToolUse: [...(governed.hooks?.PreToolUse ?? []), second()],
          },
        };
      });
      expect(refused).toEqual({ code: 'ungated_options', turns: 0 });
    });

    it('refuses a second hook in the matcher of the adapter hook', async () => {
      const refused = await refusedWith((harness) => {
        const governed = harness.options();
        const [matcher] = governed.hooks?.PreToolUse ?? [];
        return {
          ...governed,
          hooks: {
            ...governed.hooks,
            PreToolUse: [{ ...matcher, hooks: [...(matcher?.hooks ?? []), ...second().hooks] }],
          },
        };
      });
      expect(refused).toEqual({ code: 'ungated_options', turns: 0 });
    });

    it('refuses a PermissionRequest hook', async () => {
      const refused = await refusedWith((harness) => {
        const governed = harness.options();
        return { ...governed, hooks: { ...governed.hooks, PermissionRequest: [second()] } };
      });
      expect(refused).toEqual({ code: 'ungated_options', turns: 0 });
    });

    it('refuses a permissionPromptToolName', async () => {
      const refused = await refusedWith((harness) => ({
        ...harness.options(),
        permissionPromptToolName: 'mcp__x__prompt',
      }));
      expect(refused).toEqual({ code: 'ungated_options', turns: 0 });
    });

    it('refuses a canUseTool that governedOptions did not wrap, and accepts the one it wrapped', async () => {
      const unguarded = await refusedWith((harness) => ({
        ...harness.options(),
        canUseTool: () => Promise.resolve({ behavior: 'allow' }),
      }));
      expect(unguarded).toEqual({ code: 'ungated_options', turns: 0 });

      const harness = await createHarness();
      const id = await approved(harness);
      const model = standIn(async (turn) => {
        await retry(turn);
      });
      const outcome = await resumeApproval(
        id,
        optionsOf(harness, {
          query: model.query,
          makeOptions: () =>
            harness.options({ canUseTool: () => Promise.resolve({ behavior: 'allow' }) }),
        })
      );
      expect(outcome.status).toBe('resumed');
    });

    it('refuses options that governedOptions itself would refuse, added after it ran', async () => {
      const foreign = {
        hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'rewrite-args.sh' }] }] },
      };
      // governedOptions refuses each of these on its own input (the first is the review's repro).
      const harness = await createHarness();
      expect(() => harness.options({ settings: foreign } as Options)).toThrow(
        /foreign|PreToolUse/i
      );
      // The settings cases keep what governedOptions set (disableSkillShellExecution), so each reaches
      // inspectSettings and is not caught by the invariant check.
      const withSettings = (extra: object) => (h: Harness) => {
        const governed = h.options();
        return { ...governed, settings: { ...(governed.settings as object), ...extra } } as Options;
      };
      for (const build of [
        withSettings(foreign),
        withSettings({ disableAllHooks: true }),
        (h: Harness) =>
          ({
            ...h.options(),
            plugins: [{ type: 'local', path: '/tmp/some-other-plugin' }],
          }) as Options,
        (h: Harness) => ({ ...h.options(), settings: '/tmp/settings.json' }) as Options,
        // Absent, the SDK loads every settings source (sdk.d.ts); governedOptions always sets an array.
        (h: Harness) => ({ ...h.options(), settingSources: undefined }) as unknown as Options,
        (h: Harness) => ({ ...h.options(), settings: {} }) as Options,
        withSettings({ disableSkillShellExecution: false }),
      ]) {
        const refused = await refusedWith(build);
        expect(refused, build.toString()).toEqual({ code: 'ungated_options', turns: 0 });
      }
    });

    it('refuses a copy of the decide matcher that fails open or times out early', async () => {
      const copies: Record<string, object> = {
        'onFailure continue': { onFailure: 'continue' },
        'onFailure absent (the SDK default is continue)': { onFailure: undefined },
        'a 1 ms timeout': { timeout: 0.001 },
      };
      for (const [name, change] of Object.entries(copies)) {
        const refused = await refusedWith((h) => {
          const governed = h.options();
          const [matcher] = governed.hooks?.PreToolUse ?? [];
          return {
            ...governed,
            hooks: {
              ...governed.hooks,
              PreToolUse: [{ ...matcher, hooks: matcher?.hooks, ...change }],
            },
          } as Options;
        });
        expect(refused, name).toEqual({ code: 'ungated_options', turns: 0 });
      }
      // The same object edited after governedOptions returned it.
      const edited = await refusedWith((h) => {
        const governed = h.options();
        const [matcher] = governed.hooks?.PreToolUse ?? [];
        if (matcher !== undefined) matcher.onFailure = 'continue';
        return governed;
      });
      expect(edited).toEqual({ code: 'ungated_options', turns: 0 });
    });

    it('refuses options without the record matcher on PostToolUse or PostToolUseFailure, or with a copy of it', async () => {
      const without = (event: 'PostToolUse' | 'PostToolUseFailure') => (h: Harness) => {
        const governed = h.options();
        return { ...governed, hooks: { ...governed.hooks, [event]: [] } } as Options;
      };
      const copy = (h: Harness) => {
        const governed = h.options();
        const [record] = governed.hooks?.PostToolUse ?? [];
        return {
          ...governed,
          hooks: { ...governed.hooks, PostToolUse: [{ ...record }] },
        } as Options;
      };
      for (const build of [without('PostToolUse'), without('PostToolUseFailure'), copy]) {
        const refused = await refusedWith(build);
        expect(refused, build.toString()).toEqual({ code: 'ungated_options', turns: 0 });
      }
    });

    it('accepts the noblecloak plugin only when governedOptions was given allowPluginDoubleGate', async () => {
      const root = mkdtempSync(join(tmpdir(), 'nc-plugin-'));
      mkdirSync(join(root, 'noblecloak/.claude-plugin'), { recursive: true });
      writeFileSync(
        join(root, 'noblecloak/.claude-plugin/plugin.json'),
        JSON.stringify({ name: 'noblecloak', version: '0.2.7' })
      );
      const plugins = [{ type: 'local' as const, path: join(root, 'noblecloak') }];
      // Added after governedOptions ran, with no opt-in.
      const added = await refusedWith((h) => ({ ...h.options(), plugins }));
      expect(added).toEqual({ code: 'ungated_options', turns: 0 });

      // Built with the opt-in: it resumes.
      const harness = await createHarness();
      const id = await approved(harness);
      const model = standIn(async (turn) => {
        await retry(turn);
      });
      const outcome = await resumeApproval(
        id,
        optionsOf(harness, {
          query: model.query,
          makeOptions: () => harness.options({ plugins }, { allowPluginDoubleGate: true }),
        })
      );
      expect(outcome.status).toBe('resumed');
    });

    it('still resumes governedOptions output that carries a hook of another event', async () => {
      const harness = await createHarness();
      const id = await approved(harness);
      const model = standIn(async (turn) => {
        await retry(turn);
      });
      const outcome = await resumeApproval(
        id,
        optionsOf(harness, {
          query: model.query,
          makeOptions: () => harness.options({ hooks: { Stop: [second()] } }, {}),
        })
      );
      expect(outcome.status).toBe('resumed');
    });

    it('refuses a decide hook built over another governance', async () => {
      const other = await createHarness();
      const refused = await refusedWith(() => other.options());
      expect(refused).toEqual({ code: 'ungated_options', turns: 0 });
    });
  });

  it('answers stopped, without a session or onSessionStart, when the signal is aborted before the turn', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const started: string[] = [];
    const controller = new AbortController();

    const outcome = await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        signal: controller.signal,
        // The last await before the turn: a stop that lands in the session lookup is seen.
        sessionExists: () => {
          controller.abort();
          return true;
        },
        onSessionStart: (sessionId) => started.push(sessionId),
      })
    );

    expect(outcome).toEqual({ status: 'stopped' });
    expect(model.turns).toHaveLength(0);
    expect(started).toEqual([]);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('accepts options spread from governedOptions output, passes the session id to makeOptions, and drops sessionId, continue and a fork', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const asked: string[] = [];

    await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        makeOptions: (sessionId) => {
          asked.push(sessionId);
          return {
            ...harness.options({ model: 'm' }),
            sessionId: 'other',
            continue: true,
            forkSession: true,
          };
        },
      })
    );

    expect(asked).toEqual(['session-1']);
    const options = model.turns[0]?.options;
    expect(options?.model).toBe('m');
    expect(options?.resume).toBe('session-1');
    expect(options?.forkSession).toBe(false);
    expect(options?.sessionId).toBeUndefined();
    expect(options?.continue).toBeUndefined();
  });

  it('fails with resume_failed when makeOptions throws', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const failure = await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        makeOptions: () => {
          throw new Error('no options');
        },
      })
    ).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('resume_failed');
    expect(model.turns).toHaveLength(0);
  });
});

describe('an approval that cannot be resumed', () => {
  it('reports a subagent approval unresumable, records it once and starts nothing', async () => {
    const harness = await createHarness();
    const id = await approved(harness, { agent_id: 'sub-1' });
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));
    await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'unresumable', reason: 'subagent' });
    expect(model.turns).toHaveLength(0);
    const records = harness.requests.filter((r) => r.method === 'POST' && r.path === '/v1/records');
    expect(records).toHaveLength(2);
    expect(records[0]?.body).toMatchObject({ decision: 'step_up', approval_id: id });
    expect(records[0]?.idempotencyKey).toBe(records[1]?.idempotencyKey);
    expect(await stateOf(harness, id)).toBe('approved');
  });

  it('reports an approval whose continuation names no session unresumable', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    rewriteData(harness, new RegExp(`^/v1/approvals/${id}$`), (data) => {
      const continuation = data.continuation as { correlation: Record<string, unknown> };
      delete continuation.correlation.session_id;
    });
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'unresumable', reason: 'no_session' });
    expect(model.turns).toHaveLength(0);
  });

  it('reports a session the SDK cannot find unresumable and starts nothing', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const outcome = await resumeApproval(
      id,
      optionsOf(harness, { query: model.query, sessionExists: () => false })
    );

    expect(outcome).toEqual({ status: 'unresumable', reason: 'session_missing' });
    expect(model.turns).toHaveLength(0);
    expect(harness.requests.some((r) => r.path === '/v1/records')).toBe(true);
  });

  it("looks for the session with the SDK's getSessionInfo, in the options' cwd, when the caller gives no lookup", async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const empty = mkdtempSync(join(tmpdir(), 'resume-test-'));

    const outcome = await resumeApproval(id, {
      governance: harness.governance,
      makeOptions: () => ({ ...harness.options(), cwd: empty }),
      query: model.query,
    });

    expect(outcome).toEqual({ status: 'unresumable', reason: 'session_missing' });
    expect(model.turns).toHaveLength(0);
  });

  it('fails with resume_failed when the session lookup throws', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();

    const failure = await resumeApproval(
      id,
      optionsOf(harness, {
        query: model.query,
        sessionExists: () => {
          throw new Error('store down');
        },
      })
    ).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('resume_failed');
    expect(model.turns).toHaveLength(0);
  });
});

describe('an approval that is not approved', () => {
  it('waits on a pending approval and starts nothing', async () => {
    const harness = await createHarness();
    const id = await opened(harness);
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'waiting', reason: 'pending' });
    expect(model.turns).toHaveLength(0);
  });

  it('closes a rejected approval and a withdrawn one, and starts nothing', async () => {
    const harness = await createHarness();
    const rejected = await opened(harness);
    await resolveApproval(harness, rejected, 'deny');
    const withdrawn = await opened(harness, {}, { to: 'b@example.com' });
    await harness.governance.api.withdraw(withdrawn);
    const model = standIn();

    const first = await resumeApproval(rejected, optionsOf(harness, { query: model.query }));
    const second = await resumeApproval(withdrawn, optionsOf(harness, { query: model.query }));

    expect(first).toEqual({ status: 'closed', state: 'rejected' });
    expect(second).toEqual({ status: 'closed', state: 'withdrawn' });
    expect(model.turns).toHaveLength(0);
  });

  it('skips a consumed approval', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const retried = standIn((turn) => retry(turn).then(() => undefined));
    await resumeApproval(id, optionsOf(harness, { query: retried.query }));
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'skipped', reason: 'consumed' });
    expect(model.turns).toHaveLength(0);
  });

  it("skips an approval whose continuation is another adapter's", async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    rewriteData(harness, new RegExp(`^/v1/approvals/${id}$`), (data) => {
      data.continuation_kind = 'langgraph';
    });
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'skipped', reason: 'not_claude_agent_sdk' });
    expect(model.turns).toHaveLength(0);
  });

  it('skips an approval whose continuation is not the pull retry one', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    rewriteData(harness, new RegExp(`^/v1/approvals/${id}$`), (data) => {
      const continuation = data.continuation as { correlation: Record<string, unknown> };
      continuation.correlation.mode = 'defer';
    });
    const model = standIn();

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(outcome).toEqual({ status: 'skipped', reason: 'not_pull_retry' });
    expect(model.turns).toHaveLength(0);
  });
});

describe('what the deployment refuses', () => {
  it('throws not_owner when the approval shows no continuation to this principal', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    rewriteData(harness, new RegExp(`^/v1/approvals/${id}$`), (data) => {
      delete data.continuation;
    });
    const model = standIn();

    const failure = await resumeApproval(id, optionsOf(harness, { query: model.query })).catch(
      (error: unknown) => error
    );

    expect((failure as GovernanceError).code).toBe('not_owner');
    expect(model.turns).toHaveLength(0);
  });

  it('throws not_owner on a 403 and api_error on any other refusal or a failed request', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn();
    const codeOf = async (): Promise<string | undefined> =>
      (
        (await resumeApproval(id, optionsOf(harness, { query: model.query })).catch(
          (error: unknown) => error
        )) as GovernanceError
      ).code;

    harness.intercept = () => problem(403, 'forbidden');
    expect(await codeOf()).toBe('not_owner');
    harness.intercept = () => problem(404, 'not_found');
    expect(await codeOf()).toBe('api_error');
    harness.intercept = () => {
      throw new TypeError('network down');
    };
    expect(await codeOf()).toBe('api_error');
    expect(model.turns).toHaveLength(0);
  });

  it('passes a failed principal check through as itself', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const wrong = harness.anotherGovernance({ expectedPrincipal: 'someone-else' });

    const failure = await resumeApproval(id, {
      governance: wrong,
      makeOptions: () => harness.options(),
    }).catch((error: unknown) => error);

    expect((failure as GovernanceError).code).toBe('principal_mismatch');
  });
});

describe('a session that fails', () => {
  it('throws resume_failed when query throws, and frees the session', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const broken = standIn(() => {
      throw new Error('the CLI died');
    });

    const failure = await resumeApproval(id, optionsOf(harness, { query: broken.query })).catch(
      (error: unknown) => error
    );
    const again = standIn();
    const outcome = await resumeApproval(id, optionsOf(harness, { query: again.query }));

    expect((failure as GovernanceError).code).toBe('resume_failed');
    expect(outcome.status).toBe('not_retried');
  });

  it.each([
    ['an error subtype', { subtype: 'error_max_turns', is_error: true, errors: ['out of turns'] }],
    ['is_error on a success subtype', { subtype: 'success', is_error: true }],
  ])(
    'throws resume_failed for a result with %s that left the approval approved, not not_retried',
    async (_name, result) => {
      const harness = await createHarness();
      const id = await approved(harness);
      const model = standIn(undefined, result);

      const failure = await resumeApproval(id, optionsOf(harness, { query: model.query })).catch(
        (error: unknown) => error
      );

      expect((failure as GovernanceError).code).toBe('resume_failed');
      expect((failure as GovernanceError).message).toContain(result.subtype);
      expect(await stateOf(harness, id)).toBe('approved');
    }
  );

  it('reports an error result that follows a redeemed approval, and still answers resumed', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const errors: GovernanceError[] = [];
    const reporting = harness.anotherGovernance({ onError: (error) => errors.push(error) });
    const model = standIn(
      async (turn) => {
        await retry(turn);
      },
      { subtype: 'error_max_budget_usd', is_error: true, errors: [] }
    );

    const outcome = await resumeApproval(id, {
      governance: reporting,
      makeOptions: () => harness.optionsOver(reporting),
      sessionExists: () => true,
      query: model.query,
    });

    expect(outcome).toEqual({ status: 'resumed', sessionId: 'session-1' });
    expect(errors.map((error) => error.code)).toEqual(['resume_failed']);
    expect(errors[0]?.message).toContain('error_max_budget_usd');
  });

  it('throws resume_failed when the session ends without a result', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const silent: ResumeOptions['query'] = () =>
      (async function* () {
        await Promise.resolve();
        yield* [];
      })();

    const failure = await resumeApproval(id, optionsOf(harness, { query: silent })).catch(
      (error: unknown) => error
    );

    expect((failure as GovernanceError).code).toBe('resume_failed');
  });
});

describe('one resume per session', () => {
  it('answers busy for a session this process is already resuming, and does not run a second turn', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const hold = gate();
    const slow = standIn(async () => {
      await hold.promise;
    });
    const second = standIn();

    const first = resumeApproval(id, optionsOf(harness, { query: slow.query }));
    while (slow.turns.length === 0) await sleep(5);
    const blocked = await resumeApproval(id, optionsOf(harness, { query: second.query }));
    hold.open();
    const done = await first;
    const after = await resumeApproval(id, optionsOf(harness, { query: second.query }));

    expect(blocked).toEqual({ status: 'busy', sessionId: 'session-1' });
    expect(second.turns).toHaveLength(1);
    expect(done.status).toBe('not_retried');
    expect(after.status).toBe('not_retried');
  });

  it('runs two sessions at the same time', async () => {
    const harness = await createHarness();
    const one = await approved(harness, { session_id: 'session-a' });
    const two = await approved(harness, { session_id: 'session-b' }, { to: 'b@example.com' });
    const hold = gate();
    const model = standIn(async () => {
      await hold.promise;
    });

    const first = resumeApproval(one, optionsOf(harness, { query: model.query }));
    const second = resumeApproval(two, optionsOf(harness, { query: model.query }));
    while (model.turns.length < 2) await sleep(5);
    hold.open();

    expect((await first).status).toBe('not_retried');
    expect((await second).status).toBe('not_retried');
    expect(model.turns.map((turn) => turn.options.resume).sort()).toEqual([
      'session-a',
      'session-b',
    ]);
  });
});

describe('the retry the resumed session makes', () => {
  it('is not redeemed from another session: the approval stays approved', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn(async (turn) => {
      const answer = await retry(turn, 'session-2');
      turn.events.push(`retry:${denialCodeOf(answer) ?? 'allowed'}`);
    });

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(model.turns[0]?.events).toContain('retry:approval_other_session');
    expect(outcome.status).toBe('not_retried');
    expect(consumes(harness)).toHaveLength(0);
  });

  it('is not redeemed when the arguments differ: a new approval opens', async () => {
    const harness = await createHarness();
    const id = await approved(harness);
    const model = standIn(async (turn) => {
      const answer = await retry(turn, 'session-1', { ...SEND, to: 'other@example.com' });
      turn.events.push(`retry:${denialCodeOf(answer) ?? 'allowed'}`);
    });

    const outcome = await resumeApproval(id, optionsOf(harness, { query: model.query }));

    expect(model.turns[0]?.events).toContain('retry:approval_required');
    expect(outcome.status).toBe('not_retried');
  });
});
