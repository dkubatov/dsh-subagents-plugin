#!/usr/bin/env node
/**
 * Check the npm dist-tags tracked by compatibility.json.
 *
 * Exit codes:
 *   0 - no drift
 *   1 - upstream dist-tag drift detected (report written)
 *   2 - invalid input or network/registry failure
 *
 * Usage:
 *   node tools/check-upstream-releases.mjs
 *   node tools/check-upstream-releases.mjs --json --report report.md
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_MATRIX = resolve(ROOT, 'compatibility.json')

function parseArgs(argv) {
  const options = { json: false, report: undefined, matrix: DEFAULT_MATRIX }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--report' || arg === '--matrix') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a path`)
      i += 1
      if (arg === '--report') options.report = value
      else options.matrix = value
    }
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function packageUrl(name) {
  return `https://registry.npmjs.org/${encodeURIComponent(name).replace('%2F', '/')}`
}

async function readPackument(name) {
  const response = await fetch(packageUrl(name), {
    headers: { accept: 'application/json', 'user-agent': 'dsh-subagents-plugin-upstream-watch/1' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
  const body = await response.json()
  if (typeof body !== 'object' || body === null || typeof body['dist-tags'] !== 'object' || body['dist-tags'] === null || Array.isArray(body['dist-tags'])) {
    throw new Error(`${name}: response has no dist-tags`)
  }
  return body
}

function shortVersion(value) {
  return typeof value === 'string' && value.length > 0 ? value : '—'
}

function buildReport(matrix, checkedAt, packages) {
  const drift = []
  const rows = []
  for (const [key, tracked] of Object.entries(matrix.tracked ?? {})) {
    const actual = packages[key]?.['dist-tags'] ?? {}
    const expected = tracked.distTags ?? {}
    for (const tag of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
      const wanted = expected[tag]
      const got = actual[tag]
      const changed = wanted !== got
      if (changed) drift.push({ packageKey: key, package: tracked.package, tag, expected: wanted ?? null, actual: got ?? null })
      rows.push({ key, package: tracked.package, tag, expected: wanted ?? null, actual: got ?? null, changed })
    }
  }
  const report = {
    schemaVersion: 1,
    checkedAt,
    drift,
    packages: Object.fromEntries(Object.entries(packages).map(([key, body]) => [key, body['dist-tags'] ?? {}])),
    rows,
    targets: matrix.channels ?? {},
  }
  return report
}

function markdown(report) {
  const lines = [
    '# Upstream DSH release drift',
    '',
    `Checked at: ${report.checkedAt}`,
    '',
  ]
  if (report.drift.length === 0) {
    lines.push('No tracked npm dist-tag changes detected.', '')
  } else {
    lines.push('Tracked npm dist-tag changes were detected:', '')
    lines.push('| Package | Tag | Tracked | Current |')
    lines.push('|---|---|---|---|')
    for (const d of report.drift) {
      lines.push(`| \`${d.package}\` | \`${d.tag}\` | \`${shortVersion(d.expected)}\` | \`${shortVersion(d.actual)}\` |`)
    }
    lines.push('')
  }
  lines.push('## Current tags', '', '| Package | Tag | Version |', '|---|---|---|')
  for (const row of report.rows) {
    lines.push(`| \`${row.package}\` | \`${row.tag}\` | \`${shortVersion(row.actual)}\` |`)
  }
  lines.push('')
  lines.push('## Compatibility targets', '')
  for (const [channel, target] of Object.entries(report.targets)) {
    const plugin = target.plugin === null ? 'not assigned' : `\`${target.plugin}\``
    lines.push(`- **${channel}**: DSH \`${target.dsh}\`, plugin ${plugin}, status \`${target.status}\``)
  }
  lines.push('')
  if (report.drift.length > 0) {
    lines.push('Action: update `compatibility.json` after verifying the new host or upstream plugin on the `next` branch; do not publish a prerelease as `latest` before a live test.')
    lines.push('')
  }
  return lines.join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: node tools/check-upstream-releases.mjs [--json] [--report <path>] [--matrix <path>]')
    return 0
  }
  let matrix
  try {
    matrix = JSON.parse(await readFile(options.matrix, 'utf8'))
  } catch (error) {
    console.error(`Cannot read compatibility matrix: ${error.message}`)
    return 2
  }
  const tracked = matrix.tracked ?? {}
  const names = Object.entries(tracked)
  if (names.length === 0) {
    console.error('compatibility.json has no tracked packages')
    return 2
  }
  let packages
  try {
    packages = Object.fromEntries(await Promise.all(names.map(async ([key, item]) => {
      if (typeof item?.package !== 'string' || item.package.length === 0) throw new Error(`${key}: missing package name`)
      return [key, await readPackument(item.package)]
    })))
  } catch (error) {
    console.error(`Upstream check failed: ${error.message}`)
    return 2
  }
  const report = buildReport(matrix, new Date().toISOString(), packages)
  const body = markdown(report)
  if (options.report !== undefined) {
    await writeFile(options.report, body, 'utf8')
  }
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else console.log(body)
  return report.drift.length > 0 ? 1 : 0
}

main().then(code => { process.exitCode = code }, error => {
  console.error(`Upstream check failed: ${error.message}`)
  process.exitCode = 2
})
