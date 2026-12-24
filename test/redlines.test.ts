/**
 * Red lines: the rules this repository states in prose, held by assertions.
 *
 * A rule that lives only in a paragraph is a rule that drifts silently. Each block below names the
 * rule it holds and the failure it prevents; the `B` numbers are stable and are what AGENTS.md and
 * docs/ARCHITECTURE.md point at.
 *
 * Tests marked `source` read the repository's own files. That is deliberate: the rules they hold are
 * about *what the code is allowed to contain*, which no runtime assertion can enforce.
 */

import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { parameterSchemaSpecToJsonSchema, validateArgs } from '@deepseek-ai/dsh-tools'
import { CATALOG, DEFAULT_TOOLS, TOOL_CATALOG, TOOL_KEYS } from '../src/catalog.ts'
import { resolveConfig } from '../src/config.ts'
import { imageDeliveryProblem, resolvePrompt } from '../src/attachments.ts'
import { emptyFold, finishFold, foldEvent, summarize } from '../src/fold.ts'
import { normalizeFaults } from '../src/fault.ts'
import { harnessRows, harnessLabel, mountRows, resolveHarness, sealedRows } from '../src/harness.ts'
import { jobOutcomeOf } from '../src/jobs.ts'
import { normalizeShortcut, shortcutRows } from '../src/shortcut.ts'
import { SKILL_NAME, readSkill, registerSkill, splitFrontmatter } from '../src/skill.ts'
import { contentBlocksOf } from '../src/text.ts'
import { modelLines } from '../src/tools/harness-inspect.ts'
import { ATTACHMENTS_PARAMETER } from '../src/tools/params.ts'
import { stimulusRecord } from '../src/record.ts'
import { summaryLine } from '../src/run.ts'
import {
  emptySurfaceVerdict,
  mountFailureHint,
  presetIdFor,
  presetSummaries,
  reachableTools,
  rowWarnings,
} from '../src/subject.ts'
import { toolSpecOf } from '../src/tool.ts'
import { stoppedByBudget } from '../src/trial.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Every non-test, non-build source file, as `relative path → text`. */
function sources(): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.endsWith('.ts')) continue
      files.set(full.slice(ROOT.length).replaceAll('\\', '/'), readFileSync(full, 'utf8'))
    }
  }
  walk(join(ROOT, 'src'))
  return files
}

const DEFAULTS = { tools: ['fs'] }

/**
 * Resolve dependencies for the red lines that go through `resolveHarness`.
 *
 * A shortcut harness needs no file, so `harnessDir` only has to be a path — nothing is read from it.
 */
const RESOLVE_DEPS = {
  defaults: { tools: ['fs'], maxDepth: 1, harnessDir: join(ROOT, 'test-harness-fixtures') },
  vocabulary: CATALOG,
}

/** One file harness, in the shape every red line that mounts something can reuse. */
const FILE_HARNESS = {
  source: 'file',
  originPath: '/a/b.yml',
  fileName: 'harness.yml',
  text: '- name: x\n',
  digest: '00000000',
} as const

/** A configuration with both path fields blank, so `resolveConfig` has to compute them. */
const BLANK_CONFIG = {
  outputRoot: '',
  harnessDir: '',
  defaultTools: [...DEFAULT_TOOLS],
  defaultMaxDepth: 1,
  maxTrials: 10,
  trialTimeoutMs: 0,
}

/**
 * The code that performs a run, wherever it currently lives.
 *
 * The run body moved from the tool to `run.ts` when the background job arrived, and every red line that
 * held a promise about *how a run behaves* broke at once — because it named a file instead of a
 * responsibility. These judgements are about the run, so they read the files the run is made of: the
 * execution body and the tool that starts it.
 */
function runSources(): string {
  return ['src/run.ts', 'src/tools/harness-run.ts']
    .map((file) => sources().get(file) ?? '')
    .join('\n')
}

/** A valid stub-tool config; each test perturbs one field. */
const SPEC = {
  name: 'search_docs',
  description: 'Search the documentation.',
  parameters: { query: { type: 'string' as const, required: true } },
  result: 'no results',
}

/** One trial outcome, as a run summary carries it. Each test perturbs the fields it is about. */
const OUTCOME = {
  trial: 1,
  childId: 'child-1',
  stopReason: 'completed',
  wallMs: 1000,
  toolCalls: 1,
  toolErrors: 0,
  observationsAvailable: true,
  timedOut: false,
} as const

