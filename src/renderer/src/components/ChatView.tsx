import { QuickReplies } from './QuickReplies'
import { liveActivity } from '../live-activity'
import { LiveActivity } from './LiveActivity'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike
} from '@assistant-ui/react'
import { Copy, History } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  givesWorkToOrchestrator,
  projectOfSession,
  isLiveSession,
  otherRunningSessions,
  removalUnfinished
} from '../../../shared/sessions'
import { SwitchBanner } from './SwitchBanner'
import { LocalMergeBar } from './LocalMergeBar'
import { LocalMergeFixLine } from './LocalMergeFixLine'
import { LimitCard } from './LimitCard'
import { QuitWorkCard } from './QuitOffer'
import type { AgentKind, AppState, BackgroundItem, ChatItem, Session } from '../../../shared/types'
import { scopeKey, UPDATABLE_AGENTS } from '../../../shared/types'
import { saysCliTooOld } from '../../../shared/cli-versions'
import type { DaySummary } from '../../../shared/orchestrator/state'
import { foldChat, visibleMessages } from '../chat-folds'
import { useChatFind } from '../use-chat-find'
import { ChatFindBar } from './ChatFindBar'
import { ChatBoundary } from './ChatBoundary'
import { useNow } from '../hooks'
import { interleaveLines, type ChatLine } from '../chat-lines'
import { threadConverter } from '../chat-thread'
import { agentName, helperLabel, missingFolderIn } from '../format'
import type { DraftImage } from '../prompt-images'
import {
  attachClipboardOffer,
  attachImages,
  dismissClipboardOffer,
  handleClipboardImagePaste,
  pasteClipboardFile,
  bindDraft,
  dismissActionError,
  editDraft,
  pruneDraft,
  holdChips,
  pasteHeldChips,
  pasteDraftText,
  dismissHiddenRemovals,
  removeDraftImage,
  run,
  runUserTurn,
  select,
  toggleFold,
  submitPrompt,
  submitQuickReply,
  setQuickRepliesCollapsed,
  openSettings,
  openSkillsPage,
  useMoly
} from '../store'
import { t } from '../strings/t'
import { chatZoomStyle } from '../../../shared/chat-text-size'
import { Composer, type ChipActions } from './aui/Composer'
import { useMenuSkills } from '../use-menu-skills'
import { Disclosure } from './Disclosure'
import { MediaSession } from './aui/media-session'
import { Thread } from './aui/Thread'
import { ErrorBanner } from './ErrorBanner'
import { BackgroundStrip } from './BackgroundStrip'
import { GoalRow } from './GoalRow'
import { SkillFlowLine } from './SkillFlowLine'
import { ModelPicker } from './ModelPicker'
import { SkillRequests } from './SkillRequestCard'
import { SecretRequests } from './SecretRequestCard'
import { PermissionCard } from './PermissionCard'
import { StatusGlyph } from './StatusGlyph'
import { FailedTurnButton } from './FailedTurnButton'
import { CliInstallThen } from './CliInstallControl'
import { CliUpdateOffer } from './CliUpdateOffer'
import { installFixesStart } from '../cli-install-view'
import { currentPlatform } from '../platform'
import { HandoverCard } from './HandoverCard'
import { QueueList } from './QueueList'
import { AgentLogo } from './AgentLogo'

const NO_IMAGES: DraftImage[] = []
const NO_OPTIONS: SessionConfigOption[] = []
const NO_ITEMS: ChatItem[] = []
const NO_BACKGROUND: BackgroundItem[] = []
const NO_LINES: ChatLine[] = []
const NO_FOLDS: string[] = []
// threadConverter already builds the runtime's message shape.
const asIs = (message: ThreadMessageLike): ThreadMessageLike => message

// A page built on a session's chat adds its own lines among the messages, what shows before the
// first message, its placeholder and what sits above the composer.
interface ChatViewProps {
  state: AppState
  sessionId: string
  lines?: ChatLine[]
  // Past days whose archived events are not among the lines yet.
  archivedDays?: readonly DaySummary[]
  empty?: ReactNode
  placeholder?: string
  aboveComposer?: ReactNode
}

