import { useMemo, type JSX } from 'react'
import { parseReadOutput, parseSearchOutput, toolKindOf } from '@shared/tool-results'
import { createRendererLogger } from '../../../logger'
import { CommandOutput } from './CommandOutput'
import { FileReadResult } from './FileReadResult'
import { SearchResults } from './SearchResults'

const log = createRendererLogger('chat:tool-results')

function parseInput(input: string): unknown {
  if (!input.trim()) return {}
  try {
    return JSON.parse(input)
  } catch (error) {
    // Streaming input arrives as partial JSON; the views then read no input fields.
    log.debug('tool input is not JSON', { error })
    return {}
  }
}

export interface ToolResultBodyProps {
  name: string
  /** The tool input as a JSON string; may be invalid while it streams. */
  input: string
  output?: string
  isError?: boolean
  running?: boolean
}

/**
 * The typed view of a tool's result: search hits, a file excerpt, or
 * terminal output. Null when the tool has no typed view or its output does
 * not parse, so the caller shows its raw body instead.
 */
export function ToolResultBody({ name, input, output, isError, running }: ToolResultBodyProps): JSX.Element | null {
  const kind = toolKindOf(name)
  const view = useMemo(() => {
    if (!output || !output.trim()) return null
    if (kind === 'command') return { type: 'command' as const }
    if (isError) return null
    if (kind === 'search') {
      const result = parseSearchOutput(output, parseInput(input))
      return result ? { type: 'search' as const, result } : null
    }
    if (kind === 'read') {
      const result = parseReadOutput(output, parseInput(input))
      return result ? { type: 'read' as const, result } : null
    }
    return null
  }, [kind, input, output, isError])

  if (!view || !output) return null
  if (view.type === 'command') return <CommandOutput output={output} running={running} />
  if (view.type === 'search') return <SearchResults result={view.result} />
  return <FileReadResult {...view.result} />
}
