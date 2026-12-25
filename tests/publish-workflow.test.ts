import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '..')
const workflow = readFileSync(join(ROOT, '.github/workflows/publish-lib.yml'), 'utf8').split('\n')

/** The `run: |` script of the step named `name`, dedented. */
const runScript = (name: string) => {
  const step = workflow.findIndex((line) => line.trim() === `- name: ${name}`)
  const run = workflow.findIndex((line, i) => i > step && line.trim() === 'run: |')
  const indent = workflow[run + 1].search(/\S/)
  const body: string[] = []
  for (const line of workflow.slice(run + 1)) {
    if (line.trim() !== '' && line.search(/\S/) < indent) break
    body.push(line.slice(indent))
  }
  return body.join('\n')
}

const jobIf = (job: string) => {
  const lines = workflow.slice(workflow.indexOf(`  ${job}:`))
  return lines.find((line) => line.startsWith('    if: '))!.slice('    if: '.length)
}

type Needs = Record<string, { result: 'success' | 'failure' | 'skipped'; outputs: Record<string, string> }>

/** Whether GitHub runs a job with this `if:`. One without a status function gets an implicit `success() &&`. */
const jobRuns = (condition: string, needs: Needs) => {
  const expression = /\b(?:always|success|failure|cancelled)\(\)/.test(condition) ? condition : `success() && (${condition})`
  const success = () => Object.values(needs).every((job) => job.result === 'success')
  return Boolean(new Function('needs', 'always', 'success', `return ${expression}`)(needs, () => true, success))
}

/** Runs the Publish step as GitHub does, with an `npm` that prints `npmOutput` and exits `npmCode`. */
const publishStep = (npmOutput: string, npmCode: number) => {
  const dir = mkdtempSync(join(tmpdir(), 'sh-publish-step-'))
  try {
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'npm.out'), `${npmOutput}\n`)
    writeFileSync(join(dir, 'bin/npm'), `#!/bin/sh\n/bin/cat '${join(dir, 'npm.out')}'\nexit ${npmCode}\n`, { mode: 0o755 })
    writeFileSync(join(dir, 'step.sh'), runScript('Publish'))
    const res = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', join(dir, 'step.sh')], {
      env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, GITHUB_OUTPUT: join(dir, 'output'), RUNNER_TEMP: dir, VERSION: '0.1.2' },
      encoding: 'utf8',
    })
    return { status: res.status, output: existsSync(join(dir, 'output')) ? readFileSync(join(dir, 'output'), 'utf8') : '' }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('publish-lib workflow', () => {
  it('marks the version published when npm takes it', () => {
    expect(publishStep('+ @banou/sh@0.1.2', 0)).toEqual({ status: 0, output: 'published=true\n' })
  })

  it('marks the version published when a re-run finds npm already took it', () => {
    const res = publishStep('npm error You cannot publish over the previously published versions: 0.1.2.', 1)
    expect(res).toEqual({ status: 0, output: 'published=true\n' })
  })

  it('holds without publishing when npm still processes an earlier upload', () => {
    const res = publishStep('npm error 409 Conflict - Cannot publish over previously staged version "0.1.2"', 1)
    expect(res).toEqual({ status: 0, output: 'held=true\n' })
  })

  it('fails on any other npm error', () => {
    expect(publishStep('npm error code E403', 1)).toEqual({ status: 1, output: '' })
  })

  it('tags a version npm took even when a confirm step after it failed', () => {
    const needs: Needs = { check: { result: 'success', outputs: {} }, publish: { result: 'failure', outputs: { published: 'true' } } }
    expect(jobRuns(jobIf('tag'), needs)).toBe(true)
  })

  it('does not tag when npm did not take the version in this run', () => {
    const check = { result: 'success' as const, outputs: {} }
    expect(jobRuns(jobIf('tag'), { check, publish: { result: 'success', outputs: { held: 'true' } } })).toBe(false)
    expect(jobRuns(jobIf('tag'), { check, publish: { result: 'failure', outputs: {} } })).toBe(false)
    expect(jobRuns(jobIf('tag'), { check, publish: { result: 'skipped', outputs: {} } })).toBe(false)
  })

  it('fetches distro, uploads all of dist, uses release environment, and pins @fkn/sign@0.0.24', () => {
    const raw = workflow.join('\n')
    expect(raw).toContain('run: npm run fetch-distro')
    expect(raw).toContain('path: dist\n')
    expect(raw).toContain('environment: release')
    expect(raw).toContain('@fkn/sign@0.0.24 release')
    expect(raw).toContain('@fkn/sign@0.0.24 verify')
    expect(raw).not.toContain('@fkn/sign@0.0.19')
  })
})