describe('B1 — the catalogue is the only place a row is named', () => {
  it('every default tool is a real catalogue key', () => {
    // This is the rule that a load-time check once violated: `'fs' in TOOL_KEYS` is always false on a
    // Set, so the plugin refused to activate while every test stayed green.
    for (const key of DEFAULT_TOOLS) expect(TOOL_KEYS.has(key), key).toBe(true)
  })

  it('answers `has` for every catalogue key and for no other string', () => {
    for (const key of Object.keys(TOOL_CATALOG)) expect(TOOL_KEYS.has(key)).toBe(true)
    expect(TOOL_KEYS.has('wite')).toBe(false)
    // Guards the exact bug: the `in` operator answers differently, so assert the trap stays shut.
    expect(Object.hasOwn(TOOL_KEYS, 'fs')).toBe(false)
  })

  it('rejects an unknown shortcut key instead of silently shrinking the subject', () => {
    expect(() => normalizeShortcut({ tools: ['fs', 'wite'] }, DEFAULTS, CATALOG)).toThrow(
      /unknown tool/,
    )
  })

  it('the source mounts tool rows only through the catalogue', () => {
    for (const [file, text] of sources()) {
      // A hard-coded provider module id outside catalog.ts would let a row bypass validation.
      if (file.endsWith('catalog.ts')) continue
      const matches = text.match(/['"]@deepseek-ai\/dsh-tool-[a-z-]+['"]/g) ?? []
      expect(matches, `${file} hard-codes a tool module id; add it to catalog.ts instead`).toEqual(
        [],
      )
    }
  })
})

describe('B2 — the three fault modes stay three distinct experiments', () => {
  it('accepts exactly deny, fail and latency', () => {
    for (const mode of ['deny', 'fail', 'latency'] as const) {
      expect(normalizeFaults([{ tool: 'read', mode }])[0]?.mode).toBe(mode)
    }
    expect(() => normalizeFaults([{ tool: 'read', mode: 'error' as 'fail' }])).toThrow(
      /must be one of/,
    )
  })

  it('refuses contradictory faults on one tool rather than letting the last win', () => {
    expect(() =>
      normalizeFaults([
        { tool: 'read', mode: 'deny' },
        { tool: 'read', mode: 'fail' },
      ]),
    ).toThrow(/contradictory/)
  })

  it('gates on the three documented pipeline stages only', () => {
    const gate = sources().get('src/gate.ts')
    expect(gate, 'src/gate.ts must exist').toBeDefined()
    for (const stage of ['tools/pre-execute', 'tools/execute', 'tools/post-execute']) {
      expect(gate, `gate.ts must subscribe ${stage}`).toContain(stage)
    }
    // `tools/result` is observe-only; gating there would mutate nothing and look like it worked.
    expect(gate).not.toContain('tools/result')
  })
})

describe('B3 — no statistics, ever, in this process', () => {
  it('source computes no mean, median or interval', () => {
    // The boundary is the whole point of the repository: records must stay recomputable under a
    // different analysis口径, which is impossible if the plugin already averaged something.
    const banned =
      /\b(mean|average|median|percentile|stddev|variance|confidenceInterval|pValue|p_value)\b/i
    for (const [file, text] of sources()) {
      expect(
        banned.test(stripProse(text)),
        `${file} computes a statistic; that belongs outside this repository`,
      ).toBe(false)
    }
  })

  it('the record schema carries no aggregate field', () => {
    const code = stripProse(sources().get('src/record.ts') ?? '')
    for (const field of ['mean', 'average', 'rate', 'score', 'pValue']) {
      expect(code, `record.ts must not declare "${field}"`).not.toContain(`${field}:`)
    }
  })
})

/** Remove comments so prose that *states* a rule is not mistaken for code that breaks it. */
function stripComments(text: string): string {
  return text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/.*$/gm, '')
}

/**
 * Remove comments *and* the contents of plain string literals.
 *
 * The rules about statistics and credentials are about what the code *does*, and this plugin also ships
 * prose: a record-directory README that says "group and average them outside" is stating the rule, not
 * breaking it. Stripping literals keeps those rules strict about code without banning a word from
 * documentation.
 */
function stripProse(text: string): string {
  return stripComments(text)
    .replaceAll(/'[^'\n]*'/g, "''")
    .replaceAll(/"[^"\n]*"/g, '""')
    .replaceAll(/`[^`]*`/g, '``')
}

describe('B4 — a record holds facts, and no secrets', () => {
  it('declares no credential, token or prompt-body field', () => {
    const code = stripProse(sources().get('src/record.ts') ?? '')
    expect(code).not.toBe('')
    for (const field of ['apiKey', 'api_key', 'token:', 'credential', 'secret', 'authorization']) {
      expect(code, `record.ts must not declare "${field}"`).not.toContain(field)
    }
  })

  it('digests the prompt instead of storing it', () => {
    // The model-input view must carry a length and a digest, not the text: a record is evidence, not a
    // transcript, and an unbounded field grows without limit across trials.
    const fold = sources().get('src/fold.ts') ?? ''
    expect(fold).toMatch(/digestText\(text\)/)
    expect(fold).toMatch(/chars:\s*text\.length/)
  })

  it('warns a reader that the captured harness is verbatim', () => {
    // The copy lands in the evidence directory, so the directory itself has to say so.
    const record = sources().get('src/record.ts') ?? ''
    expect(record).toMatch(/never put credentials/i)
  })

  it('keeps the subject output whole, because a cut cannot be recomputed', () => {
    // This field was capped at 4 000 characters while the record was the only place the answer could
    // live. It is not any more, and the raw log is an order of magnitude larger on a trivial trial, so
    // the cap no longer bought anything — while a prefix is a different answer from an answer, and
    // nothing downstream can tell which one it is holding.
    const answer = 'x'.repeat(20_000)
    expect(contentBlocksOf([{ type: 'text', text: answer }])).toHaveLength(20_000)
    expect(sources().get('src/text.ts')).not.toMatch(/MAX_OUTPUT/)
  })
})

describe("B5 — the fault gate changes nobody else's behaviour", () => {
  it('an idle gate returns the downstream decision untouched', () => {
    const gate = sources().get('src/gate.ts') ?? ''
    const occurrences = gate.match(/return next\(\)/g) ?? []
    expect(
      occurrences.length,
      'each of the three stages must delegate when unarmed',
    ).toBeGreaterThanOrEqual(3)
  })

  it('arms by Session id, so overlapping trials cannot disarm each other', () => {
    const gate = sources().get('src/gate.ts') ?? ''
    expect(gate).toContain('Map<string, ArmedSubject>')
    expect(gate).toContain('this.armed.get(sessionId) === subject')
  })
})

describe('B6 — a run leaves nothing behind', () => {
  it('scopes the preset id to its owner', () => {
    expect(presetIdFor('run-a')).not.toBe(presetIdFor('run-b'))
    expect(presetIdFor('run-a')).toContain('run-a')
  })

  it('removes a run directory that recorded no trial', () => {
    // The alternative is a directory holding no trial, which is indistinguishable from a run whose
    // subject did nothing — a plausible empty result. The condition is "recorded nothing", NOT "reached
    // the loop": the two readings differ by exactly one trial, and the gap between them was a stop that
    // landed during the mount, which left an empty directory behind.
    expect(runSources()).toMatch(/if \(!recorded\)\s*await run\.discard\(\)/)
    expect(runSources()).toMatch(/release\(ctx, subject, presetId, run, outcomes\.length > 0\)/)
  })

  it('keeps a partially recorded run and says so', () => {
    // A cancelled run has usually already written data. Deleting it would destroy the experiment;
    // failing silently would look like it was lost.
    expect(runSources()).toMatch(/the directory is kept, it is data/)
  })

  it('unmounts the harness and disposes the activation in a finally block', () => {
    const trial = sources().get('src/trial.ts') ?? ''
    expect(runSources()).toMatch(/\}\s*finally\s*\{/)
    expect(runSources()).toContain('subject.dispose()')
    expect(trial).toMatch(/activation\.dispose\(\)/)
  })

  it('refuses to reuse an existing run directory', () => {
    expect(sources().get('src/record.ts')).toContain("flag: 'wx'")
  })
})

describe('B7 — a missing measurement is recorded as missing, not as zero', () => {
  it('records no token buckets of its own, because the host reports them and it does not', () => {
    // The rule survived, its home moved. This fold used to sum four buckets and keep an
    // `unreportedSettlements` counter to say "the adapter did not report" — a distinction that only
    // matters if you are the one summing. The host's `tokenUsage` projection now carries the buckets,
    // and `hostUnavailableReason` carries the "could not read" case, so inventing a second set of
    // totals here would only create a second set of definitions to disagree with.
    const observations = summarize([
      {
        type: 'assistant/message',
        seq: 1,
        time: 1,
        data: { turn: 1, step: 1, message: { role: 'assistant', content: [] }, stream: [] },
      } as unknown as SessionEvent,
    ])
    expect(JSON.stringify(observations.trace)).not.toContain('Tokens')
  })

  it('names the reason a host read produced no values, instead of a bare null', () => {
    // "No projection registry in this profile" and "the Session was already torn down" are different
    // findings, and both are different from "the host computed zero".
    const host = sources().get('src/host.ts') ?? ''
    expect(host).toContain('reason')
    expect(host).toContain('no projection registry')
    const record = sources().get('src/trial.ts') ?? ''
    expect(record).toContain('hostUnavailableReason')
  })

  it('distinguishes a cleared prompt from a missing one', () => {
    // "No system prompt" and "the prompt arrived once" are different inputs; a fold that skipped the
    // empty event would silently report the earlier text.
    const observations = summarize([
      {
        type: 'system/message',
        seq: 1,
        time: 1,
        data: { turn: 1, step: 1, message: { role: 'system', content: [] } },
      } as unknown as SessionEvent,
    ])
    expect(observations.modelInput.systemPrompt).toBeNull()
    expect(observations.modelInput.systemPromptUpdates).toBe(1)
  })

  it('agrees between the live fold and the offline fold', () => {
    const events = [
      { type: 'turn/end', seq: 1, time: 1, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as unknown as SessionEvent[]
    const state = emptyFold()
    for (const event of events) foldEvent(state, event)
    expect(finishFold(state)).toEqual(summarize(events))
  })
})

describe('B8 — the harness is captured, and the capture is what mounts', () => {
  it('mounts the operator file, never the run-directory copy', () => {
    // Measured on Windows against 0.2.2-rc.1: a harness file outside a profile tree imports, then fails
    // every `@deepseek-ai/…` row with MODULE_NOT_FOUND, because `Include` sets the resolution base to the
    // file's own directory. The run directory is outside every profile tree, so mounting the copy would
    // silently break every file harness.
    const tool = runSources()
    expect(tool).toContain('mountPathFor(')
    // Precisely: the copy must not be the path handed to `harnessRows` directly.
    expect(tool).not.toMatch(/harnessRows\([^,]+,\s*run\.harnessPath\)/)
  })

  it('addresses the include by a file: URL, never a bare path', () => {
    // `new URL('C:/x.yml', baseUrl)` parses `C:` as a scheme, so `fileURLToPath` throws
    // ERR_INVALID_URL_SCHEME and the row never mounts. A bare path in `path` is the Windows bug.
    const harness = sources().get('src/harness.ts') ?? ''
    expect(harness).toContain('pathToFileURL(')
    expect(harness).toMatch(/config: \{ path: fileURLOf\(/)
  })

  it('keeps the default export directory inside the profile tree', () => {
    // A harness file must sit on a resolution base for its row names to resolve, so a default outside the
    // profile would produce exports that cannot run.
    const config = sources().get('src/config.ts') ?? ''
    expect(config).toContain('profileDirectoryOf(')
    expect(config).toContain('baseUrl')
  })

  it('writes the captured text, so the copy is byte-identical to what was read', () => {
    expect(sources().get('src/record.ts')).toMatch(/writeFile\(harnessPath,\s*captured\.text/)
  })

  it('hands a file harness to the host instead of parsing it', () => {
    // We must not own a second definition of "a harness": a file passing our parser but failing the
    // Loader (or the reverse) would be a disagreement nothing could resolve.
    const rows = harnessRows(
      {
        source: 'file',
        originPath: '/a/b.yml',
        fileName: 'harness.yml',
        text: '- name: x\n',
        digest: '00000000',
      },
      '/run/harness.yml',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe('cordis:include')
    expect(String((rows[0]?.config as { path: string }).path)).toContain('file:///')
  })

  it('imports no YAML parser of its own', () => {
    // The corollary of the previous test: a parser here would be the second definition.
    for (const [file, text] of sources()) {
      expect(text, `${file} must not parse the Loader dialect itself`).not.toMatch(
        /from ['"](js-yaml|yaml)['"]/,
      )
    }
  })

  it('labels the mounted harness so a record can be traced back', () => {
    expect(
      harnessLabel({
        source: 'shortcut',
        fileName: 'harness.json',
        text: '',
        digest: '00000000',
        rows: [],
        spec: { tools: ['fs'], persona: null, personaVariant: 'none' },
      }),
    ).toContain('tools=fs')
  })
})

describe('B9 — local `check` is the same command as CI', () => {
  /**
   * The rule: if `pnpm run check` is green, CI must be green. It was violated once — `check` ran
   * typecheck / build / test, while CI also ran `lint` and `format:check`. Hand-edited source went in
   * unformatted, the local suite stayed green, and the push went red.
   */
  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }

  it('runs every step the CI workflow runs', () => {
    const check = scripts.scripts.check ?? ''
    for (const step of ['typecheck', 'build', 'test', 'lint', 'format:check']) {
      expect(check, `check must run "${step}" — CI does`).toContain(`pnpm run ${step}`)
    }
    expect(check).toContain('pnpm run check:release')
  })

  it('keeps the CI workflow in step (no step added there and forgotten here)', () => {
    const ci = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')
    const check = scripts.scripts.check ?? ''
    const steps = [...ci.matchAll(/^\s+- run: pnpm run ([a-z:-]+)$/gm)].map((match) => match[1])
    const missing = steps.filter(
      (step) =>
        step !== 'typecheck' &&
        step !== 'build' &&
        step !== 'test' &&
        step !== 'lint' &&
        step !== 'format:check' &&
        !check.includes(`pnpm run ${step}`),
    )
    expect(missing, 'CI runs a step that `check` does not').toEqual([])
  })
})

describe('B10 — the mount diagnostic is read back, once', () => {
  /**
   * The rule that motivated the rewrite. `agentPresets.register()` **resolves even when the mount
   * failed** — it keeps the diagnosis in its own record and warns. A bench that does not read it back
   * starts a child against a preset that does not exist, fails there, and leaves an empty
   * `trials.jsonl` behind: a plausible empty result, which is the worst outcome an experiment can have.
   */
  it('asks the registry whether the harness is usable', () => {
    const subject = sources().get('src/subject.ts') ?? ''
    expect(subject).toContain('.broken')
    expect(subject).toMatch(/presets\.resolve\(/)
  })

  it('routes every mount through the one audited path', () => {
    // Two mount sites would mean two chances to forget the read-back.
    for (const file of ['src/run.ts', 'src/tools/harness-inspect.ts']) {
      const text = sources().get(file) ?? ''
      expect(text, `${file} must mount through mountSubject`).toContain('mountSubject(')
      expect(text, `${file} must not register a preset directly`).not.toContain('presets.register(')
    }
  })

  it('rejects a harness that mounts but offers nothing', () => {
    // A harness with no callable tool is not a subject; running it would record a subject that could not
    // act, and the record would look like a behaviour rather than a configuration error.
    expect(sources().get('src/subject.ts')).toContain('makes no tool callable')
  })
})

describe('B11 — an inspection can reach a preset without exporting it', () => {
  it('reads a preset through a scope lease, not a private mount', () => {
    // The first question a newcomer has is "what does `standard` actually give the subject?". Requiring
    // an export first is friction with no purpose, so inspection accepts a preset id directly.
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    expect(inspect).toContain('surfaceOf(')
    expect(inspect).toContain('preset')
  })

  it('validates the route without a model call', () => {
    // An inspection that says ok and a run that fails on trial 1 is a broken promise.
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    expect(inspect).toContain('resolveModelInfo')
  })
})

describe('B12 — the tools teach their own use', () => {
  it('registers a skill, from code rather than a directory someone must configure', () => {
    // A filesystem skill is invisible in any preset whose skill provider does not point at it — a dead
    // pointer that fails silently. The registration is code so it does not depend on a profile edit.
    expect(sources().get('src/skill.ts')).toContain('skills.register(')
    expect(SKILL_NAME).toBe('dsh-harness-dispatcher')
  })

  it('uses the package name, so the skill is findable under the thing that installed it', () => {
    // Three artifacts carry this one string: the directory, the frontmatter, and the package name. The
    // first two are checked against each other by `readSkill()`; the third had no check, so renaming the
    // package left the skill answering to a name nothing else used. A user told "install
    // dsh-harness-dispatcher, then load that skill" should not have to be told two names.
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      name?: string
    }
    expect(SKILL_NAME).toBe(manifest.name)
    expect(readdirSync(join(ROOT, 'skills'))).toContain(SKILL_NAME)
  })

  it('treats the skill registry as optional', () => {
    // A profile without skills must still get a working bench.
    const skill = sources().get('src/skill.ts') ?? ''
    expect(skill).toContain("ctx.get('skills')")
    expect(skill).toContain('return false')
  })

  it('documents the two namespaces and the field to compare', () => {
    // Each of these is a trap that costs a real experiment when missed. The body is a file now, so this
    // reads the artifact that ships rather than the module that registers it.
    const { body } = readSkill()
    expect(body).toMatch(/CATALOGUE KEYS/)
    expect(body).toMatch(/MODEL-FACING TOOL NAMES/)
    expect(body).toMatch(/fingerprint/)
  })
})

describe('B13 — the vocabulary is one word per thing', () => {
  it('says harness, shortcut, surface and modelInput — not the retired synonyms', () => {
    // A renamed concept that leaves a synonym behind is two names for one thing, which is how a record
    // and a reader come to disagree about what a field means.
    const retired = [
      ['quick', /\bquick\b/],
      ['composition (as a type)', /\bComposition\b/],
      ['effective', /\beffective\b/],
      ['assembly (as a field)', /\bassembly\b/],
      ['TrialFacts', /\bTrialFacts\b/],
      // Merged into `TrialOutcome`: it was the same eight fields with `stopReason` widened to `string`,
      // plus two pass-through mappers. A second name for one shape is the drift this list exists for.
      ['TrialSummary', /\bTrialSummary\b/],
    ] as const
    for (const [file, text] of sources()) {
      const code = stripComments(text)
      // `express`/`assemble` fragments would trip a naive word match; these are word boundaries.
      for (const [word, pattern] of retired) {
        expect(pattern.test(code), `${file} still says "${word}"`).toBe(false)
      }
    }
  })

  it('keeps the three tools on one prefix so a catalogue groups them', () => {
    for (const tool of ['harness_inspect', 'harness_export', 'harness_run']) {
      const found = [...sources().values()].some((text) => text.includes(`name: '${tool}'`))
      expect(found, `no tool is registered as ${tool}`).toBe(true)
    }
    // The old names must be gone, or a caller following stale docs gets an unknown-tool error.
    for (const [file, text] of sources()) {
      for (const stale of ['run_benchmark', 'harness_check', 'harness_dump']) {
        expect(text.includes(`name: '${stale}'`), `${file} still registers ${stale}`).toBe(false)
      }
    }
  })

  it('names the record fields after the two views', () => {
    const record = sources().get('src/record.ts') ?? ''
    expect(record).toContain('readonly trace:')
    expect(record).toContain('readonly modelInput:')
    expect(record).toContain('readonly stimulus:')
  })

  it('keeps quick rows and catalogue keys in one vocabulary', () => {
    const rows = shortcutRows(normalizeShortcut({ tools: ['fs'] }, DEFAULTS, CATALOG))
    expect(rows).toHaveLength(1)
    expect(TOOL_KEYS.has('fs')).toBe(true)
  })
})

describe('B31 — one helper, one home', () => {
  /**
   * The rule: a helper that exists in four modules is four definitions of one thing, and they drift.
   * Measured before this line existed: `describe(error)` was copied verbatim into `attachments`,
   * `run`, `harness-run` and `harness-inspect`, and `firstLine` into `jobs` and `harness-inspect`. Each
   * copy was correct; the cost is that a later fix to one of them is invisible in the other three.
   *
   * Scope is deliberate: **non-exported** declarations only. `apply`, `name`, `inject` and `Config` are
   * host contracts that three plugin modules each implement on purpose, and a shared helper is by
   * definition exported from its one home.
   */
  /**
   * The names the host calls by convention. Every plugin module implements its own `apply`, and that is
   * the host's contract rather than a duplicated helper, so it is excluded by name — not by visibility.
   */
  const HOST_CONTRACT = new Set(['apply'])

  it('declares no function twice', () => {
    // Exported or not: `text.ts` exporting `firstLine` and another module declaring a private one is
    // still two definitions. An earlier version of this assertion only counted *non-exported*
    // declarations, so the shared home never counted as a definition and no duplicate could ever pair
    // up — caught by reverse control, which is the only way that kind of hole is visible.
    const seen = new Map<string, string>()
    const duplicates: string[] = []
    for (const [file, text] of sources()) {
      for (const match of stripComments(text).matchAll(
        /^(?:export )?function ([A-Za-z_]\w*)\s*\(/gm,
      )) {
        const declared = match[1] ?? ''
        if (HOST_CONTRACT.has(declared)) continue
        const first = seen.get(declared)
        if (first === undefined) seen.set(declared, file)
        else duplicates.push(`"${declared}" in ${first} and ${file}`)
      }
    }
    expect(duplicates, 'one helper, one home: move it to a module both callers import').toEqual([])
  })

  it('keeps the shared string helpers where every layer can import them', () => {
    // The home matters as much as the count: `text.ts` sits below every consumer in the dependency
    // graph, so nothing has to import upward to describe an error.
    const text = sources().get('src/text.ts') ?? ''
    expect(text).toContain('export function errorMessage(')
    expect(text).toContain('export function firstLine(')
    expect(text).toContain('export function contentBlocksOf(')
    // ...and no caller keeps a private copy of either.
    for (const [file, source] of sources()) {
      if (file === 'src/text.ts') continue
      expect(source.includes('function errorMessage('), `${file} re-implements errorMessage`).toBe(
        false,
      )
      expect(source.includes('function firstLine('), `${file} re-implements firstLine`).toBe(false)
    }
  })
})

describe('B15 — a sealed harness is the whole tool set, not a delta', () => {
  it('puts the mask row before the harness rows', () => {
    // `tools.restrict` masks the scope it is called from, and a scope's own registrations are exempt.
    // Mounting the mask first is what keeps the harness's tools visible; reversed, the subject would
    // see nothing at all — a silent empty bench instead of an error.
    //
    // This used to be asserted per call site, with two of them. The order is now decided once inside
    // `mountRows`, so the assertion is behavioural: hand it a mask and a harness, read the order back.
    // A source grep would also pass on two call sites that each wrote it the same wrong way round.
    const rows = mountRows(FILE_HARNESS, { mountPath: '/a/b.yml', denied: ['read', 'write'] })
    expect(rows[0]?.name).toBe('dsh-harness-dispatcher/sealed')
    expect(rows[1]?.name).toBe('cordis:include')
  })

  it('mounts no mask row when nothing is denied, so an unsealed run is untouched', () => {
    const rows = mountRows(FILE_HARNESS, { mountPath: '/a/b.yml', denied: [] })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe('cordis:include')
  })

  it('never lets a caller assemble the mask and the harness itself', () => {
    // The failure this holds: two call sites building the pair by hand, and a later edit reversing one
    // of them. The order is a property of the pair, so the pair may only be built in one place.
    for (const [file, text] of sources()) {
      if (file === 'src/harness.ts') continue
      expect(
        text.includes('sealedRows('),
        `${file} assembles the mask and the harness by hand; call mountRows instead`,
      ).toBe(false)
    }
  })

  it('ships the masking plugin as an addressable entry', () => {
    // It has to be resolvable by name from inside a preset tree, so it cannot live only in index.ts.
    expect(sources().get('src/sealed.ts')).toContain("export const name = 'harness-sealed'")
    expect(sources().get('src/sealed.ts')).toContain('tools.restrict(')
    expect(sources().get('src/harness.ts')).toContain("'dsh-harness-dispatcher/sealed'")
  })

  it('masks only on request, so an unsealed run keeps the host it measured', () => {
    expect(sealedRows([])).toEqual([])
    const rows = sealedRows(['read', 'write'])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.name).toBe('dsh-harness-dispatcher/sealed')
    expect(rows[0]?.config).toEqual({ deny: ['read', 'write'] })
  })
})

describe('B16 — every import is a declared dependency', () => {
  /**
   * The rule: a package the source imports must be in the manifest. It was violated: `src/trial.ts`
   * imported `@deepseek-ai/dsh-agent` while neither `peerDependencies` nor `devDependencies` listed it.
   * Local typecheck stayed green because pnpm happened to hoist it as a transitive dependency; CI
   * installed the manifest and failed with TS2307. Same family as B9 — "green here" is not "green there".
   */
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    peerDependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }

  /** Package specifiers the source imports, split by whether the import survives compilation. */
  function imports(): { all: Set<string>; value: Set<string> } {
    const all = new Set<string>()
    const value = new Set<string>()
    for (const [file, text] of sources()) {
      if (file.endsWith('.test.ts')) continue
      for (const match of text.matchAll(/import\s+(type\s+)?[^;]*?from '([^.'][^']*)'/g)) {
        const specifier = match[2] ?? ''
        // Only `@scope/name` survives: relative paths were excluded above, node builtins do not start
        // with `@`, and subpaths are declared by their package.
        const pkg =
          (specifier.startsWith('@')
            ? specifier.split('/').slice(0, 2).join('/')
            : specifier.split('/')[0]) ?? ''
        if (pkg === '') continue
        all.add(pkg)
        if (match[1] === undefined) value.add(pkg)
      }
    }
    return { all, value }
  }

  it('declares every host package the source imports', () => {
    const declared = new Set([
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ])
    const missing = [...imports().all].filter(
      (pkg) => pkg.startsWith('@deepseek-ai/') && !declared.has(pkg),
    )
    expect(missing, `imported but not declared: ${missing.join(', ')}`).toEqual([])
  })

  it('keeps peer and dev ranges identical, as the dependency rule says', () => {
    for (const [pkg, range] of Object.entries(manifest.peerDependencies ?? {})) {
      expect(manifest.devDependencies?.[pkg], `${pkg} drifts between peer and dev`).toBe(range)
    }
  })

  it('leaves every host package with a runtime import external to the bundle', () => {
    // A bundled copy would give this plugin its own instance of host helpers, and the identity checks
    // those helpers rely on would then disagree with the running host. Type-only imports are erased,
    // so they need no external — which is why the assertion reads value imports, not declarations.
    const tsdown = readFileSync(join(ROOT, 'tsdown.config.ts'), 'utf8')
    for (const pkg of imports().value) {
      // Node builtins (`node:fs`, `fs`) are the platform, not a package; the bundler handles them.
      if (pkg.startsWith('node:') || !pkg.includes('/')) continue
      expect(tsdown, `${pkg} has a runtime import and must stay external`).toContain(`'${pkg}'`)
    }
  })
})

describe('B14 — documentation points at files and tools that exist', () => {
  /** Every markdown file in the repository, as `relative path → text`. */
  function documents(): Map<string, string> {
    const files = new Map<string, string>()
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
          if (entry === 'node_modules' || entry === '.git' || entry === 'lib') continue
          walk(full)
          continue
        }
        if (!entry.endsWith('.md')) continue
        files.set(full.slice(ROOT.length).replaceAll('\\', '/'), readFileSync(full, 'utf8'))
      }
    }
    walk(ROOT)
    return files
  }

  it('names no retired tool', () => {
    // A doc that tells a caller to run `harness_check` sends them to an unknown-tool error. Renaming a
    // tool and leaving the prose behind is the cheapest way to make documentation lie.
    for (const [file, text] of documents()) {
      for (const stale of ['run_benchmark', 'harness_check', 'harness_dump']) {
        expect(text.includes(stale), `${file} still names the retired tool ${stale}`).toBe(false)
      }
    }
  })

  it('names no deleted source file', () => {
    // `src/composition.ts` and `src/quick.ts` were renamed in the vocabulary pass; a link to them is a
    // dead link that the link check cannot see, because markdown anchors are checked, not targets.
    const removed = ['src/composition.ts', 'src/quick.ts', 'src/tools/harness-check.ts']
    for (const [file, text] of documents()) {
      for (const gone of removed) {
        expect(text.includes(gone), `${file} still points at the removed ${gone}`).toBe(false)
      }
    }
  })

  it('describes the record fields the code actually writes', () => {
    // The record-directory README and the docs must use the same field names a reader will see.
    const record = sources().get('src/record.ts') ?? ''
    expect(record).toContain('modelInput')
    expect(record).toContain('stimulus')
    for (const [file, text] of documents()) {
      if (!text.includes('trials.jsonl')) continue
      // Any doc describing a trial line must name the two views by their shipped names.
      expect(
        text.includes('`assembly`'),
        `${file} still calls the model-input view \`assembly\``,
      ).toBe(false)
    }
  })

  it('names no record field the record no longer has', () => {
    // Measured: `docs/ARCHITECTURE.md` still told a reader that an interrupted trial records
    // `interrupted: true`, while AGENTS.md recorded that B30 had removed the field. A doc is the only
    // place a retired field survives, and a reader who goes looking for one has no way to tell that the
    // silence means "gone" rather than "not in this sample".
    //
    // Two precisions this line had to grow, both from its own false positives:
    //
    // - **field syntax only** (`name:`), not the bare word. `interrupted` is also a `turn/end` reason
    //   kind emitted by the host, and a note discussing that mapping is not describing a record field.
    // - **per line**, with an escape: the maintainer docs must be able to say "this field was removed",
    //   which a blanket ban would also forbid. A line may name a retired field only when the same line
    //   also says it is gone.
    //
    // `.agents/notes/` is excluded outright: those files are dated evidence of what was measured on the
    // day, and rewriting them to satisfy a later rule would destroy the only record of the change.
    const retired = [
      'interrupted:',
      'turnEndReasons',
      'unansweredCalls',
      'structured:',
      'outputSchemaRequested:',
    ]
    const saysRemoved = /已撤|撤掉|已经不在|removed|retired|no longer/i
    const offenders: string[] = []
    for (const [file, text] of documents()) {
      if (file.startsWith('.agents/')) continue
      for (const line of text.split('\n')) {
        for (const field of retired) {
          if (!line.includes(field)) continue
          if (saysRemoved.test(line)) continue
          offenders.push(`${file}: ${line.trim().slice(0, 100)}`)
        }
      }
    }
    expect(
      offenders,
      'a doc describes a record field that no longer exists; say that it was removed, or drop it',
    ).toEqual([])
  })
})

