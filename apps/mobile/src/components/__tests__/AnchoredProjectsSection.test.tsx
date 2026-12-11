/**
 * Calm presentation rules on iOS Home's AnchoredProjectsSection:
 * - Single-machine projects render no resting machine badge on project or chat rows.
 * - Multi-machine projects render a quiet machine subtitle and plain-text chat machine labels.
 * - No per-row moon/asleep icons; multiple link suggestions collapse into one dismissible line.
 */
import React from 'react'
import { act } from 'react-test-renderer'
import { AnchoredProjectsSection } from '../AnchoredProjectsSection'
import { renderComponent } from '../../test/render'
import { useConnectionsStore } from '../../stores/connections'
import { useSavedProjectsStore } from '../../stores/saved-projects'
import { useProjectLinksStore } from '../../stores/project-links'
import { useProjectVisibilityStore } from '../../stores/project-visibility'

beforeEach(() => {
  useConnectionsStore.setState({
    configs: [
      {
        id: 'mac',
        label: 'Work Mac',
        kind: 'ws',
        url: 'ws://127.0.0.1:8765',
        reportedAlwaysOn: false,
      },
      {
        id: 'vm',
        label: 'Build VM',
        kind: 'ws',
        url: 'ws://127.0.0.1:8766',
        reportedAlwaysOn: true,
      },
    ],
    status: { mac: 'disconnected', vm: 'connected' },
    projectAnchorSupported: { mac: true, vm: true },
  })
  useSavedProjectsStore.setState({
    byConnection: {
      mac: {
        workspaces: [],
        projects: [
          {
            path: '/Users/alice/switchboard',
            name: 'switchboard',
            identity: {
              canonicalKey: 'github.com/tejasnafde/switchboard',
              originKey: 'github.com/tejasnafde/switchboard',
              anchorId: null,
              isGit: true,
            },
            sessions: [
              {
                id: 'c-mac',
                source: 'claude-code',
                title: 'Polish sidebar',
                startedAt: 2000,
                messageCount: 2,
                filePath: '',
              },
            ],
          },
          {
            path: '/Users/alice/solo',
            name: 'solo',
            identity: {
              canonicalKey: 'github.com/alice/solo',
              originKey: 'github.com/alice/solo',
              anchorId: null,
              isGit: true,
            },
            sessions: [
              {
                id: 'c-solo',
                source: 'claude-code',
                title: 'Solo task',
                startedAt: 1500,
                messageCount: 1,
                filePath: '',
              },
            ],
          },
          {
            path: '/Users/alice/Notes',
            name: 'Notes',
            identity: { canonicalKey: null, originKey: null, anchorId: null, isGit: false },
            sessions: [],
          },
          {
            path: '/Users/alice/Scratch',
            name: 'Scratch',
            identity: { canonicalKey: null, originKey: null, anchorId: null, isGit: false },
            sessions: [],
          },
        ],
      },
      vm: {
        workspaces: [],
        projects: [
          {
            path: '/srv/switchboard',
            name: 'switchboard',
            identity: {
              canonicalKey: 'github.com/tejasnafde/switchboard',
              originKey: 'github.com/tejasnafde/switchboard',
              anchorId: null,
              isGit: true,
            },
            sessions: [
              {
                id: 'c-vm',
                source: 'codex',
                title: 'Run release gate',
                startedAt: 1800,
                messageCount: 1,
                filePath: '',
              },
            ],
          },
          {
            path: '/home/alice/notes',
            name: 'notes',
            identity: { canonicalKey: null, originKey: null, anchorId: null, isGit: false },
            sessions: [],
          },
          {
            path: '/home/alice/scratch',
            name: 'scratch',
            identity: { canonicalKey: null, originKey: null, anchorId: null, isGit: false },
            sessions: [],
          },
        ],
      },
    },
  })
  useProjectLinksStore.setState({ links: [] })
  useProjectVisibilityStore.setState({ hiddenMachineIds: [], hiddenAnchorKeys: [] })
})

describe('AnchoredProjectsSection calm presentation', () => {
  it('shows machine badges only for multi-machine projects and never per-row asleep icons', () => {
    const view = renderComponent(<AnchoredProjectsSection onOpenChat={jest.fn()} />)
    const hostByTestId = (id: string) => view.root.findAll((n) => typeof n.type === 'string' && n.props.testID === id)

    // Multi-machine project carries its quiet machine subtitle; single-machine projects do not.
    expect(hostByTestId('project-machines-git:github.com/tejasnafde/switchboard')).toHaveLength(1)
    expect(hostByTestId('project-machines-git:github.com/alice/solo')).toHaveLength(0)

    // Expand both switchboard (multi-machine) and solo (single-machine asleep).
    const buttons = view.root.findAll(
      (n) =>
        typeof n.type !== 'string' &&
        n.props.accessibilityRole === 'button' &&
        typeof n.props.onLongPress === 'function',
    )
    act(() => {
      buttons[0]?.props.onPress()
      buttons[1]?.props.onPress()
    })

    // Multi-machine chats show plain machine labels; single-machine chats do not.
    expect(hostByTestId('chat-machine-c-mac')).toHaveLength(1)
    expect(hostByTestId('chat-machine-c-vm')).toHaveLength(1)
    expect(hostByTestId('chat-machine-c-solo')).toHaveLength(0)

    // No per-row moon/asleep icons or always-visible ellipsis buttons on rows.
    expect(view.iconNames()).not.toContain('moon-outline')
    expect(view.iconNames()).not.toContain('ellipsis-horizontal')
  })

  it('collapses multiple link suggestions into one dismissible line', () => {
    const view = renderComponent(<AnchoredProjectsSection onOpenChat={jest.fn()} />)
    const suggestionNodes = view.root.findAll(
      (n) =>
        typeof n.type === 'string' &&
        typeof n.props.testID === 'string' &&
        n.props.testID.startsWith('link-suggestion-'),
    )
    expect(suggestionNodes).toHaveLength(1)
    expect(view.texts()).toContain('Link "Notes"? (+1 more)')
  })
})
