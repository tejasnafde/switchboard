/**
 * Renders lib/markdown's block list with RN primitives. Code blocks scroll
 * horizontally rather than wrap.
 */
import React, { memo, useMemo } from 'react'
import { Alert, Linking, ScrollView, StyleSheet, Text, View } from 'react-native'
import { splitVisualBlocks } from '@shared/chat-visuals'
import { codexDirectivesToMarkdown } from '@shared/codex-directives'
import { localFileLinkPath } from '@shared/local-file-link'
import { parseMarkdown, type Block, type Inline } from '../lib/markdown'
import { heldCode, heldTable, heldVisual } from '../lib/held-part'
import { ChatVisual } from './ChatVisual'
import { HoldBlock } from './HoldBlock'
import { MessageText, TextMenuContext } from './MessageText'
import { ReplyPicture } from './ReplyPicture'
import { HtmlLiveCard, type MarkdownThread } from './HtmlLiveCard'
import { colors, radius, space, type } from '../theme'

function renderInlines(nodes: Inline[], keyPrefix = ''): React.ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}${i}`
    switch (node.kind) {
      case 'text':
        return <MessageText key={key}>{node.text}</MessageText>
      case 'code':
        return (
          <MessageText key={key} style={styles.codeSpan}>
            {node.text}
          </MessageText>
        )
      case 'strong':
        return (
          <MessageText key={key} style={styles.strong}>
            {renderInlines(node.children, `${key}.`)}
          </MessageText>
        )
      case 'em':
        return (
          <MessageText key={key} style={styles.em}>
            {renderInlines(node.children, `${key}.`)}
          </MessageText>
        )
      case 'strike':
        return (
          <MessageText key={key} style={styles.strike}>
            {renderInlines(node.children, `${key}.`)}
          </MessageText>
        )
      case 'link':
        return (
          <MessageText
            key={key}
            style={styles.link}
            onPress={() => {
              // A file the agent wrote lives on the computer, not the phone: say where.
              const filePath = localFileLinkPath(node.href)
              if (filePath) {
                Alert.alert('This file is on the computer', filePath)
                return
              }
              void Linking.openURL(node.href).catch(() => {
                // A malformed href from an agent is not worth an alert.
              })
            }}
          >
            {renderInlines(node.children, `${key}.`)}
          </MessageText>
        )
    }
  })
}

const HEADING_STYLE = [styles_h(1), styles_h(2), styles_h(3), styles_h(4), styles_h(5), styles_h(6)]

function styles_h(level: number): { fontSize: number; lineHeight: number; marginTop: number } {
  const size = level <= 1 ? 20 : level === 2 ? 17 : 15
  return { fontSize: size, lineHeight: Math.round(size * 1.35), marginTop: level <= 2 ? space.md : space.sm }
}

const BlockView = memo(function BlockView({
  block,
  thread,
}: {
  block: Block
  thread?: MarkdownThread
}): React.ReactElement | null {
  switch (block.kind) {
    case 'image':
      return <ReplyPicture key={block.path} name={block.name} path={block.path} thread={thread} />

    case 'paragraph':
      return <MessageText style={styles.body}>{renderInlines(block.inlines)}</MessageText>

    case 'heading':
      return (
        <MessageText style={[styles.heading, HEADING_STYLE[Math.min(block.level, 6) - 1]]}>
          {renderInlines(block.inlines)}
        </MessageText>
      )

    case 'code':
      return (
        <HoldBlock part={heldCode(block)}>
          <View style={styles.codeBlock}>
            {block.lang !== null && <Text style={styles.codeLang}>{block.lang}</Text>}
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <Text style={styles.codeText}>{block.text}</Text>
            </ScrollView>
          </View>
        </HoldBlock>
      )

    case 'listItem':
      return (
        <View style={[styles.listRow, { paddingLeft: space.md + block.depth * space.lg }]}>
          <Text style={styles.listMarker}>{block.marker}</Text>
          <MessageText style={[styles.body, styles.listBody]}>{renderInlines(block.inlines)}</MessageText>
        </View>
      )

    case 'quote':
      return (
        <View style={styles.quote}>
          <MessageText style={[styles.body, styles.quoteText]}>{renderInlines(block.inlines)}</MessageText>
        </View>
      )

    case 'table': {
      const cols = Math.max(block.header.length, ...block.rows.map((r) => r.length))
      const textAlign = (i: number): 'left' | 'center' | 'right' => block.align[i] ?? 'left'
      // Scrolls rather than wraps - a wrapped wide table is unreadable.
      return (
        <HoldBlock part={heldTable(block)}>
          {/* A hold picks the whole table, so its cells stay plain text. */}
          <TextMenuContext.Provider value={undefined}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tableWrap}>
              <View>
                <View style={[styles.tableRow, styles.tableHeadRow]}>
                  {Array.from({ length: cols }, (_, c) => (
                    <View key={c} style={styles.tableCell}>
                      <Text style={[styles.tableHeadText, { textAlign: textAlign(c) }]}>
                        {block.header[c] ? renderInlines(block.header[c], `h${c}.`) : null}
                      </Text>
                    </View>
                  ))}
                </View>
                {block.rows.map((row, r) => (
                  <View key={r} style={styles.tableRow}>
                    {Array.from({ length: cols }, (_, c) => (
                      <View key={c} style={styles.tableCell}>
                        <Text style={[styles.tableText, { textAlign: textAlign(c) }]}>
                          {row[c] ? renderInlines(row[c], `r${r}.${c}.`) : null}
                        </Text>
                      </View>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
          </TextMenuContext.Provider>
        </HoldBlock>
      )
    }

    case 'rule':
      return <View style={styles.rule} />
  }
})

/**
 * Re-parsed on change: once per coalesced flush, not once per token. Closed
 * ```mermaid and ```chart blocks are drawn by ChatVisual; one still streaming
 * stays a code block until its fence closes. A closed ```html-live block is an
 * HtmlLiveCard (a still image, run in a locked-down WebView only with
 * `phone_html_live_run` on); `thread` lets it load the image and offer Open
 * on desktop. An unclosed one stays a code block, like an
 * unclosed ```mermaid fence: a finished message whose fence never closed
 * cannot be told apart from one still streaming.
 */
export const Markdown = memo(function Markdown({
  text,
  thread,
}: {
  text: string
  thread?: MarkdownThread
}): React.ReactElement {
  const segments = useMemo(
    () =>
      splitVisualBlocks(text).map((segment) =>
        // Codex's `:file-citation{...}` and `::browser-complete{...}` read as names, never raw.
        segment.kind === 'markdown' ? parseMarkdown(codexDirectivesToMarkdown(segment.text)) : segment,
      ),
    [text],
  )
  return (
    <View style={styles.root}>
      {segments.map((segment, s) =>
        Array.isArray(segment) ? (
          segment.map((block, i) => <BlockView key={`${s}.${i}`} block={block} thread={thread} />)
        ) : segment.kind === 'html-live' ? (
          segment.closed ? (
            <HoldBlock key={`${s}:live`} part={{ name: `Live page: ${segment.title ?? 'untitled'}` }}>
              <HtmlLiveCard source={segment.source} title={segment.title} thread={thread} />
            </HoldBlock>
          ) : (
            <BlockView key={`${s}:code`} block={{ kind: 'code', lang: 'html-live', text: segment.source }} />
          )
        ) : (
          <HoldBlock key={`${s}:${segment.source}`} part={heldVisual(segment.kind, segment.source)}>
            <ChatVisual kind={segment.kind} source={segment.source} />
          </HoldBlock>
        ),
      )}
    </View>
  )
})

const styles = StyleSheet.create({
  root: { gap: space.xs },
  body: { color: colors.text, ...type.chatBody },
  heading: { color: colors.text, fontWeight: '600', marginBottom: 2 },
  strong: { fontWeight: '700', color: colors.text },
  em: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through', color: colors.textDim },
  link: { color: colors.accent, textDecorationLine: 'underline' },
  codeSpan: {
    ...type.mono,
    color: colors.accent,
    backgroundColor: colors.surfaceRaised,
  },
  codeBlock: {
    backgroundColor: colors.surfaceRaised,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    marginVertical: space.xs,
  },
  codeLang: { ...type.monoSm, color: colors.textDim, marginBottom: space.xs },
  codeText: { ...type.mono, color: colors.text },
  listRow: { flexDirection: 'row', gap: space.sm },
  listMarker: { color: colors.textDim, ...type.chatBody },
  listBody: { flex: 1 },
  quote: {
    borderLeftColor: colors.border,
    borderLeftWidth: 2,
    paddingLeft: space.md,
    marginVertical: space.xs,
  },
  quoteText: { color: colors.textDim },
  tableWrap: { marginVertical: space.sm },
  tableRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  tableHeadRow: { borderBottomWidth: 1 },
  tableCell: { minWidth: 96, maxWidth: 260, paddingVertical: space.xs, paddingHorizontal: space.sm },
  tableHeadText: { ...type.bodySm, color: colors.text, fontWeight: '600' },
  tableText: { ...type.bodySm, color: colors.textDim },
  rule: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: space.md,
  },
})