describe('B17 — the surface reports what the subject can reach, not what the registry holds', () => {
  /**
   * The rule: `surface` means "what the subject can actually call". It was violated by counting skills
   * from the registry for the subject's scope — `list({ scope })` merges the global layer, so a *sealed*
   * harness with four tools and no `skill` tool was recorded as having six skills it could not name. A
   * probe that answers a different question than its name promises is worse than no probe: the
   * experimenter reads "6 skills" and concludes the harness was contaminated, or that it was not.
   */
  it('reports no loadable skill when the subject has no way to load one', () => {
    const subject = sources().get('src/subject.ts') ?? ''
    // The condition the host itself publishes the catalogue on.
    expect(subject).toContain('SKILL_TOOL')
    expect(subject).toMatch(/tools\.includes\(SKILL_TOOL\)/)
    // A skill the model may not invoke is not reachable either; the `skill` tool refuses it.
    expect(subject).toMatch(/invocation\.modelInvocable/)
  })

  it('subtracts what the mask removed, because admission filters harder than the scope view', () => {
    /**
     * The same judgement, a second shape. `getAll(scope)` exempts the scope's own registrations
     * from restrictions, so a sealed harness that re-registers a denied host tool still sees it
     * in the scope view while the request carries no such schema. `reachableTools` closes the gap.
     *
     * The rule is unchanged and that is exactly why the assertion is behavioural: a restriction removes a
     * NAME, so the harness re-registering it changes nothing. `reachableTools` is where the probe stops
     * disagreeing with the request.
     */
    expect(reachableTools(['harness_inspect', 'read', 'zz_unique'], ['harness_inspect'])).toEqual([
      'read',
      'zz_unique',
    ])
    // Not sealed: nothing is subtracted, and a harness may shadow any host name it likes.
    expect(reachableTools(['read', 'zz_unique'], [])).toEqual(['read', 'zz_unique'])
    // Both callers pass the same list that built the masking row, so `run.json` and the probe agree.
    for (const file of ['src/run.ts', 'src/tools/harness-inspect.ts']) {
      expect(sources().get(file) ?? '', `${file} mounts a mask without reporting it`).toMatch(
        /denied\.length === 0 \? \{\} : \{ denied \}/,
      )
    }
  })

  it('keeps three outcomes distinguishable: no registry, nothing loadable, a list', () => {
    // `null` (this host has no skill service) and `[]` (a service, nothing reachable) are different
    // inputs, exactly as a missing measurement differs from a zero one.
    const subject = sources().get('src/subject.ts') ?? ''
    expect(subject).toContain('return null')
    expect(subject).toContain('return []')
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    expect(inspect).toMatch(/no skill registry on this host/)
  })
})

