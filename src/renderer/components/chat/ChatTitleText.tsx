/** A chat's title, with a moving shine while a model is writing the real one. */
export function ChatTitleText({ title, pending }: { title: string; pending?: boolean }) {
  if (!pending) return title
  return (
    <span className="sb-work-shine" title="Writing a title for this chat" aria-busy="true">
      {title}
    </span>
  )
}