// The boundary sits above the chat's runtime hook, which throws on a message it cannot take.
export function ChatView(props: ChatViewProps): React.JSX.Element {
  return (
    <ChatBoundary sessionId={props.sessionId}>
      <Chat {...props} />
    </ChatBoundary>
  )
}

function Chat(props: ChatViewProps): React.JSX.Element | null {
  const {
    state,
    sessionId,
    lines = NO_LINES,
    archivedDays,
    empty,
    placeholder,
    aboveComposer
  } = props
  const chatRef = useRef<HTMLDivElement>(null)
  const collapsed = useMoly((store) => store.quickRepliesCollapsed[sessionId])
  const onCollapsedChange = useCallback(
    (next: boolean) => setQuickRepliesCollapsed(sessionId, next),
    [sessionId]
  )
  const replies = useMoly((store) => store.quickReplies[sessionId])
  const images = useMoly((store) => store.imageDrafts[sessionId]) ?? NO_IMAGES
  const clipboardOffer = useMoly((store) => store.clipboardOffer)
  const hiddenRemoved = useMoly((store) => store.hiddenRemovals[sessionId]) ?? null
  const items = useMoly((store) => store.chats[sessionId]) ?? NO_ITEMS
  const background = useMoly((store) => store.background[sessionId]) ?? NO_BACKGROUND
  const allRequests = useMoly((store) => store.requests)
  const error = useMoly((store) => store.errors[sessionId])
  const actionError = useMoly((store) => store.actionErrors[sessionId])
  const warned = useMoly((store) => store.warned.includes(sessionId))
  const focusComposer = useMoly((store) => store.composerFocusFor === sessionId)
  const onAutoFocusHandled = useCallback(() => {
    if (useMoly.getState().composerFocusFor === sessionId) {
      useMoly.setState({ composerFocusFor: null })
    }
  }, [sessionId])
  const canSteer = useMoly((store) => store.steering[sessionId] ?? false)
  const session = state.sessions.find(({ id }) => id === sessionId)
  const task = state.tasks.find(({ id }) => id === session?.taskId)
  const project = projectOfSession(state, session) ?? null
  const space = state.spaces.find(({ id }) => id === project?.spaceId) ?? null
  const requests = useMemo(
    () => allRequests.filter((request) => request.sessionId === sessionId),
    [allRequests, sessionId]
  )
  const [convert] = useState(threadConverter)
  const transient = useMoly((store) => store.liveActivities[sessionId])
  const activity = liveActivity(session, items, requests.length > 0, transient, state)
  // Keep the memo key independent of the activity object passed to the live component.
  const liveItemId = activity?.itemId === undefined ? undefined : String(activity.itemId)
  const chat = useMemo(
    () => interleaveLines(convert(items, liveItemId), lines),
    [convert, items, liveItemId, lines]
  )
  const openFolds = useMoly((store) => store.openFolds[sessionId]) ?? NO_FOLDS
  const now = useNow()
  const kind = task?.orchestratorHome ? 'orchestrator' : 'session'
  const running = session?.status === 'running'
  const folded = useMemo(
    () => foldChat(chat, { kind, now, running, archived: archivedDays }),
    [chat, kind, now, running, archivedDays]
  )
  const messages = useMemo(
    () => visibleMessages(folded, new Set(openFolds), now),
    [folded, openFolds, now]
  )
  const find = useChatFind(sessionId, folded, openFolds, chatRef)
  const onToggleFold = useCallback((id: string) => toggleFold(sessionId, id), [sessionId])
  const options = useMoly((store) => store.options[sessionId]) ?? NO_OPTIONS
  const runningPolicies = useMoly((store) => store.runningPolicies)
  const request = requests[0] ?? null
  const skills = useMenuSkills(
    sessionId,
    {
      agent: session?.agent ?? 'claude',
      projectId: project?.id ?? null,
      spaceId: space?.id ?? null
    },
    state
  )
  const helpers = state.sessions
    .filter((child) => child.spawnedBySessionId === sessionId)
    .map((child) => ({
      session: child,
      label: child.name,
      needsYou: allRequests.some((request) => request.sessionId === child.id)
    }))

  const chips = useMemo<ChipActions>(
    () => ({
      attach: (files, selection) => attachImages(sessionId, files, selection),
      attachOffer: (selection) => attachClipboardOffer(sessionId, selection),
      dismissOffer: dismissClipboardOffer,
      handleImagePaste: () => run(handleClipboardImagePaste()),
      pasteFile: (selection, onInserted) => pasteClipboardFile(sessionId, selection, onInserted),
      remove: (id) => removeDraftImage(sessionId, id),
      edit: (text) => editDraft(sessionId, text),
      prune: (text) => pruneDraft(sessionId, text),
      hold: (selected) => holdChips(sessionId, selected),
      pasteHeld: (pasted, selection) => pasteHeldChips(sessionId, pasted, selection),
      pasteText: (pasted, selection) => pasteDraftText(sessionId, pasted, selection),
      dismissRemoved: () => dismissHiddenRemovals(sessionId)
    }),
    [sessionId]
  )

  const onNew = async (message: AppendMessage): Promise<void> => {
    const text = message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
    runUserTurn(submitPrompt(sessionId, text, request), sessionId)
  }
  // Prompts are welcome mid-turn (main queues them), so the runtime never sees a running thread
  // and the composer stays open; Stop reads the session status instead.
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: asIs,
    isRunning: false,
    onNew
  })
  useEffect(() => bindDraft(sessionId, runtime.thread.composer), [runtime, sessionId])

  if (!session || !task) return null
  const otherSessions = warned ? otherRunningSessions(state.sessions, task.id, sessionId) : []
  const [beforeName, afterName] = t('chat.anotherAgent', { name: '\0' }).split('\0')
  const agent = agentName(session.agent)
  const stopped =
    session.removing || session.waitingForConnection
      ? null
      : (error ?? (session.status === 'error' ? t('board.stopped') : null))
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="chat-pane flex min-h-0 min-w-0 flex-1 flex-col [container-type:size]">
        <div
          ref={chatRef}
          className="chat-text flex min-h-0 min-w-0 flex-1 flex-col"
          style={chatZoomStyle(state.settings.chatTextSize)}
        >
          {actionError && actionError !== stopped && (
            <ErrorBanner message={actionError} onDismiss={() => dismissActionError(sessionId)} />
          )}
          {find && <ChatFindBar find={find} />}
          <MediaSession.Provider value={sessionId}>
            <Thread
              chatTextSize={state.settings.chatTextSize}
              liveActivityVisible={activity !== null}
              onToggleFold={onToggleFold}
              handoverFile={session.handoverFile}
              orchestratorGoalSessionId={
                givesWorkToOrchestrator(state, session) ? sessionId : undefined
              }
              before={
                <>
                  {session.handoverFile && (
                    <HandoverCard
                      key={session.handoverFile}
                      file={session.handoverFile}
                      readOnly={!isLiveSession(session)}
                    />
                  )}
                  {messages.length === 0 && empty}
                </>
              }
              agent={session.agent}
              streaming={session.status === 'running' && requests.length === 0}
            >
              {state.pendingPrompts
                .filter(
                  (prompt) =>
                    prompt.sessionId === sessionId &&
                    prompt.status === 'queued' &&
                    prompt.process === 'handover' &&
                    !activity
                )
                .map((prompt) => (
                  <Disclosure key={prompt.id} label={t('chat.handoverWriting')}>
                    <p>{prompt.text}</p>
                  </Disclosure>
                ))}
              <SkillRequests key={sessionId} sessionId={sessionId} agent={agent} />
              <SecretRequests key={`secrets:${sessionId}`} sessionId={sessionId} agent={agent} />
              {requests.map((open, index) => (
                <PermissionCard
                  key={open.requestId}
                  request={open}
                  agent={agent}
                  kind={session.agent}
                  policy={session.policy}
                  running={runningPolicies[session.id]}
                  space={space}
                  shortcuts={index === 0}
                />
              ))}
              {helpers.flatMap(({ session: child, label }) =>
                allRequests
                  .filter((open) => open.sessionId === child.id)
                  .map((open) => (
                    <PermissionCard
                      key={open.requestId}
                      request={open}
                      agent={helperLabel(label, child.agent)}
                      kind={child.agent}
                      policy={child.policy}
                      running={runningPolicies[child.id]}
                      space={space}
                      shortcuts={false}
                    />
                  ))
              )}
              {space && isLiveSession(session) && <LimitCard session={session} space={space} />}
              {isLiveSession(session) && <QuitWorkCard session={session} />}
              {session.waitingForConnection && (
                <div
                  role="status"
                  className="flex items-center gap-2.5 text-[11px] text-muted before:h-px before:flex-1 before:bg-line after:h-px after:flex-1 after:bg-line"
                >
                  {t('chat.waitingForConnection')}
                </div>
              )}
              {stopped && !session.limitHit && (
                <ErrorCard key={`error:${session.id}`} session={session} message={stopped} />
              )}
              <LiveActivity
                activity={activity}
                startedAt={activity?.startedAt ?? transient?.turnStartedAt ?? session.lastActiveAt}
              />
            </Thread>
          </MediaSession.Provider>
          {session.removing ? (
            <div className="chat-foot mx-auto w-full max-w-[720px] flex-none px-6 pb-4">
              <div
                role="status"
                className="flex h-[30px] items-center gap-2 rounded-md border border-line px-2.5 text-xs text-muted"
              >
                {removalUnfinished(session) && <StatusGlyph state="error" />}
                {t(removalUnfinished(session) ? 'remove.unfinished' : 'remove.removing')}
              </div>
            </div>
          ) : session.supersededBy || session.archivedAt ? (
            <div className="chat-foot mx-auto w-full max-w-[720px] flex-none px-6 pb-4">
              <div
                role="status"
                className="flex h-[30px] items-center gap-2 rounded-md border border-line px-2.5 text-xs text-muted"
              >
                <History className="lucide size-3.5" />
                {t(session.supersededBy ? 'compact.readOnly' : 'chat.archivedBar')}
                <button
                  type="button"
                  className="link ml-auto"
                  onClick={() =>
                    session.supersededBy
                      ? select(session.supersededBy)
                      : run(window.moly.restoreSession(sessionId), sessionId)
                  }
                >
                  {t(session.supersededBy ? 'compact.openNext' : 'sidebar.restore')}
                </button>
              </div>
            </div>
          ) : (
            <div className="chat-foot mx-auto w-full max-w-[720px] flex-none px-6 pb-4">
              <SwitchBanner state={state} session={session} />
              <LocalMergeBar state={state} session={session} task={task} />
              <LocalMergeFixLine session={session} task={task} />
              {/* The orchestrator's goals are its own; a session goal there would read as one. */}
              {!task.orchestratorHome && <GoalRow key={`goal:${sessionId}`} session={session} />}
              <SkillFlowLine session={session} />
              <QueueList
                key={`queue:${sessionId}`}
                sessionId={sessionId}
                prompts={state.pendingPrompts.filter(
                  (prompt) =>
                    prompt.sessionId === sessionId &&
                    prompt.status === 'queued' &&
                    !(session.quitWork && prompt.origin === 'continue')
                )}
                canSteer={canSteer && session.status === 'running' && !request}
              />
              {otherSessions.length > 0 && (
                <div
                  role="status"
                  className="mb-1.5 space-y-1 rounded-md border border-line px-2.5 py-1.5 text-xs text-fg-2"
                >
                  {otherSessions.map((other) => (
                    <p key={other.id} className="[overflow-wrap:anywhere]">
                      {beforeName}
                      <button
                        type="button"
                        className="link text-left"
                        onClick={() => select(other.id)}
                      >
                        <span className="mr-1 inline-flex align-middle">
                          <AgentLogo agent={other.agent} />
                        </span>
                        {other.name}
                      </button>
                      {afterName}
                    </p>
                  ))}
                </div>
              )}
              <BackgroundStrip
                helpers={helpers}
                sessionId={sessionId}
                items={background}
                requests={requests}
              />
              <QuickReplies
                value={replies}
                agent={agent}
                chatRef={chatRef}
                collapsed={collapsed}
                onCollapsedChange={onCollapsedChange}
                onReply={(choice) => {
                  if (replies)
                    runUserTurn(submitQuickReply(sessionId, replies.id, choice), sessionId)
                }}
                onOther={() => {
                  setQuickRepliesCollapsed(sessionId, true)
                  useMoly.setState({ composerFocusFor: sessionId })
                }}
              />
              {aboveComposer}
              <Composer
                images={images}
                chips={chips}
                offer={clipboardOffer}
                removed={hiddenRemoved}
                autoFocus={focusComposer && !request}
                onAutoFocusHandled={onAutoFocusHandled}
                placeholder={
                  request
                    ? t('chat.denyPlaceholder', { agent })
                    : (placeholder ?? t('chat.placeholder', { agent }))
                }
                running={session.status === 'running'}
                onStop={() => run(window.moly.cancel(sessionId), sessionId)}
                agent={session.agent}
                skills={skills}
                onOpenSkills={() => {
                  openSkillsPage(
                    project
                      ? scopeKey({ kind: 'project', projectId: project.id })
                      : space
                        ? scopeKey({ kind: 'space', spaceId: space.id })
                        : scopeKey({ kind: 'base' })
                  )
                  openSettings('config', space?.id ?? null, project?.id ?? null)
                }}
              >
                <ModelPicker
                  sessionId={sessionId}
                  agent={session.agent}
                  options={options}
                  modelName={session.modelName}
                  effortName={session.effortName}
                />
              </Composer>
            </div>
          )}
        </div>
      </div>
    </AssistantRuntimeProvider>
  )
}