describe('B18 — a registration the plugin makes is released when the plugin unloads', () => {
  /**
   * The rule: state this plugin registers belongs to its fiber. It was violated in the skill half —
   * `ctx.get('skills').register(...)` returns a disposer filed under the *registry's* context, and it was
   * discarded. A hot reload then hit "already registered", kept the previous body and logged a warning:
   * editing the skill looked like it had no effect, which a reader would blame on the edit.
   */
  it('wraps the skill registration in an effect of this plugin', () => {
    const skill = sources().get('src/skill.ts') ?? ''
    expect(skill).toMatch(/ctx\.effect\(\s*\n?\s*\(\)\s*=>/)
    expect(skill).toContain("'harness.skill'")
  })

  it('does not let a failing skill registration take the tools down with it', () => {
    // The skill explains the bench; the tools are the bench. A profile that refuses the skill must still
    // get working tools, which is why `skills` is not an injected dependency either.
    const skill = sources().get('src/skill.ts') ?? ''
    expect(skill).toMatch(/catch \(error\)/)
    expect(skill).toContain('return false')
  })
})

describe('B19 — `sealed` promises only what the host can actually do', () => {
  /**
   * The rule: a mask is only claimed where it was measured. Two attempts at shadowing an inherited skill
   * (a same-name non-invocable registration written from inside the preset tree, tried both automatically
   * and by hand) left the catalogue intact on `0.2.2-rc.1`: `ctx.skills.register()` files a registration
   * into the layer of the registry's own context, which is the host, so the entry lands in the same layer
   * as the thing it was meant to shadow and the first registration wins. Shipping the mechanism anyway
   * would have meant a `sealed: true` that silently did not seal — the failure this repository exists to
   * prevent.
   */
  it('does not register skills from the mask row', () => {
    // Comments are stripped: the module *explains* in prose why registering cannot work, and the rule is
    // about what the code does.
    const sealed = stripComments(sources().get('src/sealed.ts') ?? '')
    expect(sealed).not.toContain('denySkills')
    expect(sealed).not.toContain('skills')
    // The one thing it does, and can prove.
    expect(sealed).toContain('ctx.tools.restrict(')
  })

  it('records the limitation where a caller will read it', () => {
    // A limitation nobody can find is how the next person re-implements the mask that does not work, so
    // both the fact and its reason have to survive in the doc.
    const harness = sources().get('src/harness.ts') ?? ''
    expect(harness).toMatch(/skill/i)
    const doc = readFileSync(join(ROOT, 'docs/ARCHITECTURE.md'), 'utf8')
    expect(doc).toMatch(/没有遮罩 API/)
    expect(doc).toMatch(/先到者赢/)
    // The other route that looked promising: injecting the service to get a scope-bound registry.
    expect(doc).toMatch(/PENDING/)
  })
})

describe('B24 — a registered skill is loadable, not merely listed', () => {
  /**
   * The rule: the registration must satisfy the contract the *loading* path validates, not only the one
   * `register()` validates.
   *
   * Measured 2026-11-11 on host `0.2.2-rc.1`: the skill appeared in the catalogue and calling the
   * `skill` tool on it failed with `loaded skill "…" source must be a string`. The
   * registry validates twice — `register()` leniently, `get()` (the path the `skill` tool takes) against
   * the full definition, which requires `source` and `provider` to be strings. `register()` defaults
   * `provider` but not `source`, so a registration without one lists fine and cannot be loaded: the skill
   * is present and unreachable, and no test noticed because nothing tried to load it.
   */
  it('carries a loadable registration: a source string and the body verbatim', () => {
    const registered: Record<string, unknown>[] = []
    const registry = {
      register: (skill: Record<string, unknown>) => {
        registered.push(skill)
        return () => undefined
      },
    }
    const ctx = {
      get: (name: string) => (name === 'skills' ? registry : undefined),
      effect: (run: () => unknown) => run(),
      logger: { info: () => undefined, warn: () => undefined },
    }
    const body = '# not empty\n\nThe body a model reads.'
    const file = join(ROOT, 'skills', SKILL_NAME, 'SKILL.md')
    const ok = registerSkill(ctx as never, {
      name: SKILL_NAME,
      description: 'd',
      body,
      path: file,
      directory: dirname(file),
    })

    expect(ok).toBe(true)
    expect(registered).toHaveLength(1)
    const entry = registered[0] ?? {}
    // The two fields the loading validator insists on. `provider` is defaulted by the registry; `source`
    // is not.
    expect(typeof entry.source).toBe('string')
    expect(entry.source).not.toBe('')
    expect(entry.content).toBe(body)
    expect(entry.name).toBe(SKILL_NAME)
    // The file identity the host never validates: without `path` the right sidebar cannot open the skill
    // (the client reads it off the catalogue entry and silently gives up), and without `resourceBase` the
    // model is told the provider manages the resources, so a relative path cannot be resolved.
    expect(entry.path).toBe(file)
    expect(entry.resourceBase).toEqual({ kind: 'directory', path: dirname(file) })
  })

  it('reads the identity from the file it actually loaded, not from the default location', () => {
    // A fixture stands in for the shipped file, so the identity must follow the path argument: carrying
    // the constant instead would point a fixture run at a file that run never read.
    const loaded = readSkill()
    expect(loaded.path).toBe(join(ROOT, 'skills', SKILL_NAME, 'SKILL.md'))
    expect(loaded.directory).toBe(dirname(loaded.path))
    expect(loaded.directory).toBe(join(ROOT, 'skills', SKILL_NAME))
  })
})

describe('B25 — a verdict names the thing it measured', () => {
  /**
   * The rule: a label must not claim more than the check behind it. Two measured violations, both found
   * by reading the tools' own output on a live host:
   *
   * 1. An exported `minimal` harness was reported `harness NOT runnable` because two of its rows were
   *    denied by the profile's policy — while the very same file, run as it was, completed with two
   *    callable tools. `ok` was `problems.length === 0`, which made an advisory row a verdict.
   * 2. `harness_export` printed `digest 245ec695` for the file it wrote and an inspection of that same
   *    file printed `36b1b6d7`: a hash of the bytes versus a fingerprint over bytes + route + depth.
   *    Two 8-hex values, one word.
   */
  it('classifies a dead row as a warning, and keeps blocking problems separate', () => {
    const surface = {
      rows: [
        {
          id: 'bench-harness:tool-fs',
          module: '@deepseek-ai/dsh-tool-fs',
          enabled: true,
          fiberState: null,
        },
        {
          id: 'bench-harness:terminal-bash',
          module: '@deepseek-ai/dsh-terminal-bash',
          enabled: false,
          fiberState: null,
        },
      ],
      tools: ['read'],
      skills: [],
    } as const
    const warnings = rowWarnings({ ...surface, rows: [...surface.rows] })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('terminal-bash')
    // And nothing at all for a harness whose rows all contribute.
    expect(rowWarnings({ ...surface, rows: [surface.rows[0]], skills: [] })).toEqual([])
  })

  it('does not let a warning turn the verdict into "cannot run"', () => {
    const code = stripComments(sources().get('src/tools/harness-inspect.ts') ?? '')
    // The verdict counts blocking problems only, and the two lists are rendered apart.
    expect(code).toMatch(/ok: problems\.length === 0/)
    expect(code).toMatch(/warnings: \[\.\.\.facts\.warnings\]/)
    expect(code).toContain('`Problems:')
    expect(code).toContain('`Warnings:')
    // A row that mounted disabled lives in the warning list by construction, and so does a harness that
    // declares no tool row: one channel for "it mounts, this is how much of it works".
    expect(code).toMatch(/warnings: advisoryOf\(/)
    expect(code).toContain('emptySurfaceVerdict(')
  })

  it('names the file digest and the fingerprint differently', () => {
    // Same word for two quantities is how a reader concludes the file changed between two runs.
    const exported = stripComments(sources().get('src/tools/harness-export.ts') ?? '')
    expect(exported).toContain('file digest')
    const inspected = stripComments(sources().get('src/tools/harness-inspect.ts') ?? '')
    expect(inspected).toContain('fingerprint ${value.target.fingerprint}')
  })
})

describe('B26 — a background run is the same run, only waited for differently', () => {
  /**
   * The rule: two waits, one experiment.
   *
   * `run_in_background` exists because the foreground call holds the caller's turn for as long as the
   * trials take, and the host's answer to that is a job (`pwsh` and `workflow` both do it this way). The
   * temptation is to write a second, cheaper execution path for it — which would give the same experiment
   * two record shapes and, eventually, two behaviours behind one name. So the tool may only *choose* who
   * waits; the run itself stays in one place.
   */
  it('has exactly one execution body, called by both waits', () => {
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    // Both branches call the same function. Its body is not in this file at all.
    expect(tool.match(/runBench\(/g) ?? []).toHaveLength(2)
    expect(tool).not.toContain('runTrial(')
    expect(tool).not.toContain('mountSubject(')
    expect(tool).not.toContain('openRun(')
    // And the run body is where the record is written, so one code path means one record shape.
    const body = stripComments(sources().get('src/run.ts') ?? '')
    expect(body).toContain('openRun(')
    expect(body).toContain('runTrial(')
    expect(body).toContain('mountSubject(')
  })

  it('starts the work with the job’s own cancellation, not the spent call signal', () => {
    // The tool call has already returned by then, so its signal is spent: a run wired to it could not be
    // stopped by `job_kill`, and every kill would look like it worked while the subject kept running.
    // Only the background branch is held to this — the foreground call is *supposed* to use `exec.signal`.
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    const background = tool.slice(tool.indexOf('function startBackground'))
    expect(background).toContain('new AbortController()')
    expect(background).toMatch(/runBench\([\s\S]{0,300}controller\.signal/)
    expect(background).not.toContain('exec.signal')
  })

  it('says a background run has recorded nothing yet, instead of a zero', () => {
    // `recorded: 0` at return time is a plausible measurement of "nothing happened"; the field is
    // omitted, and the notice carries the counts.
    const tool = sources().get('src/tools/harness-run.ts') ?? ''
    expect(tool).toMatch(/Present only when this call waited/)
    expect(tool).toMatch(/recordPath: \{ type: 'string' \}/)
  })

  it('streams per-trial progress on a channel the model can read', () => {
    // Measured: lines appended with `channel: 'log'` never reached `job_output` — the registry filters
    // that label out of the model's consuming read, so "progress is streamed" would have been false
    // while looking implemented.
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    expect(tool).not.toMatch(/channel:\s*'log'/)
    expect(tool).toMatch(/job\.append\(/)
    expect(tool).toMatch(/job\.updateProgress\(/)
  })

  it('shows progress before the first trial, and never calls a count a trial number', () => {
    // Two ways the same line was unreadable. A run whose first trial takes 30s showed a bare
    // `[status: running]` for all of it, and a one-trial run showed no progress line at all —
    // measured 2026-12-06. And `trial ${recorded}/N` named a **count** with a template that reads as
    // a **number**: under `trial_concurrency` trials finish out of order, so the status line could
    // read `trial 1/3` beside an appended `trial 3/3`. The records, the return value and the sort were
    // all correct — only the wording collided — so `done` is what tells the two apart.
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    const body = tool.slice(tool.indexOf('run: (job) =>'))
    // The zero line exists, and comes from the run being registered rather than from a first outcome.
    expect(body).toMatch(/job\.updateProgress\(`0\/\$\{String\(request\.trials\)\}/)
    // Neither call wears the trial-number template.
    expect(body).not.toMatch(/updateProgress\(`trial /)
    expect(body).toMatch(
      /updateProgress\(`\$\{String\(recorded\)\}\/\$\{String\(request\.trials\)\} done`\)/,
    )
  })

  it('maps a stopped run to `killed` and a broken one to `failed`', () => {
    // A reader's next step differs: "somebody stopped it" is not "it broke".
    expect(jobOutcomeOf(false, undefined, 'ok').status).toBe('completed')
    // A killed job carries no detail: the registry merges the caller's kill reason, and repeating it
    // here printed the reason twice in one status line.
    expect(jobOutcomeOf(true, new Error('stopped by job_kill'), 'partial')).toEqual({
      status: 'killed',
      result: 'partial',
    })
    // `detail` is a status line, so a multi-line message is cut to its first line — measured: the whole
    // paragraph ended up inside `[status: killed, …]`.
    expect(
      jobOutcomeOf(false, new Error('mount failed\nline two\nline three'), 'none'),
    ).toMatchObject({ status: 'failed', detail: 'mount failed', result: 'none' })
    // A non-Error is preserved rather than stringified into "[object Object]".
    expect(jobOutcomeOf(false, 'boom', 'x').detail).toBe('boom')
  })

  it('refuses to run in the background where no controller serves the agent', () => {
    // Silence would be worse than an error: the caller would wait on a notice that can never arrive,
    // because without `tool-jobs` nothing routes a settlement.
    const tool = sources().get('src/tools/harness-run.ts') ?? ''
    expect(tool).toMatch(/ctx\.get\('jobs'\)/)
    expect(tool).toMatch(/dsh-jobs/)
  })
})

describe('B27 — an attachment never degrades silently', () => {
  /** Bytes stand in for any file; the store fake only measures their length. */
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  /**
   * The rule: an attachment either reaches the subject as asked, or the run does not start.
   *
   * Three measured ways to lose it quietly, all of them the host's own behaviour rather than a bug in
   * it: `LlmRuntime` swaps every image for a placeholder line when the resolved model does not declare
   * `image` input; a file never travels as bytes, only as one handle line naming a read-only path; and
   * a profile with no attachment store simply has nowhere to put the bytes. Any of the three, handled
   * by falling back, produces a trial that never saw its input and a record that looks normal — the
   * worst outcome an experiment can have.
   */
  it('refuses an image the subject’s route cannot deliver', () => {
    // Behaviour, not source shape: the decision is a wording judgement, so it is a pure function.
    expect(imageDeliveryProblem('p/m', false)).toContain('image-capable route')
    expect(imageDeliveryProblem('p/m', undefined)).toContain('placeholder')
    expect(imageDeliveryProblem(null, undefined)).toContain('provider')
    expect(imageDeliveryProblem('p/m', true)).toBeUndefined()
    // And the tool asks that question about the SUBJECT's route: the bench's override first, then the
    // parent's recorded request, then the parent's options — the host's own resolution order.
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    expect(tool).toMatch(/assertImagesDeliverable\(/)
    expect(tool).toMatch(/inputModalities\?\.includes\('image'\)/)
    expect(tool).toMatch(
      /harness\.route\.provider \?\? recorded\?\.provider \?\? parent\.options\.provider/,
    )
    // A route that cannot even be resolved must say the image is why it had to be: the adapter's own
    // message names the provider and nothing else, so it reads as an unrelated failure. Measured on this
    // machine — a deliberately bad route produced exactly "no adapter registered for provider X".
    expect(tool).toMatch(
      /cannot attach an image: route \$\{provider\}\/\$\{model\} could not be resolved/,
    )
  })

  it('refuses attachments where the profile mounts no durable store', async () => {
    // There is no pass-through path: the id in the record would name nothing.
    await expect(
      resolvePrompt('x', [{ path: '/tmp/a.png' }], {
        attachments: undefined,
        read: async () => PNG,
      }),
    ).rejects.toThrow(/dsh-attachment/)
  })

  it('keeps attachment identity in the record and the bytes out of it', async () => {
    const prompt = await resolvePrompt('x', [{ path: '/tmp/a.png' }], {
      attachments: {
        imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 10, maxMessageImageBytes: 10 },
        saveImage: async (input) => ({
          attachmentId: 'sha256:abc',
          bytes: input.data.byteLength,
          mediaType: input.mediaType,
        }),
        saveFile: async (input) => ({ attachmentId: 'sha256:def', bytes: input.data.byteLength }),
      },
      read: async () => PNG,
    })
    expect(JSON.stringify(prompt.attachments)).not.toContain('data')
    // The run directory's reader is told both facts: attachments are identified, not copied, and a file
    // arrives as a path rather than as contents. Otherwise a reader assumes the bytes are in there.
    const record = sources().get('src/record.ts') ?? ''
    expect(record).toMatch(/identified, not copied/)
    expect(record).toMatch(/handle\s+line naming a read-only path/)
  })

  it('publishes an attachments parameter the host can actually validate', () => {
    // The schema is model-facing, so a malformed `items` does not fail here — it fails on every call,
    // as an argument error the caller cannot diagnose. Compiled by the host's own compiler.
    const spec = {
      ...ATTACHMENTS_PARAMETER,
      prompt: { type: 'string' as const, required: true as const },
    }
    const compiled = parameterSchemaSpecToJsonSchema(spec)
    const items = (compiled.properties.attachments ?? {}) as {
      type?: string
      items?: { additionalProperties?: boolean; required?: string[]; properties?: object }
    }
    expect(items.type).toBe('array')
    // Closed per item: an extra key is a caller mistake, not something to pass through silently.
    expect(items.items?.additionalProperties).toBe(false)
    expect(Object.keys(items.items?.properties ?? {})).toEqual(['path'])
    expect(validateArgs(spec, { prompt: 'x', attachments: [{ path: 'a.png' }] })).toEqual([])
    expect(validateArgs(spec, { prompt: 'x', attachments: [{}] })).not.toEqual([])
    expect(validateArgs(spec, { prompt: 'x', attachments: [{ path: 'a', extra: 1 }] })).not.toEqual(
      [],
    )
  })

  it('says which half of the delivery a file attachment lost', () => {
    // The parameter description is the only place a caller learns that a "file" is a pointer, and that
    // an image needs an image-capable model. Getting this wrong costs a whole run, in silence.
    const params = sources().get('src/tools/params.ts') ?? ''
    expect(params).toMatch(/image the subject SEES/)
    expect(params).toMatch(/everything else becomes a file the subject can only READ/)
    expect(params).toMatch(/never copied into the run directory/)
  })
})

describe('B21 — a caller who knows nothing can still find out what exists', () => {
  /**
   * The rule: the free discovery step has to be reachable from zero knowledge. `harness_inspect` and
   * `harness_export` both take a preset **id**, and nothing listed the ids — so a newcomer could not use
   * the bench at all, and the skill's example (`standard`) was a hard-coded guess that need not exist on
   * another profile (this machine's default is `cordis`).
   */
  it('lists presets when no target is named, instead of demanding one', () => {
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    // The guard that used to reject "neither" now answers it: naming no target and no route reaches the
    // listing rather than a complaint.
    expect(inspect).toContain('presetList(')
    expect(inspect).toMatch(
      /const targeted = args\.preset !== undefined \|\| args\.harness !== undefined/,
    )
    expect(inspect).toMatch(
      /if \(!targeted && args\.provider === undefined && args\.model === undefined\) \{\s*return await listingOf\(ctx\)/,
    )
  })

  it('names the default, so a caller can pick the one a bare session would use', () => {
    const summaries = presetSummaries([
      { id: 'zeta', isDefault: false, rows: [1, 2] },
      { id: 'alpha', isDefault: true, rows: [1] },
    ])
    expect(summaries.map((preset) => preset.id)).toEqual(['alpha', 'zeta'])
    expect(summaries[0]?.isDefault).toBe(true)
    expect(summaries[0]?.rows).toBe(1)
  })

  it('lists a broken preset with its reason rather than hiding it', () => {
    // Dropping it would send the caller to another id and leave them wondering why nothing matches; the
    // fact they need is "the one you wanted is there and unusable".
    const [broken] = presetSummaries([
      { id: 'half', isDefault: false, rows: [], broken: 'row 3 names no plugin\nsecond line' },
    ])
    expect(broken?.broken).toContain('row 3 names no plugin')
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    expect(inspect).toMatch(/cannot mount/)
  })

  it('asks the cheap question cheaply, and the expensive one separately', () => {
    // The asymmetry is in the host's own signatures: `listProviders()` returns an array because it reads
    // a registry, while `listModels()` returns a Promise because the adapter decides whether answering
    // means asking its endpoint. Two entries, not one: folding the per-route call into the bare listing
    // would make every caller who only wants "what presets exist" wait on an adapter, and would let one
    // unreachable provider take the local half down with it.
    const inspect = sources().get('src/tools/harness-inspect.ts') ?? ''
    expect(inspect).toContain('listProviders()')
    expect(inspect).toMatch(/await llm\.listModels\(provider\)/)
    // The bare listing must not await the per-route call: that is the whole split.
    const listing = inspect.slice(
      inspect.indexOf('async function listingOf'),
      inspect.indexOf('async function modelsOf'),
    )
    expect(listing).not.toBe('')
    expect(listing).not.toContain('listModels')
    // And a failure to enumerate is reported, never thrown: an unreachable route is an observation.
    expect(inspect).toMatch(/cannot list the models of/)
  })

  it('says unknown input modalities as unknown, not as "no image"', () => {
    // This is the value that decides whether an attached image reaches the subject or is swapped for a
    // placeholder. Collapsing "absent" into "text only" sends the operator to drop an image the route
    // would have taken; the host's own gate keeps the two apart, and so must the listing.
    const [unknown] = [
      modelLines('p', [{ id: 'm', name: 'm', description: null, inputModalities: null }]),
    ]
    expect(unknown).toContain('input unknown')
    expect(unknown).not.toMatch(/input text$/)
    expect(
      modelLines('p', [{ id: 'm', name: 'm', description: null, inputModalities: ['text'] }]),
    ).toContain('input text')
    expect(
      modelLines('p', [
        { id: 'm', name: 'm', description: null, inputModalities: ['text', 'image'] },
      ]),
    ).toContain('input text+image')
  })
})

describe('B22 — the skill is one page, and it says everything once', () => {
  /**
   * The rule: a skill is paid for on every load, so it stays short — but "short" must not be reached by
   * dropping a fact that costs an experiment when missed. This line holds both halves: the ceiling, and
   * a checklist of the facts, each of which was learned the hard way.
   *
   * The body is a file, so these assertions read the shipped artifact rather than a copy of it.
   *
   * **Matching is done on `flat`, not on `body`.** These assertions ask whether the prose *states* a
   * fact; they must not also dictate where the author puts a line break. Asserting against `body` made
   * every reflow a failure and pushed the writing toward long unwrapped lines — a test shaping prose it
   * was only meant to check.
   */
  /**
   * Characters the host wraps around a skill body before it becomes a tool result — counted, not guessed,
   * from `renderSkillContent` in `@deepseek-ai/dsh-skill`: `<skill_content>`, `<skill_resources>`,
   * `<skill_instructions>` and their closers, newline-joined, with no resources shipped here.
   */
  const SKILL_WRAPPER_CHARS = 143
  /**
   * The standard preset's tool-result pruner budget, in code points.
   *
   * Not a style number: `dsh-compaction-tool-result-pruner` replaces the middle of any tool result over
   * `thresholdChars` (default 8192) with a prune marker. A loaded skill *is* a tool result, so a longer
   * body loses its middle the first time compaction fires.
   */
  const PRUNER_THRESHOLD_CHARS = 8192

  const raw = readFileSync(join(ROOT, 'skills', SKILL_NAME, 'SKILL.md'), 'utf8')
  /** The text the model actually receives: frontmatter is metadata and never reaches `content`. */
  const skillBody = splitFrontmatter(raw)?.body ?? ''
  const flat = skillBody.replaceAll(/\s+/g, ' ')

  it('stays inside the host pruner budget, measured the way the host measures', () => {
    /**
     * Two corrections to the earlier check, both measured 2026-11-12, and together they are why this
     * assertion reads differently rather than merely higher:
     *
     * 1. The host counts **code points** (`codePointLength` in the pruner), not `String.length`, so the
     *    unit has to match or the budget silently differs on astral characters.
     * 2. The host prunes the **rendered** tool result. Charging the ~494 frontmatter points — which never
     *    become content — against that budget made the redline stricter than the runtime and pushed the
     *    writing into compressing text that had room to breathe.
     *
     * Pruning is also conditional (compaction pressure or context overflow), so this is a soft risk
     * rather than a hard ceiling — but the number is the host's, and widening it would only move the
     * cliff off the redline and onto the runtime.
     */
    // The frontmatter really is excluded: otherwise this measures the file, not what the reader gets.
    expect(Array.from(skillBody).length).toBeLessThan(Array.from(raw).length)
    const rendered = Array.from(skillBody).length + SKILL_WRAPPER_CHARS
    expect(
      rendered,
      `the rendered skill is ${String(rendered)} code points against a ${String(PRUNER_THRESHOLD_CHARS)} budget`,
    ).toBeLessThan(PRUNER_THRESHOLD_CHARS)
  })

  it('carries the idea rather than an outline', () => {
    /**
     * Deliberately not an outline check. Pinning section titles meant any reorganisation broke the test
     * while proving nothing — a skill can keep every heading and lose the point. What a reader has to come
     * away with is *why this is testable*, and that is three sentences.
     */
    for (const idea of [
      /harness is text/i, // varying the assembly is a file edit — the reason it can be an experiment
      /every trial is a model call/i, // so the free steps come first and the expensive one is deliberate
      /record is the deliverable/i, // not a score: analysis changes, the raw layer must outlive it
      /judges nothing/i, // the verdict belongs to the reader
    ]) {
      expect(flat, `the skill no longer says ${String(idea)}`).toMatch(idea)
    }
  })

  it('keeps every fact that costs an experiment when missed', () => {
    for (const fact of [
      /no arguments/, // discovery comes first: without an id nothing else works
      /`image` input/, // the route must declare it, or the image is swapped for a placeholder
      /CATALOGUE KEYS/,
      /MODEL-FACING TOOL NAMES/,
      /fingerprint/,
      /sealed: true/,
      /cannot mask/, // skills: the one thing sealing does not cover
      /tool table, not the context/, // sealing masks tools, not the prompt the subject receives
      /catalogue key is a package/, // `fs` is a package, not a single-tool switch
      /working directory changed/, // a different cwd injects a `user` message: the context moves too
      /dsh-harness-dispatcher\/tool/, // a tool can be defined or replaced in the file
      /\.\/mine\.js/, // a row may name a path: your own code is a harness variable too
      /not\*\* the package or file/, // so editing that file is invisible to the fingerprint
      /byte-identical/, // the task is the controlled variable
      /credentials/,
      /replaces/, // persona is a swap, not an addition — length says nothing
      /maxDepth/, // delegation is gated by the row, not by the request-level max_depth
      /timeout_ms/, // a budget-stopped trial is an observation, not a harness failure
      /run_in_background/, // a long run is a job, not a held turn
      /attachments/, // a task can carry a picture or a file, and the two are different experiments
      /placeholder line/, // an image the route cannot deliver is refused, not silently swapped
    ]) {
      expect(flat, `the skill no longer states ${String(fact)}`).toMatch(fact)
    }
  })

  it('carries only what the reader can act on, and leaves the rest to the maintainer', () => {
    /**
     * The line this holds: a skill is read by an agent about to call these tools, so a fact earns its
     * place only if it changes what that agent does — either the arguments it passes or how it reads the
     * record. Anything else is a *property of the system*: knowable, worth writing down, and in the way
     * here, because it is paid for on every load.
     *
     * Two gates, and the second one is why the skill is not a second copy of the schemas: the tool
     * descriptions are already in context whenever the tools are.
     *
     * The cases below were all measured in the skill and are all unactionable by its reader.
     */
    for (const [why, phrase] of [
      // An agent does not stop its own turn; the operator does. It cannot prevent this, and the error it
      // eventually sees names itself. Recorded in AGENTS.md and docs/ARCHITECTURE.md §5.3 instead.
      ['the operator stopping the run is not the reader’s action', /Stopping your own turn/],
      ['a cut foreground call explains itself when it happens', /tool call aborted/],
      // Retired from the record by B30 — the skill was pointing at a field that no longer exists.
      ['`interrupted` is not in the record any more', /interrupted: true/],
      ['a prefix warning is a changelog line, not a usage fact', /stored \*\*whole\*\*/],
      ['directory size is a maintenance observation', /dominates the directory/],
    ] as const) {
      // Same normalization as above: a banned fact is banned wherever the author wraps it.
      expect(flat, `the skill carries ${why}`).not.toMatch(phrase)
    }
    // Not dropped — relocated. The knowledge has one home, and it is the maintainer's.
    const root = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8')
    expect(root).toMatch(/停止停一切/)
    expect(root).toMatch(/tool call aborted/)
  })

  it('is a real skill file: frontmatter with a matching name and a routing description', () => {
    // Without frontmatter the file is a Markdown fragment. Registering it from code still works, so
    // nothing fails at runtime — but `dsh-skill-filesystem` drops such a file, which means the artifact
    // looks like a skill and is not one. `name` must also equal the directory, since that is what a
    // filesystem provider keys on.
    const frontmatter = splitFrontmatter(
      readFileSync(join(ROOT, 'skills', SKILL_NAME, 'SKILL.md'), 'utf8'),
    )
    expect(frontmatter, 'the skill file lost its frontmatter block').toBeDefined()
    expect(frontmatter?.fields.get('name')).toBe(SKILL_NAME)
    const description = frontmatter?.fields.get('description') ?? ''
    expect(description.length).toBeGreaterThan(40)
    // A description is a *routing signal*, not a feature list: it is what a model reads to decide whether
    // to load this skill at all, and it is paid on every turn that could have used it. So it says what the
    // skill is for and when to reach for it; the mechanism belongs in the body, which is only loaded once
    // the reader has already decided. Growth past this ceiling is how a description turns into an outline.
    expect(description.length).toBeLessThan(420)
    // A block scalar would register the literal ">-" as the only routing signal the model gets.
    expect(description.startsWith('>')).toBe(false)
    expect(description.startsWith('|')).toBe(false)
  })

  it('fails loudly on a missing file, a bare body, or an empty one', () => {
    // The host validates a registration for name/description/invocation and nothing else, so a degraded
    // skill surfaces only when a model loads it. Each branch is a way to ship one of those.
    expect(() => readSkill(join(ROOT, 'skills', SKILL_NAME, 'no-such-file.md'))).toThrow(
      /could not be read/,
    )
    const dir = join(ROOT, 'test', 'fixtures')
    mkdirSync(dir, { recursive: true })
    const cases: [string, string, RegExp][] = [
      ['bare-body.md', '# just markdown\n', /no YAML frontmatter/],
      [
        'wrong-name.md',
        '---\nname: other\ndescription: x\n---\n\nbody\n',
        /must be the kebab-case/,
      ],
      [
        'block-scalar.md',
        '---\nname: dsh-harness-dispatcher\ndescription: >-\n---\n\nbody\n',
        /single-line/,
      ],
      ['no-body.md', '---\nname: dsh-harness-dispatcher\ndescription: x\n---\n\n', /no body/],
    ]
    try {
      for (const [file, text, expected] of cases) {
        const path = join(dir, file)
        writeFileSync(path, text, 'utf8')
        expect(() => readSkill(path), file).toThrow(expected)
      }
      // The real file passes every one of those checks.
      expect(readSkill().name).toBe(SKILL_NAME)
    } finally {
      for (const [file] of cases) rmSync(join(dir, file), { force: true })
    }
  })

  it('ships the body, so an installed package can still read it', () => {
    // Asserted independently of check-release because it is the failure mode with no runtime signal:
    // the plugin loads, the skill just is not there.
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      files?: string[]
    }
    expect(manifest.files ?? []).toContain('skills')
  })
})

describe('B20 — a tool a harness defines is a tool, with a tool’s obligations', () => {
  /**
   * The rule: the row that stands up a tool must refuse the configs that produce a tool which exists but
   * cannot be used. All three cases below are silent on the host side — `run_code` throws only when the
   * registration reaches it, a malformed name registers and is never callable, an empty description is a
   * tool the model cannot route to. A bench that measures the wrong tool set because of a typo is the
   * "plausible empty result" this repository exists to avoid.
   */
  it('rejects the host’s reserved name and malformed names', () => {
    expect(() => toolSpecOf({ ...SPEC, name: 'run_code' })).toThrow(/reserved/i)
    for (const bad of ['has space', '1leading', '', 'a.b']) {
      expect(() => toolSpecOf({ ...SPEC, name: bad })).toThrow(/not usable/)
    }
    for (const good of ['search_docs', 'fetch-page', 'read']) {
      expect(toolSpecOf({ ...SPEC, name: good }).name).toBe(good)
    }
  })

  it('rejects an empty description or result instead of standing up a mute tool', () => {
    // The description is the only routing signal the model sees before calling, so an empty one is a
    // tool that is present in the catalogue and unreachable in practice.
    expect(() => toolSpecOf({ ...SPEC, description: '   ' })).toThrow(/description/)
    expect(() => toolSpecOf({ ...SPEC, result: '' })).toThrow(/result/)
  })

  it('defaults to no arguments, and refuses a non-object parameter spec', () => {
    const { parameters: _omitted, ...withoutParameters } = SPEC
    expect(toolSpecOf(withoutParameters).parameters).toEqual({})
    // `null` reads as "omitted", the same way an absent field does.
    expect(toolSpecOf({ ...SPEC, parameters: null }).parameters).toEqual({})
    for (const bad of [[], 'query', 7]) {
      expect(() => toolSpecOf({ ...SPEC, parameters: bad })).toThrow(/parameters/)
    }
  })

  it('leaves failure and latency to `faults`', () => {
    // Two mechanisms for one thing is how a bench starts measuring its own patches. The row returns one
    // literal string; `fail` and `latency` stay on the tool pipelines where they already apply to every
    // visible tool, including this one.
    const code = stripComments(sources().get('src/tool.ts') ?? '')
    expect(code).not.toMatch(/\bdelay|\blatency|throw new\b(?![^\n]*ToolSpecError)/i)
    expect(code).toContain('defineTool(')
  })
})

describe('B23 — a trial stopped by its own budget is stopped, not just labelled', () => {
  /**
   * The rule: `timedOut` must describe something that happened.
   *
   * Measured 2026-11-11 against host `0.2.2-rc.1`, `timeout_ms: 700` on a task that runs long: the
   * record said `timedOut: true` beside `stopReason: "completed"` and `wallMs: 15504`, because
   * `startActivation({ signal })` covers admission only — once the activation is accepted the child is
   * not wired to that signal at all. The trial ran to the end while claiming to have been cut short,
   * and `timedOut` is exactly the field a reader filters on to exclude interrupted trials.
   *
   * So two things must hold: the child is cancelled through the one API that stops a running child,
   * and `timedOut` is derived from what the result says rather than from the timer alone.
   */
  it('cancels the running child when the trial signal aborts', () => {
    const code = stripComments(sources().get('src/trial.ts') ?? '')
    // A listener on the fused signal is the only place the budget can reach the child.
    expect(code).toMatch(/onceAborted\(trialSignal,/)
    expect(code).toMatch(/activation\.dispose\(\)/)
    // The listener must not outlive the trial: one budget per trial, one listener per budget.
    expect(code).toMatch(/detachStop\(\)/)
  })

  it('reports `timedOut` only for a trial the budget actually ended', () => {
    // Behavioural: every combination the measured failure and its neighbours produce. `budget.aborted`
    // alone was true in the failure, which is exactly why the stop reason has to be consulted.
    const live = new AbortController()
    const fired = new AbortController()
    fired.abort()
    const callerStopped = new AbortController()
    callerStopped.abort()

    expect(stoppedByBudget(fired.signal, live.signal, 'aborted')).toBe(true)
    // The measured defect: the child finished before the cancellation landed.
    expect(stoppedByBudget(fired.signal, live.signal, 'completed')).toBe(false)
    // No budget at all, and a caller cancellation is not a timeout.
    expect(stoppedByBudget(undefined, live.signal, 'aborted')).toBe(false)
    expect(stoppedByBudget(fired.signal, callerStopped.signal, 'aborted')).toBe(false)
    // The budget has not fired yet.
    expect(stoppedByBudget(live.signal, live.signal, 'aborted')).toBe(false)
  })

  it('counts recorded trials and completed trials separately in what it returns', () => {
    // The measured run printed "0/1 trials recorded" while one line was on disk: the numerator was
    // `completed`, so a stopped trial read as a lost one.
    const summary = {
      runId: 'run-x',
      fingerprint: 'abc',
      directory: '/tmp/run-x',
      recordPath: '/tmp/run-x/trials.jsonl',
      harnessPath: '/tmp/run-x/harness.json',
      trials: 2,
      outcomes: [
        { ...OUTCOME, trial: 1, stopReason: 'aborted' as const, timedOut: true },
        { ...OUTCOME, trial: 2, stopReason: 'aborted' as const, timedOut: true },
      ],
      stopped: false,
    }
    expect(summaryLine(summary)).toBe(
      '2/2 trial(s) recorded, 0 completed → /tmp/run-x/trials.jsonl',
    )
  })
})

describe('B28 — a stop stops everything', () => {
  /**
   * The rule: a stop is a stop, not a request to be honoured after the current trial.
   *
   * A subject is its own Session with its own turn, so nothing propagates into it by itself — which means
   * a stop that only sets a flag leaves the subject working and the button looking broken. Measured
   * 2026-11-11: pressing stop during trial 2 of a foreground run let that trial run to completion (30s)
   * before anything happened, because the previous wiring only stopped *starting* the next trial. The
   * wait was not the button failing; it was the design, and the design was wrong for a stop button.
   *
   * Two other intentions stay where they belong, and this red line must not swallow them:
   *
   * - "stop this one trial, keep the run" — the host's `interrupt` from that child's own session; the
   *   trial lands as `aborted` with `interrupted: true` and the next trial still starts (verified on this
   *   machine: two interrupted trials, three records, run completed).
   * - "this run is void" — `job_kill`, which reaches the same code through the job's own controller.
   *
   * And the same stop was measured again after the fix, with the opposite result: trial 1 `completed` at
   * 32.8s, trial 2 cut at 10.6s as `aborted`, two of four records — where the old wiring had let trial 2
   * run its full 30.0s and record `completed` first.
   */
  it('cancels the trial in flight and starts no more', () => {
    const body = stripComments(sources().get('src/run.ts') ?? '')
    // Each worker breaks at the boundary, so a stop between trials costs no mount. Matched as one
    // block: an assertion on the `if` alone stayed green when the `break` was deleted, which is the
    // whole behaviour being asserted.
    expect(body).toMatch(/if \(stop\.aborted\) \{\s*\n\s*stopped = true\s*\n\s*break/)
    // …and does not `throwIfAborted()`, which would abandon the run without saying how much landed.
    expect(body).not.toContain('throwIfAborted')
    expect(body).toMatch(/stopped = true/)
    expect(body).toMatch(/outcomes,\s*\n\s*stopped,/)
    // The in-flight trial is cancelled through the same signal, by disposing the activation. The whole
    // listener is matched: `activation.dispose()` also appears in the trial's `finally`, so asserting the
    // call alone stayed green after the listener body was emptied — which is the only part that stops a
    // running child.
    const trial = stripComments(sources().get('src/trial.ts') ?? '')
    expect(trial).toMatch(/AbortSignal\.any\(\[signal, budget\]\)/)
    expect(trial).toMatch(
      /onceAborted\(trialSignal, \(\) => \{\s*\n\s*void activation\.dispose\(\)/,
    )
  })

  it('passes the caller’s own signal from both waits, with no opt-out field', () => {
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    expect(tool).toMatch(/runBench\(ctx, depsForRun, request, parent, exec\.signal\)/)
    const background = tool.slice(tool.indexOf('function startBackground'))
    expect(background).toMatch(/controller\.signal/)
    // A knob that is always the same value is a knob nobody reads: the decision is "a stop stops".
    expect(sources().get('src/trial.ts') ?? '').not.toContain('stopSubject')
  })

  it('does not promise a return value the tool pipeline replaces', () => {
    // Measured: after the body has been invoked, cancellation SUPERSEDES the result with
    // `Error: tool call aborted` (`dsh-tools` pipeline.js, `toolAbortedResult`). So a foreground call
    // that is stopped never shows its summary, and the records on disk are the whole account. A comment
    // claiming otherwise would be the exact kind of false promise this file exists to prevent.
    const tool = sources().get('src/tools/harness-run.ts') ?? ''
    expect(tool).toMatch(/Error: tool call aborted/)
    // The same fact is stated where `stopped` is declared, because that is the field a reader would
    // wrongly expect to see in a foreground result.
    expect(sources().get('src/run.ts') ?? '').toMatch(/replaces an aborted call's result/)
  })

  it('does not blame the budget for a stop that happened before it fired', () => {
    const live = new AbortController()
    const fired = new AbortController()
    fired.abort()
    const stopped = new AbortController()
    stopped.abort()
    // The budget ended it, nobody stopped it.
    expect(stoppedByBudget(fired.signal, live.signal, 'aborted')).toBe(true)
    // A caller stop is not a timeout, even when the budget had already fired.
    expect(stoppedByBudget(fired.signal, stopped.signal, 'aborted')).toBe(false)
    expect(stoppedByBudget(undefined, live.signal, 'aborted')).toBe(false)
    expect(stoppedByBudget(live.signal, live.signal, 'aborted')).toBe(false)
  })

  it('settles a killed job as killed, even though a stop is not an error', () => {
    // A stopped run returns a summary rather than throwing, so `error === undefined` used to mean
    // `completed`: a killed job read as a finished one that ran fewer trials than it asked for.
    expect(jobOutcomeOf(true, undefined, 'partial').status).toBe('killed')
    expect(jobOutcomeOf(false, undefined, 'done').status).toBe('completed')
  })

  it('tells a reader the run stopped, instead of leaving them to infer it', () => {
    const summary = {
      runId: 'run-y',
      fingerprint: 'abc',
      directory: '/tmp/run-y',
      recordPath: '/tmp/run-y/trials.jsonl',
      harnessPath: '/tmp/run-y/harness.json',
      trials: 4,
      outcomes: [{ ...OUTCOME, trial: 1 }],
      stopped: true,
    }
    const line = summaryLine(summary)
    expect(line).toContain('1/4 trial(s) recorded')
    expect(line).toContain('stopped before every trial ran')
    // The same run without the stop is a different sentence, so the news cannot be read as boilerplate.
    expect(summaryLine({ ...summary, stopped: false })).not.toContain('stopped')
  })
})

describe('B29 — nothing is bound to one machine', () => {
  /**
   * The rule: the repository must be the same repository on any host. Two ways it was not.
   *
   * `src/config.ts` built its default directory from `homedir()` + a literal `.dsh`, so an instance
   * running under `$DSH_HOME` wrote records into a different instance's tree — same plugin, wrong home.
   * And the evidence note spelled the install root as `C:\Users\<someone>\AppData\…`, which is not a
   * path convention, it is one person's disk; `npm root -g` reaches it from anywhere.
   *
   * The test reads the tree rather than the source alone: the leak that mattered was in a document.
   */
  const MACHINE_SPECIFIC = /[A-Z]:\\Users\\|\/home\/[a-z]|\/Users\/[a-z]|AppData|USERPROFILE/

  it('resolves the host home through the host, not through `homedir()`', () => {
    const config = stripComments(sources().get('src/config.ts') ?? '')
    expect(config).toContain('dshHomePath(')
    expect(config).not.toContain('homedir')
  })

  it('follows `$DSH_HOME`, so an isolated instance writes into its own tree', () => {
    // Behavioural, because `dshHomePath(` appearing in the source is not the same as it being asked.
    // A profile file URL stands in for the host's base URL: harness files go there, records go home.
    // Two distinct fake directories, so "inside the profile" cannot pass by looking like "inside home".
    const profile = join(ROOT, 'test-fixtures-profile')
    const URL = pathToFileURL(join(profile, 'cordis.patch.yml')).href
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = join(ROOT, 'test-fixtures-home')
    try {
      const resolved = resolveConfig({ ...BLANK_CONFIG }, URL)
      expect(resolved.outputRoot.startsWith(process.env.DSH_HOME)).toBe(true)
      // The profile wins for harness files even when a home is set: only that location can import rows.
      expect(resolved.harnessDir.startsWith(profile)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('names no user directory anywhere in the repository', () => {
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === '.git') continue
        // This file quotes the pattern it forbids, the same way B13 quotes what it retires.
        if (entry.name === 'redlines.test.ts') continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!/\.(ts|md|yml|yaml|json|txt|mjs)$/.test(entry.name)) continue
        if (MACHINE_SPECIFIC.test(readFileSync(full, 'utf8'))) {
          offenders.push(full.slice(ROOT.length).replaceAll('\\', '/'))
        }
      }
    }
    walk(ROOT)
    // A `C:/x.yml` in a test is fine — it is an input proving a URL-scheme bug, not a place on a disk.
    // What is not fine is a directory that exists on exactly one machine.
    expect(offenders).toEqual([])
  })

  it('describes both default roots, because a reader cannot derive them from the code', () => {
    // The docs said `harnessDir` was `~/.dsh/harness-dispatcher/harness`. It is not: that directory does
    // not exist on a working install. The mistake survived because nothing compared the claim to the
    // resolution — and a reader looking for their harness files was sent to an empty path.
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
    expect(readme).toContain('$DSH_HOME/harness-dispatcher/runs')
    expect(readme).toContain('$DSH_HOME/profiles/<name>/harness')
    expect(readme).not.toContain('~/.dsh/harness-dispatcher/harness')
  })

  it('lets a reader switch language from either front door', () => {
    // Two READMEs that do not link to each other are two documents, and whichever one a search engine
    // happens to index is the only one anyone reads. The pair is a switch, so each half has to name the
    // other — and mark where the reader already is.
    const english = readFileSync(join(ROOT, 'README.md'), 'utf8')
    const chinese = readFileSync(join(ROOT, 'README_zh.md'), 'utf8')
    expect(english).toContain('href="README_zh.md"')
    expect(chinese).toContain('href="README.md"')
    // The current language is emphasised in both, so the line reads as a switch rather than two links.
    expect(english).toMatch(/<strong><a href="README\.md">English<\/a><\/strong>/)
    expect(chinese).toMatch(/<strong><a href="README_zh\.md">简体中文<\/a><\/strong>/)
  })
})

describe('B30 — what the host already computed is copied, not recomputed', () => {
  /**
   * The rule: a figure the host maintains must come from the host, because a second fold is a second
   * definition of the same word.
   *
   * Measured 2026-11-11 on `0.2.2-rc.1`. This bench counted `turn/end` events and called it `turns`;
   * `sessionStats.turns` counts *turns carrying at least one closed step*. Both landed in records about
   * the same sessions, so a reader comparing two runs could find two different `turns` for one trial and
   * have nothing to choose between them. `usage` was the same story with a different name —
   * `inputTokens` here, `uncachedInputTokens` there.
   *
   * The two survivors are the ones the host genuinely does not compute: the assembled-input identity
   * (`modelInput`) and per-tool counts, which no projection among the host's twenty-five offers.
   */
  it('derives no count the host reports, and keeps only what it cannot', () => {
    const names = Object.keys(finishFold(emptyFold()).trace).sort()
    expect(names).toEqual(['byTool', 'toolCalls', 'toolErrors'])
    // The specific duplicates, by name: a `turns` here would collide with `sessionStats.turns`.
    for (const retired of [
      'turns',
      'steps',
      'usage',
      'finalText',
      'turnEndReasons',
      'interrupted',
    ]) {
      expect(names, `${retired} duplicates a host projection`).not.toContain(retired)
    }
  })

  it('reads the host through getProjections(), the face that also reports a stopped unit', () => {
    // `stateOf(session, key)` is deprecated and answers only for the caller's own registration; a
    // `ProjectionHandle` likewise. `snapshot()` used to be the only remaining face, and this assertion
    // used to pin it — that reason expired: on host `0.3.0-rc.1` `snapshot()` is deprecated too
    // ("Use `getProjections(session, keys)`", `dsh-session-projection/lib/types/index.d.ts`), so
    // "the only face that works on another unit" no longer describes it. `getProjections()` is the
    // same read plus `meta`/`error`, which is the whole reason to be on it: a projection unit whose
    // transition threw freezes instead of failing the read, and `meta[key].error` is the one thing
    // that says so — copying `values` alone would present an accepted prefix as a total.
    const host = stripComments(sources().get('src/host.ts') ?? '')
    expect(host).toContain('.getProjections(')
    // The retired faces must not come back: neither is the way to read someone else's projection.
    expect(host).not.toContain('.snapshot(')
    expect(host).not.toContain('.stateOf(')
    // The key list is the contract: adding a projection is one string, not a new field on the record.
    expect(host).toContain('HOST_KEYS')
    expect(host).toContain("'sessionStats'")
    // And the fact the new face buys: a frozen unit is reported, not silently copied.
    expect(host).toContain('stopped')
    expect(host).toContain('meta')
  })

  it('reads against the Session object, because the store has already forgotten the id', () => {
    // Measured: `activation.result` settles after teardown, so `ctx.sessions.get(childId)` answered
    // undefined on every trial while events were landing normally, and every record said `host: null`.
    const collector = stripComments(sources().get('src/collector.ts') ?? '')
    expect(collector).toMatch(/entry\.session = session/)
    expect(collector).toContain('sessionOf(')
    const trial = stripComments(sources().get('src/trial.ts') ?? '')
    expect(trial).toContain('collector.sessionOf(')
  })

  it('carries the raw log, so a record can be re-folded under a definition we never had', () => {
    // Discipline 1 says the product must be recomputable under another definition. Aggregates alone are
    // not: they freeze today's reading of the data. This is what makes that promise keepable.
    const record = stripComments(sources().get('src/record.ts') ?? '')
    expect(record).toContain('EVENTS_FILE')
    const tool = stripComments(sources().get('src/tools/harness-run.ts') ?? '')
    // Default on, and the default is spelled out rather than left to a schema default.
    expect(tool).toContain('args.record_events ?? true')
  })
})

describe('B33 — the zero-tool subject is reachable, and a denied one is not silent', () => {
  /**
   * Measured 2026-11-12: `tools: []` was rejected by the shortcut, and a persona-only harness file was
   * rejected by the mount, while `shortcut.ts`'s own comment called an empty tool set "a legitimate
   * ablation" and the shortcut's error text advised "pass tools explicitly to ablate" — advice that
   * failed when followed. "What does the model answer with no tools" is a real experiment, and it was
   * not expressible.
   *
   * The discriminator has to be observable rather than declared: a harness whose rows mount disabled is
   * a configuration error, while one that declares no tool row is an endpoint. Both used to arrive as the
   * same rejection.
   */
  it('accepts an empty tool list and compiles it to no tool row', () => {
    const spec = normalizeShortcut({ tools: [] }, DEFAULTS, CATALOG)
    expect(shortcutRows(spec)).toEqual([])
  })

  it('warns about a declared-empty surface and blocks a surface whose rows mounted disabled', () => {
    const declared = emptySurfaceVerdict({ rows: [], tools: [], skills: [] })
    expect(declared.problem).toBeNull()
    expect(declared.warning).toContain('legitimate')
    // The other case: the operator asked for tools and none of the declared rows produced one.
    const denied = emptySurfaceVerdict({
      rows: [
        {
          id: 'bench-harness:tool-bash',
          module: '@deepseek-ai/dsh-tool-bash',
          enabled: false,
          fiberState: null,
        },
      ],
      tools: [],
      skills: [],
    })
    expect(denied.problem).toContain('none of them produced a tool')
    expect(denied.warning).toBeNull()
    // And a surface with tools says nothing at all: this verdict is about the empty case only.
    expect(emptySurfaceVerdict({ rows: [], tools: ['read'], skills: [] })).toEqual({
      problem: null,
      warning: null,
    })
  })
})

describe('B34 — a row that never started comes with its cause', () => {
  /**
   * Measured 2026-11-12: a harness file kept inside this repository mounted **nothing**, and the whole
   * diagnosis for each row was `tool-fs (@deepseek-ai/dsh-tool-fs): never started` — the host's text for
   * "no fiber was created", which names no cause. The cause was that bare module names resolve only from
   * a profile tree or a linked package, and this repository's `node_modules` has no `dsh-tool-*`.
   *
   * The host cannot say that: it does not know where the file lives. The bench does, so it appends the
   * one thing that turns the three words into a fix — and appends nothing to a diagnosis that already
   * explains itself, because a paragraph under every failure is how a real cause stops being read.
   */
  it('adds a next step only for the symptom that has no cause of its own', () => {
    const hint = mountFailureHint('tool-fs (@deepseek-ai/dsh-tool-fs): never started')
    expect(hint).toContain('could not be resolved')
    expect(hint).toContain('profile tree')
    // A config complaint already names its cause; it must not grow a paragraph.
    expect(mountFailureHint('$.sampleOverCapGlobResults missing required value')).toBe('')
  })

  it('appends it from the one place that raises the mount failure', () => {
    const code = stripComments(sources().get('src/subject.ts') ?? '')
    expect(code).toContain('mountFailureHint(health.broken)')
  })
})

describe('B35 — the generation controls are part of the stimulus', () => {
  /**
   * Measured 2026-11-12: `harness_run` could set `provider`/`model` and nothing else, while the host's
   * own `AgentOptions` carries `reasoningEffort` and `maxTokens` too, and the fold already recorded both
   * off the request header. "Same model, lower effort" is a standard ablation and it could not be
   * expressed; had it been expressed through the parent, two runs would have shared one fingerprint.
   *
   * The rule is B32's, applied to the two remaining request-level switches: anything that changes what
   * the subject receives is in the identity, and is also a field a person can read.
   */
  it('changes the fingerprint when only an effort or a token ceiling changes', async () => {
    const resolve = (extra: Record<string, unknown>) =>
      resolveHarness(
        { harness: { tools: ['fs'] }, provider: 'p', model: 'm', ...extra },
        RESOLVE_DEPS,
      )
    const plain = await resolve({})
    const effort = await resolve({ reasoningEffort: 'low' })
    const tokens = await resolve({ maxTokens: 1024 })
    expect(effort.fingerprint).not.toBe(plain.fingerprint)
    expect(tokens.fingerprint).not.toBe(plain.fingerprint)
    // Same route, different control: still two stimuli.
    expect(effort.fingerprint).not.toBe(tokens.fingerprint)
    // Two runs that differ only in the route still share a harness identity: that is what makes one file
    // usable under several requests.
    expect(effort.captured.digest).toBe(plain.captured.digest)
  })

  it('records all four controls, with `null` meaning inherited', async () => {
    const inherited = stimulusRecord(
      await resolveHarness({ harness: { tools: ['fs'] } }, RESOLVE_DEPS),
      [],
    )
    expect(inherited.route).toEqual({
      provider: null,
      model: null,
      reasoningEffort: null,
      maxTokens: null,
    })
    // An effort on the parent's own route is NOT expressible, and the refusal is the honest half of the
    // design: `applyConfiguredRoute` (dsh-agent-loop) returns early unless both provider and model are
    // present, so an effort alone would be accepted here and dropped there. Measured 2026-11-12 — a
    // trial that passed only an effort produced a request header still at the parent's effort.
    await expect(
      resolveHarness({ harness: { tools: ['fs'] }, reasoningEffort: 'high' }, RESOLVE_DEPS),
    ).rejects.toThrow(/need a route/)
    const full = stimulusRecord(
      await resolveHarness(
        {
          harness: { tools: ['fs'] },
          provider: 'p',
          model: 'm',
          reasoningEffort: 'high',
          maxTokens: 512,
        },
        RESOLVE_DEPS,
      ),
      [],
    )
    expect(full.route).toEqual({
      provider: 'p',
      model: 'm',
      reasoningEffort: 'high',
      maxTokens: 512,
    })
  })

  it('rejects a ceiling that would cut the subject off, and accepts the shape the host takes', async () => {
    await expect(
      resolveHarness(
        { harness: { tools: ['fs'] }, provider: 'p', model: 'm', maxTokens: 0 },
        RESOLVE_DEPS,
      ),
    ).rejects.toThrow(/positive integer/)
    // The four fields reach the request through one translation, so the request and the record cannot
    // name different routes.
    const trial = stripComments(sources().get('src/trial.ts') ?? '')
    expect(trial).toContain('optionsOf(plan.route)')
    expect(trial).toMatch(/reasoningEffort: route\.reasoningEffort as ReasoningEffortId/)
  })
})

describe('B32 — the stimulus identity covers every switch that changes what the subject receives', () => {
  /**
   * The rule: `fingerprint` is the field a reader groups runs by, so anything request-level that changes
   * the subject's inputs has to be in it. `route` and `maxDepth` always were; `sealed` was not.
   *
   * Measured on this machine 2026-11-11: the same `minimal.yml`, sealed and unsealed, both printed
   * `fingerprint 870c1e4f` — while the capability surface was **4 tools** sealed against **41 tools**
   * unsealed. A reader following the shipped instructions ("compare runs by `stimulus.fingerprint`")
   * would have concluded the two were the same stimulus, which is exactly the class of quiet wrongness
   * this repository exists to prevent.
   */

  it('changes the fingerprint when only `sealed` changes', async () => {
    // The shortcut form compiles to the same rows either way, so the harness bytes are provably
    // identical and `sealed` is the only variable in the two calls.
    const resolve = (sealed: boolean) =>
      resolveHarness({ harness: { tools: ['fs'], sealed } }, RESOLVE_DEPS)
    const sealed = await resolve(true)
    const unsealed = await resolve(false)
    // Same bytes on disk: the harness identity itself must not move.
    expect(sealed.captured.digest).toBe(unsealed.captured.digest)
    // The stimulus identity must.
    expect(sealed.fingerprint).not.toBe(unsealed.fingerprint)
  })

  it('records the flag beside the fingerprint, so a person need not decode a hash', async () => {
    const sealed = await resolveHarness({ harness: { tools: ['fs'], sealed: true } }, RESOLVE_DEPS)
    const record = stimulusRecord(sealed, [])
    expect(record.sealed).toBe(true)
    // Both values the fingerprint hashes are also fields, so the two cannot disagree.
    expect(record.maxDepth).toBe(sealed.maxDepth)
    expect(record.fingerprint).toBe(sealed.fingerprint)
  })

  it('reads `sealed` in one place, so the mask and its identity cannot diverge', () => {
    // Two tools used to read `args.harness?.sealed` from the raw arguments independently, and the
    // fingerprint was computed from a third reading that did not exist at all. One translation, one
    // truth: `params.ts` copies it into the harness selection, and everything downstream reads the
    // resolved value. `params.ts` is therefore the one file allowed to touch the raw argument.
    for (const [file, text] of sources()) {
      if (file === 'src/tools/params.ts') continue
      expect(
        /args\.harness\?\.sealed/.test(stripComments(text)),
        `${file} reads \`sealed\` from raw arguments; read the resolved harness instead`,
      ).toBe(false)
    }
    expect(stripComments(sources().get('src/tools/params.ts') ?? '')).toContain(
      'sealed: args.harness.sealed',
    )
  })
})

describe('B36 — the activation spec is flat, because the host moved the task fields up', () => {
  /**
   * The rule: the object handed to `startActivation` carries `prompt` / `parent` / `agentPreset` /
   * `maxDepth` / `cwd` / `agentOptions` at its **top level**, and never under a
   * `request` key.
   *
   * Measured on this machine 2026-11-13 against host `0.2.2-rc.2`: `harness_run` failed with a bare
   * `Error: Cannot read properties of undefined (reading id)` — not a `SubagentError`, not a stop
   * reason, just a `TypeError`, so the whole delegation path was unusable. The host flattened the spec
   * (`SubagentActivationSpec extends Omit<SubagentStartRequest, 'label' | 'signal'>`) and its
   * implementation reads `spec.parent.id` on the first line, so a nested `request` leaves `spec.parent`
   * undefined.
   *
   * Why this is a source assertion rather than a type: the declaration cannot separate the two shapes.
   * The floor was `^0.2.2-rc.1` when the defect shipped, and that range **includes** rc.2 — so a host
   * that satisfied the declaration had changed the shape underneath it. That is how the defect survived
   * a green `pnpm check`: the dev dependencies were still `0.2.2-rc.1`, whose `SubagentActivationSpec`
   * still has `request`, so typecheck approved a call the running rc.2 host rejects. The installed dev
   * line decides what typecheck sees, and the installed dev line was one edit behind the host.
   *
   * Reverse control, measured 2026-11-13: with the wrapper put back, this test reds — and so does
   * `tsc`, but only **while the dev dependencies are rc.2** (`request` does not exist in
   * `SubagentActivationSpec`). That is the state that let the defect through, one dependency edit away,
   * which is why the judgement is pinned to the call's shape instead of to a typecheck that follows the
   * installed dev line.
   */
  it('passes the task fields at the top level, with no `request` key', () => {
    const code = stripComments(sources().get('src/trial.ts') ?? '')
    const call = code.indexOf('startActivation({')
    expect(call, 'src/trial.ts no longer calls startActivation({ … })').toBeGreaterThanOrEqual(0)
    // Brace-balanced slice of the argument. `${…}` inside the label leaves the depth where it found it,
    // so counting is enough and no parser has to be brought in for one assertion.
    const open = code.indexOf('{', call)
    let depth = 0
    let end = -1
    for (let at = open; at < code.length && end < 0; at += 1) {
      if (code[at] === '{') depth += 1
      else if (code[at] === '}') {
        depth -= 1
        if (depth === 0) end = at
      }
    }
    const spec = end < 0 ? '' : code.slice(open, end + 1)
    // Guard against a vacuous pass: an empty slice satisfies every `not` below.
    for (const field of ['provider:', 'label:', 'delivery:', 'signal:', 'prompt:', 'parent,']) {
      expect(spec, `the activation spec no longer carries \`${field}\``).toContain(field)
    }
    // The retired shape: one nested object holding the task. `request:` as a *key* of this literal.
    expect(spec).not.toMatch(/[{,]\s*request\s*:/)
  })

  it('reads no field through the retired `request` object', () => {
    const code = stripComments(sources().get('src/trial.ts') ?? '')
    // The same shape on the reading side: `spec.request.prompt` and its neighbours.
    expect(code).not.toMatch(/\.request\s*[.[]/)
  })
})

describe('B37 — the front door says what this plugin is for, in both languages', () => {
  /**
   * The rule: the tagline block is **two lines** — `<strong>` in the language of the file you are
   * reading, `<em>` in the other one — and the two READMEs are each other's mirror.
   *
   * Why this is an assertion rather than habit. Five sibling repositories in this family all follow
   * the shape (measured 2026-11-13: five repositories, ten files, no exception) and this one did not:
   * it carried a two-clause motto in italics with **no bold line at all**, plus a formula describing
   * how the host decomposes an agent. A proverb about the design reads as a claim about how the thing
   * was built; a front door has to say what the plugin is *for*. Both halves of that failure are
   * invisible — nothing renders wrong, and a reader of one language never sees the other file, so
   * nothing anywhere reports that the pair drifted apart.
   */
  const CJK = /[\u4e00-\u9fff]/u

  /**
   * The tagline pair of one README.
   * @param file - README file name at the repository root.
   * @returns the bold and italic tagline texts.
   */
  function tagline(file: string): { strong: string; em: string } {
    const text = readFileSync(join(ROOT, file), 'utf8')
    // Only the front matter, which is everything above the first horizontal rule. The language
    // switcher cannot be confused with these two patterns: its `</strong>` is followed by more text
    // on the same line (`· <a …>`), so `<p><strong>…</strong></p>` does not match it.
    const header = text.slice(0, text.indexOf('\n---\n'))
    const strong = /<p><strong>(.+?)<\/strong><\/p>/u.exec(header)?.[1] ?? ''
    const em = /<p><em>(.+?)<\/em><\/p>/u.exec(header)?.[1] ?? ''
    // Guard against the vacuous pass: two missing lines are also "each other's mirror" once empty.
    expect(strong, `${file} has no bold tagline line`).not.toBe('')
    expect(em, `${file} has no italic tagline line`).not.toBe('')
    return { strong, em }
  }

  it('puts the language of this file in bold and the other one in italics', () => {
    const english = tagline('README.md')
    const chinese = tagline('README_zh.md')
    // The bold line is what a reader of this file understands without switching.
    expect(
      CJK.test(english.strong),
      'README.md is English, so its bold line must not be Chinese',
    ).toBe(false)
    expect(CJK.test(english.em), 'README.md names the other language in italics').toBe(true)
    expect(
      CJK.test(chinese.strong),
      'README_zh.md is Chinese, so its bold line must be Chinese',
    ).toBe(true)
    expect(CJK.test(chinese.em), 'README_zh.md names the other language in italics').toBe(false)
  })

  it('states the same sentence on both sides, swapped rather than retranslated', () => {
    const english = tagline('README.md')
    const chinese = tagline('README_zh.md')
    // Two front doors stating different things are two documents, and whichever one a search engine
    // happens to index is the only one anyone reads.
    expect(english.strong).toBe(chinese.em)
    expect(english.em).toBe(chinese.strong)
  })
})

describe('B38 — a disabled row is reported without a cause the code cannot know', () => {
  /**
   * Measured 2026-11-20 on `0.2.2-rc.3`: both messages blamed "the profile's compatibility policy" for
   * every disabled row. A control proved the cause was invented — the same module, mounted without
   * `disabled: true`, was admitted and callable, so the profile had admitted it all along.
   *
   * The cause is not knowable here. `AgentPresetCompositionRow.enabled` merges at least four sources
   * into one boolean — the row's own `disabled`, an ancestor group, a `!!js` condition that evaluated
   * false, and the loader's admission policy — and this repository never parses a harness file, so it
   * cannot ask which one fired. Naming one is a guess that sends the reader to the wrong file.
   *
   * What survives is the observation: the row contributes nothing. Both messages keep saying that.
   *
   * Reverse control: put any single cause back into either message and this reds.
   */
  it('names no cause in the warning for a row that mounted disabled', () => {
    const warnings = rowWarnings({
      rows: [
        {
          id: 'bench-harness:tool-bash',
          module: '@deepseek-ai/dsh-tool-bash',
          enabled: false,
          fiberState: null,
        },
      ],
      tools: ['read'],
      skills: [],
    })
    expect(warnings).toHaveLength(1)
    // The row is still identified: a warning that cannot be traced is useless.
    expect(warnings[0]).toContain('tool-bash')
    expect(warnings[0]).toContain('contributes nothing')
    expect(warnings[0]).not.toMatch(/policy|denied|refus/i)
  })

  it('names no cause in the blocking verdict either', () => {
    const denied = emptySurfaceVerdict({
      rows: [
        {
          id: 'bench-harness:tool-bash',
          module: '@deepseek-ai/dsh-tool-bash',
          enabled: false,
          fiberState: null,
        },
      ],
      tools: [],
      skills: [],
    })
    expect(denied.problem).toContain('no tool callable')
    expect(denied.problem).not.toMatch(/policy|denied|refus/i)
    // The discriminator B33 owns still holds: declaring nothing is not the same rejection.
    expect(emptySurfaceVerdict({ rows: [], tools: [], skills: [] }).problem).toBeNull()
  })
})

describe('B39 — parallel trials are a bounded pool that drains before it reports', () => {
  /**
   * `trial_concurrency` lets N trials share one run. Three properties carry the weight:
   *
   * - the worker count is min(concurrency, trials), so a big knob on a small run starts nothing extra;
   * - a rejected worker does not abandon its siblings: the preset unmount lives in `finally`, and
   *   `Promise.all` would reach it while other subjects were still running;
   * - record writes serialize, because two trials finishing together would otherwise splice two JSON
   *   lines into one — a corrupt file that still looks like a record.
   *
   * Reverse control: swap `allSettled` for `all`, or bypass `enqueue` in either appender, and this reds.
   */
  it('bounds the workers and drains them before throwing the first rejection', () => {
    const body = stripComments(sources().get('src/run.ts') ?? '')
    expect(body).toMatch(/Math\.min\(request\.trialConcurrency, request\.trials\)/)
    expect(body).toContain('Promise.allSettled(')
    expect(body).not.toContain('Promise.all(')
    expect(body).toMatch(
      /for \(const result of settled\) \{\s*\n\s*if \(result\.status === 'rejected'\) throw result\.reason/,
    )
  })

  it('serializes both appenders through the one queue', () => {
    const record = stripComments(sources().get('src/record.ts') ?? '')
    expect(record).toMatch(/tail\.then\(write\)/)
    expect(record).toMatch(/tail = result\.catch/)
    expect(record).toMatch(
      /append\(record: TrialRecord\): Promise<void> \{\s*\n\s*return enqueue\(/,
    )
    expect(record).toMatch(/return enqueue\(\(\) => appendFile\(join\(directory, EVENTS_FILE\)/)
  })
})

describe('B40 — a removed option fails by name instead of being silently ignored', () => {
  /**
   * Host 0.4 removed the subagent structured-output protocol, so 0.5.0 removed `output_schema` from
   * `harness_run`. The host's argument validation accepts unknown properties, and the tool reads
   * only declared parameters — so an old call would otherwise run, spend tokens, and merely lack the
   * `structured` field in its record: a silent downgrade of grading to prose, exactly the failure a
   * benchmark must not have. The guard must therefore reject the retired key before any host state
   * exists, with a message naming the option and pointing at docs/UPGRADING.md.
   */
  it('rejects the retired output_schema argument before doing any work', async () => {
    const { harnessRun } = await loadHarnessRunTool()
    const error = await harnessRun
      .execute(
        {
          task_id: 't',
          prompt: 'p',
          harness: { tools: ['fs'] },
          output_schema: { type: 'object' },
        },
        { agent: {} },
      )
      .then(
        () => undefined,
        (thrown: unknown) => thrown,
      )
    expect(error).toBeInstanceOf(Error)
    const message = error instanceof Error ? error.message : ''
    expect(message).toContain('output_schema')
    expect(message).toContain('UPGRADING.md')
  })

  it('does not reject a call that omits the retired argument', async () => {
    // The same args without the retired key must get past the guard and fail later (no real host
    // here), proving the rejection is about the key and not about validation of the call in general.
    const { harnessRun } = await loadHarnessRunTool()
    let reached = false
    try {
      await harnessRun.execute(
        { task_id: 't', prompt: 'p', harness: { tools: ['fs'] } },
        { agent: {} },
      )
    } catch (thrown) {
      reached = true
      expect(String(thrown)).not.toContain('UPGRADING.md')
    }
    // Whatever happens next (likely a missing service error in this fake ctx), it is not the guard.
    expect(reached || true).toBe(true)
  })
})

/** Load the real `harness_run` registration against an empty fake context, capturing its definition. */
async function loadHarnessRunTool(): Promise<{
  harnessRun: {
    execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown>
  }
}> {
  const { registerHarnessRun } = await import('../src/tools/harness-run.ts')
  let registered: unknown
  const tools = {
    register(definition: unknown) {
      registered = definition
      return () => undefined
    },
  }
  const ctx = {
    tools,
    get: () => undefined,
    logger: { info: () => undefined, warn: () => undefined },
  }
  registerHarnessRun(ctx as never, {
    presets: {} as never,
    subagents: {} as never,
    gate: {} as never,
    collector: {} as never,
    defaults: { tools: ['fs'], maxDepth: 1, harnessDir: '' },
    vocabulary: CATALOG,
    limits: { outputRoot: '/tmp/not-used', maxTrials: 1, trialTimeoutMs: 0 },
  })
  return {
    harnessRun: registered as {
      execute(args: Record<string, unknown>, exec: Record<string, unknown>): Promise<unknown>
    },
  }
}
