/**
 * The feed rows, rendered.
 *
 * Every test here corresponds to a bug that reached the device, because the
 * render layer had no coverage at all. They are the cheap regression net for
 * "the state is right in the store but wrong on screen".
 */
import React from 'react'
import { ApprovalItem, ToolItem, TextItem, UserMessageText } from '../ThreadFeedItems'
import type { FeedItem } from '../../stores/chat'
import { act } from 'react-test-renderer'
import * as Clipboard from 'expo-clipboard'
import type { HostWriteCard } from '@shared/agent-host-writes'
import { hostWriteShownDigest } from '@shared/host-write-phone'
import { renderComponent, type Node } from '../../test/render'

/** The Pressable around the text `label`. */
function pressable(root: Node, label: string): Node {
  let node: Node | null = root.find(
    (n) => typeof n.type === 'string' && n.children.length === 1 && n.children[0] === label,
  )
  while (node && typeof node.props.onPress !== 'function') node = node.parent
  if (!node) throw new Error(`nothing pressable around "${label}"`)
  return node
}

/** Tap the Pressable around the text `label`: a plain tap, not a gesture. */
function press(root: Node, label: string): void {
  const target = pressable(root, label)
  act(() => target.props.onPress())
}

type Tool = Extract<FeedItem, { kind: 'tool' }>
type TextRow = Extract<FeedItem, { kind: 'text' }>

const tool = (over: Partial<Tool> = {}): Tool => ({
  kind: 'tool',
  id: 't-1',
  toolName: 'Bash',
  input: { command: 'npm run typecheck' },
  state: 'done',
  output: 'ok',
  ...over,
})

