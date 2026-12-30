export const copyRevealClasses = {
  message:
    'flex items-center gap-3 text-[11px] text-muted opacity-0 pointer-events-none transition-opacity duration-[140ms] group-hover/message:opacity-100 group-hover/message:pointer-events-auto group-has-[:focus-visible]/message:opacity-100 group-has-[:focus-visible]/message:pointer-events-auto',
  piece:
    'opacity-0 pointer-events-none transition-opacity duration-[140ms] group-hover/piece:opacity-100 group-hover/piece:pointer-events-auto group-has-[:focus-visible]/piece:opacity-100 group-has-[:focus-visible]/piece:pointer-events-auto'
}

export const replyActionClasses = (done: boolean): string =>
  `inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-fill ${done ? 'text-st-done' : 'text-fg-2'}`
