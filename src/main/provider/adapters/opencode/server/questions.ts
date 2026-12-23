/** The agent's questions, which OpenCode 2.x asks as forms. One per server process. */
import { createMainLogger } from '../../../../logger'
import type { RuntimeEvent } from '../../../types'
import type { OpencodeEvent } from './event-stream'
import { OpencodeApiError, type OpencodeServer } from './process'

const log = createMainLogger('provider:opencode:questions')

interface Form {
  id: string
  sessionID: string
  metadata?: { kind?: string }
  fields: Array<{
    key: string
    type: string
    title?: string
    description?: string
    options?: Array<{ label: string; description?: string }>
  }>
}

export class OpencodeQuestions {
  private readonly open = new Map<string, Form>()

  constructor(
    private readonly server: OpencodeServer,
    private readonly threadId: string,
    private readonly emit: (event: RuntimeEvent) => void,
  ) {}

  get waiting(): boolean {
    return this.open.size > 0
  }

  onEvent(event: OpencodeEvent): void {
    if (event.type === 'form.created') this.take(event.data.form as Form)
    else if (event.type === 'form.cancelled' || event.type === 'form.replied')
      this.expire('OpenCode took the question back.', (form) => form.id === event.data.id)
  }

  /** After a reconnect: the questions that went away or came in meanwhile. */
  async catchUp(cwd: string): Promise<void> {
    const pending = await this.server.request<Form[]>('GET', `/api/form?location[directory]=${encodeURIComponent(cwd)}`)
    const ids = new Set(pending.map((form) => form.id))
    this.expire('OpenCode took the question back.', (form) => !ids.has(form.id))
    for (const form of pending) this.take(form)
  }

  private take(form: Form): void {
    if (this.open.has(form.id)) return
    // An MCP server's form can want a sign-in or a typed value, which the question card cannot give.
    if (form.metadata?.kind !== 'question') {
      const message = encodeURIComponent('Switchboard cannot show this form.')
      this.server
        .request('DELETE', `${path(form)}?message=${message}`)
        .catch((err: unknown) => log.warn('could not turn down a form', err))
      return
    }
    this.open.set(form.id, form)
    this.emit({
      type: 'question.asked',
      threadId: this.threadId,
      requestId: form.id,
      questions: form.fields.map((field) => ({
        id: field.key,
        header: field.title ?? '',
        question: field.description ?? '',
        options: (field.options ?? []).map(({ label, description }) => ({ label, description })),
        multiSelect: field.type === 'multiselect',
      })),
    })
  }

  async answer(requestId: string, answers: string[][]): Promise<void> {
    const form = this.open.get(requestId)
    if (!form) return
    this.open.delete(requestId)
    const answer = Object.fromEntries(
      form.fields.flatMap((field, i) => {
        const picked = answers[i] ?? []
        if (picked.length === 0) return []
        return [[field.key, field.type === 'multiselect' ? picked : picked.join(', ')]]
      }),
    )
    const { threadId } = this
    try {
      await this.server.request('POST', `${path(form)}/reply`, { answer })
      this.emit({ type: 'question.answered', threadId, requestId, answers })
    } catch (err) {
      if (!(err instanceof OpencodeApiError && [404, 409].includes(err.status))) {
        // Still open there, so the card stays for another try.
        this.open.set(requestId, form)
        throw err
      }
      this.emit({ type: 'request.expired', threadId, requestId, reason: 'OpenCode no longer waits for it.' })
    }
  }

  expire(reason: string, which: (form: Form) => boolean = () => true): void {
    for (const form of [...this.open.values()].filter(which)) {
      this.open.delete(form.id)
      this.emit({ type: 'request.expired', threadId: this.threadId, requestId: form.id, reason })
    }
  }
}

const path = (form: Form): string => `/api/session/${form.sessionID}/form/${form.id}`