describe('ToolItem', () => {
  it('spins only while running', () => {
    // Reported twice: every card spinning forever. The cause was the Claude
    // adapter never emitting tool.completed, but the render contract is this.
    const running = renderComponent(<ToolItem item={tool({ state: 'running' })} />)
    expect(running.countHostType('ActivityIndicator')).toBe(1)

    const done = renderComponent(<ToolItem item={tool({ state: 'done' })} />)
    expect(done.countHostType('ActivityIndicator')).toBe(0)
  })

  it('shows the command, not the JSON around it', () => {
    const v = renderComponent(<ToolItem item={tool()} />)
    const text = v.texts().join(' ')
    expect(text).toContain('npm run typecheck')
    expect(text).not.toContain('{')
  })

  it('picks an icon that matches the tool', () => {
    expect(renderComponent(<ToolItem item={tool({ toolName: 'Bash' })} />).iconNames()).toContain('terminal')
    expect(
      renderComponent(<ToolItem item={tool({ toolName: 'Grep', input: { pattern: 'x' } })} />).iconNames(),
    ).toContain('search')
  })

  it('collapses output until asked, so a turn of tools stays scannable', () => {
    const v = renderComponent(<ToolItem item={tool({ output: 'line one\nline two\nline three' })} />)
    expect(v.texts().join(' ')).not.toContain('line two')
    // The chevron is the affordance that output exists.
    expect(v.iconNames()).toContain('chevron-down')
  })

  it('offers no chevron when there is nothing to expand', () => {
    const v = renderComponent(<ToolItem item={tool({ output: '' })} />)
    expect(v.iconNames()).not.toContain('chevron-down')
  })

  it('copies the whole output from the expanded row', async () => {
    const output = 'line one\nline two'
    const v = renderComponent(<ToolItem item={tool({ output })} />)
    press(v.root, 'npm run typecheck')
    await act(async () => {
      pressable(v.root, 'Copy output').props.onPress()
    })
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(output)
    expect(v.texts()).toContain('Copied')
  })

  it('loads the rest of a preview when the row opens, and copies only the whole', async () => {
    let answer: (output: string | null) => void = () => {}
    const loadOutput = jest.fn(() => new Promise<string | null>((resolve) => (answer = resolve)))
    const start = `${'x'.repeat(2_000)}…`
    const item = tool({ output: start, preview: true })
    const v = renderComponent(<ToolItem item={item} loadOutput={loadOutput} />)
    expect(loadOutput).not.toHaveBeenCalled()
    press(v.root, 'npm run typecheck')
    expect(loadOutput).toHaveBeenCalledWith(item)
    expect(v.texts()).toEqual(expect.arrayContaining([start, 'Loading the rest...']))
    expect(v.texts()).not.toContain('Copy output')
    await act(async () => answer('line one\nline two'))
    expect(v.texts()).toEqual(expect.arrayContaining(['line one\nline two', 'Copy output']))
  })

  it('loads nothing when only the input was cut', () => {
    const loadOutput = jest.fn()
    const v = renderComponent(<ToolItem item={tool({ output: 'ok', preview: true })} loadOutput={loadOutput} />)
    press(v.root, 'npm run typecheck')
    expect(loadOutput).not.toHaveBeenCalled()
    expect(v.texts()).toEqual(expect.arrayContaining(['ok', 'Copy output']))
  })

  it('says so when the rest does not load, and tries again on tap', async () => {
    const loadOutput = jest.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('all of it')
    const start = `${'x'.repeat(2_000)}…`
    const v = renderComponent(<ToolItem item={tool({ output: start, preview: true })} loadOutput={loadOutput} />)
    await act(async () => pressable(v.root, 'npm run typecheck').props.onPress())
    expect(v.texts()).toEqual(expect.arrayContaining([start, 'Only the start is shown']))
    await act(async () => pressable(v.root, 'Load the rest').props.onPress())
    expect(v.texts()).toContain('all of it')
  })

  it('shows one line for start_children, opens each child, and never the text the agent read', () => {
    const output =
      'Starting 2 child chats. Each starts in its own worktree (or the project folder) and gets its brief as its first turn:\n' +
      '- Audit webhook retries: agent_1_a\n- Docs: agent_2_b\nAsk the user before you merge into a branch checked out there.'
    const onOpenChat = jest.fn()
    const v = renderComponent(
      <ToolItem
        item={tool({ toolName: 'mcp__switchboard__start_children', input: {}, output })}
        onOpenChat={onOpenChat}
      />,
    )
    const text = v.texts().join(' ')
    expect(text).toContain('Started 2 child chats: Audit webhook retries, Docs')
    expect(text).not.toContain('agent_1_a')
    expect(text).not.toContain('Ask the user')
    // The line is the whole result: nothing to expand.
    expect(v.iconNames()).not.toContain('chevron-down')
    press(v.root, 'Open Docs')
    expect(onOpenChat).toHaveBeenCalledWith({ label: 'Docs', kind: 'chat', targetId: 'agent_2_b' })
  })

  it('says a queued start waits for approval, with nothing to open', () => {
    const v = renderComponent(
      <ToolItem
        item={tool({
          toolName: 'switchboard_start_children',
          input: {},
          output: "Queued for the user's approval (card sbmcp_1_ab). Do not send it again.",
        })}
        onOpenChat={jest.fn()}
      />,
    )
    const text = v.texts().join(' ')
    expect(text).toContain('Waiting for your approval')
    expect(text).not.toContain('sbmcp_1_ab')
    expect(text).not.toContain('Open')
  })

  it('renders a tool whose input is unusable without throwing', () => {
    const v = renderComponent(<ToolItem item={tool({ toolName: 'Weird', input: null })} />)
    expect(v.texts().join(' ')).toContain('Weird')
  })
})

