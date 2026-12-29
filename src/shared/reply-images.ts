/**
 * A picture an agent put in a reply as `![name](path)`. The file is on the
 * computer the chat runs on, so every client asks that backend for it
 * (`app:load-reply-image`). Android has the same rules in ReplyImages.kt.
 */

/** Backend capability: `AppChannels.LOAD_REPLY_IMAGE`. */
export const REPLY_IMAGES_CAPABILITY = 'reply_images_v1'
/** Largest file a backend sends. */
export const REPLY_IMAGE_MAX_BYTES = 12 * 1024 * 1024

export type ReplyImageProblem = 'missing' | 'too-large' | 'not-image'

/** `url` is a data URL; it is left out when the file still has the `version` the client named. */
export type ReplyImageAnswer = { version: string; url?: string } | { problem: ReplyImageProblem }

export type ReplyImage = { url: string } | { problem: ReplyImageProblem | 'failed' }

/** The line shown in place of a picture that did not load. */
export function replyImageProblemText(name: string, problem: ReplyImageProblem | 'failed'): string {
  switch (problem) {
    case 'missing':
      return `${name} is not on the computer any more`
    case 'too-large':
      return `${name} is too large to show here`
    case 'not-image':
      return `${name} is not a picture this app can show`
    case 'failed':
      return `${name} did not load`
  }
}

/** The name under a picture: its alt text, else its file name. */
export function replyImageName(alt: string, path: string): string {
  return alt.trim() || path.split(/[\\/]/).pop() || 'Picture'
}

const KEEP = 12

/**
 * Keeps the last few pictures. An agent often writes a new screenshot over the
 * old file, so a kept one is only shown after the backend says it is current.
 */
export class ReplyImageCache {
  private readonly kept = new Map<string, { version: string; url: string }>()

  /** `scope` is the machine and chat; `ask` sends the call with the version this client holds. */
  async load(
    scope: string,
    path: string,
    ask: (version: string | undefined) => Promise<ReplyImageAnswer>,
  ): Promise<ReplyImage> {
    const key = `${scope}\n${path}`
    const held = this.kept.get(key)
    const answer = await ask(held?.version)
    if ('problem' in answer) {
      this.kept.delete(key)
      return answer
    }
    const url = answer.url ?? (held?.version === answer.version ? held.url : undefined)
    if (!url) return { problem: 'failed' }
    this.kept.delete(key)
    this.kept.set(key, { version: answer.version, url })
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value as string)
    return { url }
  }

  /** The picture as last loaded, to draw at once while `load` checks it. */
  peek(scope: string, path: string): string | undefined {
    return this.kept.get(`${scope}\n${path}`)?.url
  }
}
