#!/usr/bin/env node
// Reads OSV-Scanner's JSON output and decides the dependency-scan check.
//
//   node scripts/osv-gate.mjs osv-results.json
//
// A known malicious package (an OSV id or alias starting with `MAL-`, from the
// OpenSSF malicious-packages feed) fails the check. Ordinary advisories are
// listed but do not fail it yet (docs/security.md). A missing or unreadable
// results file fails, so a scanner crash cannot pass as a clean scan.

import { appendFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Flattens OSV-Scanner v2 JSON into one row per package and advisory. */
export function findings(report) {
  const rows = []
  for (const result of report.results ?? []) {
    const source = result.source?.path ?? '?'
    for (const entry of result.packages ?? []) {
      const pkg = entry.package ?? {}
      for (const vuln of entry.vulnerabilities ?? []) {
        const ids = [vuln.id, ...(vuln.aliases ?? [])]
        rows.push({
          source,
          name: pkg.name,
          version: pkg.version,
          id: vuln.id,
          malicious: ids.some((id) => typeof id === 'string' && id.startsWith('MAL-')),
        })
      }
    }
  }
  return rows
}

function main(file) {
  let report
  try {
    report = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`::error::No usable OSV-Scanner results in ${file}: ${err.message}`)
    process.exit(1)
  }
  const rows = findings(report)
  const malicious = rows.filter((row) => row.malicious)
  const lines = rows.map(
    (row) => `| ${row.malicious ? 'MALICIOUS' : 'advisory'} | ${row.id} | ${row.name}@${row.version} | ${row.source} |`,
  )
  const summary = [
    `### OSV-Scanner: ${malicious.length} malicious, ${rows.length - malicious.length} advisories`,
    '',
    ...(rows.length ? ['| Kind | Id | Package | Lockfile |', '| --- | --- | --- | --- |', ...lines] : ['No findings.']),
    '',
  ].join('\n')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  for (const row of malicious) {
    console.error(`::error::${row.name}@${row.version} (${row.source}) is a known malicious package: ${row.id}`)
  }
  process.exit(malicious.length ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2] ?? 'osv-results.json')
}