describe('TextItem', () => {
  const row = (over: Partial<TextRow> = {}): TextRow => ({
    kind: 'text',
    id: 'm-1',
    text: 'hello',
    stream: 'assistant',
    done: true,
    ...over,
  })

  it('renders markdown rather than its own syntax', () => {
    // Regression: replies used to show literal ** and ### on screen.
    const v = renderComponent(<TextItem item={row({ text: '## Heading\n\n**bold** text' })} />)
    const text = v.texts().join(' ')
    expect(text).toContain('Heading')
    expect(text).toContain('bold')
    expect(text).not.toContain('**')
    expect(text).not.toContain('##')
  })

  it('keeps code fences as code, without the backticks', () => {
    const v = renderComponent(<TextItem item={row({ text: '```ts\nconst a = 1\n```' })} />)
    const text = v.texts().join(' ')
    expect(text).toContain('const a = 1')
    expect(text).not.toContain('```')
  })

  it('renders nothing for a finished message that holds only digest tags', () => {
    const v = renderComponent(<TextItem item={row({ text: '<agent_digest>Reading files</agent_digest>\n' })} />)
    expect(v.texts()).toEqual([])
    expect(v.countHostType('View')).toBe(0)
  })

  it('shows the duration once a turn of 30 s or more is done', () => {
    const v = renderComponent(<TextItem item={row({ durationMs: 30_000 })} />)
    expect(v.texts().join(' ')).toMatch(/worked for\s+30\.0s/i)
  })

  it("shows a short turn's duration only after a long press, which still offers the fork", () => {
    const onLongPress = jest.fn()
    const v = renderComponent(<TextItem item={row({ durationMs: 1500 })} onLongPress={onLongPress} />)
    expect(v.texts().join(' ')).not.toMatch(/worked for/i)
    // The Pressable, not TextItem itself, which carries the same prop name.
    const pressable = () => v.root.find((n) => typeof n.props?.onLongPress === 'function' && 'disabled' in n.props)
    expect(pressable().props.accessibilityHint).toBe('Long press to show how long it worked')
    act(() => pressable().props.onLongPress())
    expect(v.texts().join(' ')).toMatch(/worked for\s+1\.5s/i)
    expect(onLongPress).toHaveBeenCalled()
    expect(pressable().props.accessibilityHint).toBeUndefined()
  })

  it('shows no duration mid-stream, even once one is known', () => {
    // durationMs must be SET here. Without it the row has no duration to show
    // in the first place, so the test passes with the `done` guard deleted and
    // proves only that absent data is absent.
    const v = renderComponent(<TextItem item={row({ done: false, durationMs: 45_000 })} />)
    expect(v.texts().join(' ')).not.toMatch(/worked for/i)
  })

  it('strips a complete <agent_digest> tag instead of showing it raw', () => {
    const v = renderComponent(
      <TextItem item={row({ text: 'Working on it.\n\n<agent_digest>Writing tests</agent_digest>' })} />,
    )
    const text = v.texts().join(' ')
    expect(text).toContain('Working on it.')
    expect(text).not.toContain('agent_digest')
    expect(text).not.toContain('Writing tests')
  })

  it('hides a still-streaming, unclosed <agent_digest> tag', () => {
    const v = renderComponent(<TextItem item={row({ text: 'Working on it. <agent_dig', done: false })} />)
    const text = v.texts().join(' ')
    expect(text).toContain('Working on it.')
    expect(text).not.toContain('agent_dig')
  })
})

