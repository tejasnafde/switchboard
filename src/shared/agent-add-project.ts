/**
 * The approval card of `add_project`, shared by the backend that opens it and
 * the clients that draw it. It is an ordinary approval card whose `detail`
 * holds the folder and the name, so an app from before this tool shows it too.
 */

/** The card's tool name. The desktop and the iOS app show the detail of this one whole. */
export const ADD_PROJECT_CARD_TOOL = 'mcp__switchboard__add_project'

/** Why the backend refuses a phone's approval of a path its card may cut. */
export const ADD_PROJECT_PHONE_REFUSAL =
  'This path is too long to show in full on every phone. Approve it on the desktop.'

/** An iPhone app shows six lines of a plain approval, then cuts it with Approve still there. */
const PHONE_LINES = 6
/** A small iPhone fits 36 characters of the card's font; fewer here, for larger text and uneven wraps. */
const PHONE_LINE_CHARS = 20

const cardLines = (path: string, name: string): string[] => [`Folder: ${path}`, `Name: ${name}`]

/** Whether every phone app, old ones too, shows the whole folder and name on its card. */
export function addProjectFitsPhone(path: string, name: string): boolean {
  const lines = cardLines(path, name).map((line) => {
    // A character outside ASCII can be two columns wide.
    const columns = [...line].reduce((n, c) => n + (c > '~' ? 2 : 1), 0)
    return Math.ceil(columns / PHONE_LINE_CHARS)
  })
  return lines.reduce((a, b) => a + b, 0) <= PHONE_LINES
}

/** The card's text: the folder and the name, after a note when a phone cannot approve it. */
export function addProjectDetail(path: string, name: string): string {
  const note = addProjectFitsPhone(path, name) ? [] : ['Long path: approve this on the desktop, not on a phone.']
  return [...note, ...cardLines(path, name)].join('\n')
}