function errorTitle({ agent, acpSessionId, failedTurn }: Session): string {
  const name = agentName(agent)
  if (failedTurn) return t(`chat.failedTurn.${failedTurn.action}.title`, { agent: name })
  return acpSessionId === null ? t('chat.notStartedTitle', { agent: name }) : t('chat.errorTitle')
}

function ErrorCard({ session, message }: { session: Session; message: string }): React.JSX.Element {
  const path = missingFolderIn(message)
  const outdated = UPDATABLE_AGENTS.find(
    (agent) => agent === session.agent && saysCliTooOld(agent, message)
  )
  return (
    <div role="alert" className="card grid gap-y-0.5 p-3">
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold">
        <StatusGlyph state="error" />
        {errorTitle(session)}
      </h3>
      {path ? (
        <div className="min-w-0 text-xs text-muted">
          <p>{message.replace(path, '').trim()}</p>
          <p className="num truncate text-[11px] leading-4" title={path}>
            {path}
          </p>
        </div>
      ) : (
        <p className="text-xs [overflow-wrap:anywhere] text-muted">{message}</p>
      )}
      {path && (
        <button
          type="button"
          className="btn mt-2 justify-self-start"
          onClick={() => run(navigator.clipboard.writeText(path))}
        >
          <Copy />
          {t('chat.copyPath')}
        </button>
      )}
      {outdated && <CliUpdateOffer agent={outdated} sessionId={session.id} />}
      <FailedTurnButton session={session} className="btn btn-primary mt-2 justify-self-start" />
      {session.acpSessionId === null && (
        <InstallToStart agent={session.agent} sessionId={session.id} error={message} />
      )}
    </div>
  )
}

// Stays once shown for this error: after the install the CLI is found, and Start again replaces Install.
function InstallToStart({
  agent,
  sessionId,
  error
}: {
  agent: AgentKind
  sessionId: string
  error: string
}): React.JSX.Element | null {
  const missing = useMoly((store) => installFixesStart(agent, store.cliCheck, currentPlatform()))
  const [offeredFor, setOfferedFor] = useState(missing ? error : null)
  if (missing && offeredFor !== error) setOfferedFor(error)
  if (offeredFor !== error) return null
  return (
    <div className="mt-2">
      <CliInstallThen
        agent={agent}
        label={t('cliInstall.startAgain')}
        onFound={() => run(window.moly.restartSession(sessionId), sessionId)}
      />
    </div>
  )
}