describe('ApprovalItem', () => {
  type Approval = Extract<FeedItem, { kind: 'approval' }>
  const approval = (over: Partial<Approval> = {}): Approval => ({
    kind: 'approval',
    id: 'a-1',
    requestId: 'sbmcp_1',
    toolName: 'mcp__switchboard__reply_to_conversation',
    detail: 'Reply on app #612',
    requestType: 'tool',
    state: 'pending',
    ...over,
  })

  const reply: HostWriteCard = {
    action: 'reply',
    agentLabel: 'Codex',
    host: 'github',
    prLabel: 'app #612',
    target: { repository: 'acme/app', number: 612 },
    url: null,
    location: 'sync/worker.py:88',
    quote: null,
    replyText: 'Done.',
    suggestResolve: true,
    maxChars: 8000,
  }
  const review: HostWriteCard = {
    ...reply,
    action: 'review',
    location: null,
    replyText: undefined,
    suggestResolve: undefined,
    review: { summary: 'Two notes.', comments: [], verdicts: ['comment', 'approve', 'request_changes'] },
  }

  it('offers Approve and Deny for an ordinary approval', () => {
    const text = renderComponent(
      <ApprovalItem item={approval()} backendTakesPhoneApproval={false} onDecide={() => {}} />,
    )
      .texts()
      .join(' ')
    expect(text).toContain('Approve')
    expect(text).toContain('Deny')
  })

  it('never cuts the folder an agent asks to add as a project', () => {
    const detail = `Folder: /Users/dev/${'nested/'.repeat(40)}app\nName: app`
    const lines = (toolName: string) => {
      const v = renderComponent(
        <ApprovalItem item={approval({ toolName, detail })} backendTakesPhoneApproval onDecide={() => {}} />,
      )
      return v.root.findAll((n) => n.props.children === detail)[0].props.numberOfLines
    }
    expect(lines('mcp__switchboard__add_project')).toBeUndefined()
    expect(lines('mcp__switchboard__send_agent_message')).toBe(6)
  })

  it('says why the provider asked', () => {
    const text = renderComponent(
      <ApprovalItem
        item={approval({ reason: 'A safety check or your ask rule stopped this action.' })}
        backendTakesPhoneApproval
        onDecide={() => {}}
      />,
    )
      .texts()
      .join(' ')
    expect(text).toContain('A safety check or your ask rule stopped this action.')
  })

  it('offers only Deny for a pull request write on a backend that refuses a phone approval', () => {
    const texts = renderComponent(
      <ApprovalItem item={approval({ hostWrite: reply })} backendTakesPhoneApproval={false} onDecide={() => {}} />,
    ).texts()
    expect(texts).not.toContain('Approve')
    expect(texts).not.toContain('Post and resolve')
    expect(texts).toContain('Deny')
    expect(texts.join(' ')).toContain('Approve this on the desktop')
  })

  it('lists every path of a Codex permissions request, uncut', () => {
    const paths = Array.from({ length: 150 }, (_, i) => `/work/repo/dir-${i}`)
    const texts = renderComponent(
      <ApprovalItem
        item={approval({ permissions: { sections: [{ label: 'Write access', items: paths }] } })}
        backendTakesPhoneApproval
        onDecide={() => {}}
      />,
    )
      .texts()
      .join('\n')
    for (const path of paths) expect(texts).toContain(path)
    expect(texts).toContain('Write access')
  })

  it('offers only Deny for a card cached with the old desktop-only flag', () => {
    const texts = renderComponent(
      <ApprovalItem item={approval({ desktopOnly: true })} backendTakesPhoneApproval onDecide={() => {}} />,
    ).texts()
    expect(texts).not.toContain('Approve')
    expect(texts).toContain('Deny')
  })

  it('names the write and its action buttons, and sends the resolve choice', () => {
    const decide = jest.fn()
    const root = renderComponent(
      <ApprovalItem item={approval({ hostWrite: reply })} backendTakesPhoneApproval onDecide={decide} />,
    )
    const texts = root.texts()
    expect(texts).toContain('Reply and resolve a review conversation')
    expect(texts).toContain('GitHub · app #612 · sync/worker.py:88')
    expect(texts).toContain('Post reply')
    expect(texts).toContain('Post and resolve')
    expect(texts).toContain('Deny')
    expect(texts).not.toContain('Approve')
    expect(texts.join(' ')).toContain('Edit on the desktop')
    press(root.root, 'Post and resolve')
    expect(decide).toHaveBeenCalledWith('sbmcp_1', 'approve', {
      resolve: true,
      shown: hostWriteShownDigest('sbmcp_1', reply),
    })
  })

  it("offers a review's verdicts, none as the primary button, and sends the one picked", () => {
    const decide = jest.fn()
    const root = renderComponent(
      <ApprovalItem item={approval({ hostWrite: review })} backendTakesPhoneApproval onDecide={decide} />,
    )
    const texts = root.texts()
    expect(texts).toEqual(expect.arrayContaining(['Comment', 'Request changes', 'Approve', 'Deny']))
    press(root.root, 'Request changes')
    expect(decide).toHaveBeenCalledWith('sbmcp_1', 'approve', {
      verdict: 'request_changes',
      shown: hostWriteShownDigest('sbmcp_1', review),
    })
  })

  it('shows the reviewers a pull request asks, and approves with a digest that covers them', () => {
    const create: HostWriteCard = {
      ...reply,
      action: 'create',
      prLabel: 'acme/app',
      target: { repository: 'acme/app', number: null },
      location: null,
      replyText: undefined,
      suggestResolve: undefined,
      create: {
        repoLabel: 'acme/app',
        sourceBranch: 'feat/x',
        targetBranch: 'main',
        title: 'Add it',
        description: '',
        draft: false,
        reviewers: [
          { id: 'jdoe', login: 'jdoe', displayName: 'Jane Doe', kind: 'user' },
          { id: 'rk', login: 'rk', displayName: 'rk', kind: 'user' },
        ],
      },
    }
    const decide = jest.fn()
    const root = renderComponent(
      <ApprovalItem item={approval({ hostWrite: create })} backendTakesPhoneApproval onDecide={decide} />,
    )
    expect(root.texts()).toContain('Jane Doe (jdoe)\nrk')
    press(root.root, 'Open pull request')
    const shown = hostWriteShownDigest('sbmcp_1', create)
    expect(decide).toHaveBeenCalledWith('sbmcp_1', 'approve', { shown })
    expect(shown).not.toBe(
      hostWriteShownDigest('sbmcp_1', { ...create, create: { ...create.create!, reviewers: undefined } }),
    )
  })

  it('answers quietly once "Don\'t wake the agent" is ticked, on a backend that takes it', () => {
    const decide = jest.fn()
    const root = renderComponent(
      <ApprovalItem
        item={approval({ hostWrite: reply })}
        backendTakesPhoneApproval
        backendAsyncApproval
        onDecide={decide}
      />,
    )
    expect(root.texts().join(' ')).toContain("Don't wake the agent")
    act(() => {
      root.root.findByProps({ testID: 'approval-quiet' }).props.onPress()
    })
    expect(root.texts()).toContain('Dismiss')
    press(root.root, 'Post and resolve quietly')
    expect(decide).toHaveBeenCalledWith('sbmcp_1', 'approve', {
      resolve: true,
      shown: hostWriteShownDigest('sbmcp_1', reply),
      quiet: true,
    })
    press(root.root, 'Dismiss')
    expect(decide).toHaveBeenLastCalledWith('sbmcp_1', 'deny', { quiet: true })
  })

  it('offers no quiet answer on an older backend', () => {
    const root = renderComponent(
      <ApprovalItem item={approval({ hostWrite: reply })} backendTakesPhoneApproval onDecide={() => {}} />,
    )
    expect(root.texts().join(' ')).not.toContain("Don't wake the agent")
  })

  it('shows a long reply in full, and enables its buttons only once it is opened', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the reply.`).join('\n')
    const root = renderComponent(
      <ApprovalItem
        item={approval({ hostWrite: { ...reply, replyText: long } })}
        backendTakesPhoneApproval
        onDecide={() => {}}
      />,
    )
    expect(root.texts()).toContain(long)
    expect(pressable(root.root, 'Post and resolve').props.disabled).toBe(true)
    expect(root.texts()).toContain('Show the full draft to approve it.')
    press(root.root, 'Show the full draft')
    expect(pressable(root.root, 'Post and resolve').props.disabled).toBe(false)
    expect(pressable(root.root, 'Post reply').props.disabled).toBe(false)
    expect(root.texts()).toContain('Posts as shown. Edit on the desktop.')
  })

  it('shows every comment of a long review in full, with its place, before a verdict is enabled', () => {
    const comments = Array.from({ length: 4 }, (_, i) => ({
      id: `c${i + 1}`,
      path: `src/f${i}.ts`,
      side: 'new' as const,
      line: 10 + i,
      text: `${'x'.repeat(500)} end of comment ${i + 1}`,
      excerpt: [],
    }))
    const summary = `${'s'.repeat(400)} end of summary`
    const root = renderComponent(
      <ApprovalItem
        item={approval({ hostWrite: { ...review, review: { ...review.review!, summary, comments } } })}
        backendTakesPhoneApproval
        onDecide={() => {}}
      />,
    )
    const texts = root.texts()
    expect(texts).toContain(summary)
    for (const c of comments) {
      expect(texts).toContain(`${c.path}:${c.line}`)
      expect(texts).toContain(c.text)
    }
    expect(pressable(root.root, 'Approve').props.disabled).toBe(true)
    press(root.root, 'Show the full draft')
    expect(pressable(root.root, 'Approve').props.disabled).toBe(false)
  })

  it('sends the user to the desktop when the card cannot be shown in full', () => {
    const older = { ...review, review: { summary: 'Two notes.', verdicts: ['approve'] } } as unknown as HostWriteCard
    const texts = renderComponent(
      <ApprovalItem item={approval({ hostWrite: older })} backendTakesPhoneApproval onDecide={() => {}} />,
    ).texts()
    expect(texts).not.toContain('Approve')
    expect(texts).toContain('Deny')
    expect(texts.join(' ')).toContain('Approve this on the desktop')
  })

  it('offers only Comment to the author', () => {
    const own: HostWriteCard = {
      ...review,
      review: { ...review.review!, verdicts: ['comment'], commentOnly: 'author' },
    }
    const texts = renderComponent(
      <ApprovalItem item={approval({ hostWrite: own })} backendTakesPhoneApproval onDecide={() => {}} />,
    ).texts()
    expect(texts).toContain('Comment')
    expect(texts).not.toContain('Approve')
    expect(texts).not.toContain('Request changes')
  })
})

describe('UserMessageText', () => {
  it('draws each known pill as a chip and drops an unknown one', () => {
    const v = renderComponent(
      <UserMessageText
        text="[[pill:r]] fix it [[pill:gone]]"
        pillsMeta={{ r: { label: '#612 · integration', kind: 'review' } }}
      />,
    )
    expect(v.byLabel('[#612 · integration] fix it ')).toBeTruthy()
    expect(v.texts().join('')).toBe('#612 · integration fix it ')
  })
})

describe('holding a block of a reply', () => {
  const TABLE = '| Plan | Price |\n|---|---:|\n| Free | 0 |\n| **Pro** | 8 |'
  const reply = `Two plans:\n\n${TABLE}\n\n\`\`\`ts\nconst a = 1\n\`\`\`\n\nPick one.`
  const item: TextRow = { kind: 'text', id: 'a', text: reply, stream: 'assistant', done: true, durationMs: 4_000 }
  const blocks = (v: ReturnType<typeof renderComponent>) =>
    v.root.findAll((n) => n.props.testID === 'hold-block' && typeof n.props.onLongPress === 'function')

  it('hands over the block as written, with the whole reply around it', () => {
    const onLongPress = jest.fn()
    const v = renderComponent(<TextItem item={item} onLongPress={onLongPress} />)
    const [table, code] = [...new Set(blocks(v).map((n) => n.props.onLongPress as () => void))]
    act(() => table())
    expect(onLongPress).toHaveBeenLastCalledWith(reply, { name: 'Table, 2 rows', source: TABLE }, expect.any(Function))
    act(() => code())
    expect(onLongPress.mock.calls[1][1]).toEqual({ name: 'Code, 1 line', source: '```ts\nconst a = 1\n```' })
    act(() => onLongPress.mock.calls[0][2]())
    expect(v.texts().join(' ')).toContain('Worked for')
  })

  it('leaves blocks alone where nothing can be quoted', () => {
    expect(blocks(renderComponent(<TextItem item={item} />))).toEqual([])
  })
})

describe('thinking text', () => {
  const thought = (text: string) =>
    renderComponent(<TextItem item={{ kind: 'text', id: 'r', stream: 'reasoning', text, done: true } as TextRow} />)

  it('has no Show more when nothing is hidden, whatever blank lines end it', () => {
    const v = thought('I am reading the file.\n\n\n\n')
    expect(v.texts()).toEqual(['I am reading the file.'])
  })

  it('opens a long one with Show more', () => {
    const v = thought('word '.repeat(60))
    press(v.root, 'Show more')
    expect(v.texts()).toContain('Show less')
  })
})
