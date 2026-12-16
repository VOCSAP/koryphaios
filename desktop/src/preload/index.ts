import { contextBridge, ipcRenderer } from 'electron'
import { skillSequenceBridge } from './skill-sequence-bridge'
import type {
  AppConfig,
  LinkIntent,
  TtsrRulesList,
  TtsrTestOptions,
  BrokerStatusEvent,
  CreateSessionInput,
  OperatorTrustStatusEvent,
  DeckApi,
  DeckView,
  DesignPickEvent,
  HelpExchange,
  HelpSelection,
  InboxMessage,
  InboxOpenTarget,
  LaunchConfig,
  PeersConfigSummary,
  PtyDataEvent,
  PtyExitEvent,
  RoadmapListFilters,
  RoadmapQuery,
  RoadmapSyncEvent,
  RoadmapSyncResolution,
  RoadmapUpsertFields,
  SandboxContainerAction,
  SandboxSettingsPatch,
  SandboxStatus,
  ServeChannelState,
  SessionAttentionEvent,
  SessionQuotaEvent,
  SessionSequenceView,
  SessionSkillSettings,
  ApprovalNotAppliedEvent,
  SessionRuntime,
  SessionThinkingEvent,
  StopMode,
  WorkspaceSummary
} from '@shared/types'

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => {
    try {
      cb(payload)
    } catch (err) {
      // A throwing handler must not break the channel's later deliveries
      // (PLAN O4); mirror what multiplex() already does for pty channels.
      console.error(`[preload] ${channel} handler threw:`, err)
      ipcRenderer.send('app:report-error', 'preload', `${channel} handler threw: ${String(err)}`)
    }
  }
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

/**
 * Multiplex a high-cardinality channel: a single ipcRenderer.on fans out to a
 * Set of subscriber callbacks. Keeps the ipcRenderer listener count at one per
 * channel regardless of how many tiles subscribe (avoids MaxListenersExceeded).
 */
function multiplex<T>(channel: string): (cb: (payload: T) => void) => () => void {
  const subscribers = new Set<(payload: T) => void>()
  ipcRenderer.on(channel, (_e, payload: T) => {
    for (const cb of subscribers) {
      try {
        cb(payload)
      } catch (err) {
        // One bad subscriber must not break dispatch to the others.
        console.error(`[preload] ${channel} subscriber threw:`, err)
      }
    }
  })
  return (cb) => {
    subscribers.add(cb)
    return () => {
      subscribers.delete(cb)
    }
  }
}

const onPtyDataMux = multiplex<PtyDataEvent>('pty:data')
const onPtyExitMux = multiplex<PtyExitEvent>('pty:exit')

const api: DeckApi = {
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  createSession: (input: CreateSessionInput) => ipcRenderer.invoke('sessions:create', input),
  removeSession: (id: string) => ipcRenderer.invoke('sessions:remove', id),
  renameSession: (id: string, name: string) => ipcRenderer.invoke('sessions:rename', id, name),
  setSessionColor: (id: string, color: string) =>
    ipcRenderer.invoke('sessions:set-color', id, color),
  restartSession: (id: string) => ipcRenderer.invoke('sessions:restart', id),
  setSessionRole: (id: string, role: string, confirmedTiles?: string[]) =>
    ipcRenderer.invoke('sessions:set-role', id, role, confirmedTiles),
  setSessionAutoResume: (id: string, enabled: boolean) =>
    ipcRenderer.invoke('sessions:set-auto-resume', id, enabled),
  clearAttention: (id: string) => ipcRenderer.invoke('sessions:clear-attention', id),
  setLead: (id: string, confirmedTiles?: string[]) => ipcRenderer.invoke('sessions:set-lead', id, confirmedTiles),
  ...skillSequenceBridge(ipcRenderer),
  setSessionLocked: (id: string, locked: boolean) =>
    ipcRenderer.invoke('sessions:set-locked', id, locked),
  peekNextColor: () => ipcRenderer.invoke('sessions:peek-next-color'),
  reorderSessions: (ids: string[]) => ipcRenderer.invoke('sessions:reorder', ids),
  newClear: () => ipcRenderer.invoke('app:new-clear'),

  reportError: (scope: string, message: string) =>
    ipcRenderer.send('app:report-error', scope, message),

  getBrokerStatus: () => ipcRenderer.invoke('broker:status'),
  retryBroker: () => ipcRenderer.invoke('broker:retry'),
  startBroker: () => ipcRenderer.invoke('broker:start'),
  getOperatorTrustStatus: () => ipcRenderer.invoke('operator-trust:status'),
  retryOperatorTrust: () => ipcRenderer.invoke('operator-trust:retry'),
  hostRoadmapMcpStatus: (force?: boolean) => ipcRenderer.invoke('host-roadmap-mcp:status', force),

  ptyInput: (id: string, data: string) => ipcRenderer.send('pty:input', id, data),
  ptyResize: (id: string, cols: number, rows: number) =>
    ipcRenderer.send('pty:resize', id, cols, rows),
  ptyReplay: (id: string, afterSeq: number, skip: number) =>
    ipcRenderer.invoke('pty:replay', id, afterSeq, skip),

  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: (patch: Partial<AppConfig>) => ipcRenderer.invoke('config:set', patch),
  getSessionSkills: () => ipcRenderer.invoke('skills:get'),
  setSessionSkills: (value: SessionSkillSettings) => ipcRenderer.invoke('skills:set', value),
  listMods: () => ipcRenderer.invoke('mods:list'),
  getThalposStatus: () => ipcRenderer.invoke('thalpos:status'),
  getPeersConfig: () => ipcRenderer.invoke('peersConfig:get'),
  setOfflineReplica: (value: boolean) => ipcRenderer.invoke('peersConfig:setOfflineReplica', value),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDirectory'),

  getI18n: () => ipcRenderer.invoke('i18n:get'),

  sandboxStatus: (force?: boolean) => ipcRenderer.invoke('sandbox:status', force),
  sandboxPatchSettings: (patch: SandboxSettingsPatch) =>
    ipcRenderer.invoke('sandbox:patch-settings', patch),
  sandboxSetImage: (image: string) => ipcRenderer.invoke('sandbox:set-image', image),
  sandboxEnsure: () => ipcRenderer.invoke('sandbox:ensure'),
  sandboxImageBuild: (variant?: 'base' | 'custom') =>
    ipcRenderer.invoke('sandbox:image-build', variant),
  sandboxImageRemove: () => ipcRenderer.invoke('sandbox:image-remove'),
  openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  openLink: (target: string, intent: LinkIntent) => ipcRenderer.invoke('shell:open-link', target, intent),
  previewImage: (target: string) => ipcRenderer.invoke('shell:preview-image', target),
  sandboxBuildStop: () => ipcRenderer.invoke('sandbox:build-stop'),
  sandboxAuthPurge: () => ipcRenderer.invoke('sandbox:auth-purge'),
  sandboxResetCopy: () => ipcRenderer.invoke('sandbox:reset-copy'),
  sandboxProbeBridge: () => ipcRenderer.invoke('sandbox:probe-bridge'),
  sandboxList: () => ipcRenderer.invoke('sandbox:list'),
  sandboxContainerAction: (name: string, action: SandboxContainerAction) =>
    ipcRenderer.invoke('sandbox:container-action', name, action),
  sandboxAuthStart: () => ipcRenderer.invoke('sandbox:auth-start'),
  sandboxAuthStop: () => ipcRenderer.invoke('sandbox:auth-stop'),
  sandboxWarmUp: () => ipcRenderer.invoke('sandbox:warm-up'),
  sandboxCustomGet: () => ipcRenderer.invoke('sandbox:custom-get'),
  sandboxCustomSave: (fragment: string) => ipcRenderer.invoke('sandbox:custom-save', fragment),
  sandboxOverlayGenerate: (force: boolean) =>
    ipcRenderer.invoke('sandbox:overlay-generate', force),
  sandboxProjectionRemove: () => ipcRenderer.invoke('sandbox:projection-remove'),
  sandboxAuthProbe: () => ipcRenderer.invoke('sandbox:auth-probe'),
  onSandboxChanged: (cb: (status: SandboxStatus) => void) => subscribe('sandbox:changed', cb),

  serveStatus: () => ipcRenderer.invoke('serve:status'),
  serveStart: (dir: string) => ipcRenderer.invoke('serve:start', dir),
  serveStop: () => ipcRenderer.invoke('serve:stop'),
  serveReveal: (dir: string) => ipcRenderer.invoke('serve:reveal', dir),
  serveRevealLog: () => ipcRenderer.invoke('serve:revealLog'),
  onServeChanged: (cb: (state: ServeChannelState) => void) => subscribe('serve:changed', cb),
  onModelsChanged: (cb: () => void) => subscribe('models:changed', cb),

  listWorkspaces: () => ipcRenderer.invoke('workspace:list'),
  saveWorkspace: (name?: string) => ipcRenderer.invoke('workspace:save', name),
  restoreWorkspace: (id: string) => ipcRenderer.invoke('workspace:restore', id),
  deleteWorkspace: (id: string) => ipcRenderer.invoke('workspace:delete', id),
  currentWorkspace: () => ipcRenderer.invoke('workspace:current'),

  listAgents: () => ipcRenderer.invoke('agents:list'),
  getLaunchConfig: () => ipcRenderer.invoke('launch:get'),
  saveLaunchConfig: (cfg: LaunchConfig) => ipcRenderer.invoke('launch:set-global', cfg),

  announce: (text: string) => ipcRenderer.invoke('announce:send', text),

  roadmapList: (filters: RoadmapListFilters) => ipcRenderer.invoke('roadmap:list', filters),
  roadmapSearch: (query: RoadmapQuery) => ipcRenderer.invoke('roadmap:search', query),
  roadmapUpsert: (fields: RoadmapUpsertFields) => ipcRenderer.invoke('roadmap:upsert', fields),
  roadmapArchive: (id: string) => ipcRenderer.invoke('roadmap:archive', id),
  roadmapReorder: (ids: string[], waves?: string[][]) =>
    ipcRenderer.invoke('roadmap:reorder', ids, waves),
  roadmapDispatch: () => ipcRenderer.invoke('roadmap:dispatch'),
  roadmapLotList: () => ipcRenderer.invoke('roadmapLot:list'),
  roadmapLotState: (lotId: string) => ipcRenderer.invoke('roadmapLot:state', lotId),
  roadmapLotCreate: (name: string) => ipcRenderer.invoke('roadmapLot:create', name),
  roadmapLotRename: (lotId: string, name: string) => ipcRenderer.invoke('roadmapLot:rename', lotId, name),
  roadmapLotDelete: (lotId: string) => ipcRenderer.invoke('roadmapLot:delete', lotId),
  roadmapLotMove: (ids: string[], from: string | null, to: string | null) =>
    ipcRenderer.invoke('roadmapLot:move', ids, from, to),
  roadmapLotOrder: (lotId: string, waves: string[][], expectedQueueRev: number) =>
    ipcRenderer.invoke('roadmapLot:order', lotId, waves, expectedQueueRev),
  roadmapLotResume: (lotId: string, expectedEpoch: number) =>
    ipcRenderer.invoke('roadmapLot:resume', lotId, expectedEpoch),
  roadmapLotCloseExecution: (lotId: string, expectedEpoch: number, confirmCardIds?: string[]) =>
    ipcRenderer.invoke('roadmapLot:close-execution', lotId, expectedEpoch, confirmCardIds),
  roadmapLotRemoveSend: (lotId: string, expectedEpoch: number, cardId: string) =>
    ipcRenderer.invoke('roadmapLot:remove-send', lotId, expectedEpoch, cardId),
  roadmapLotConfirmBranch: (lotId: string, digest: string) =>
    ipcRenderer.invoke('roadmapLot:confirm-branch', lotId, digest),
  roadmapLotDispatch: (lotId: string) => ipcRenderer.invoke('roadmapLot:dispatch', lotId),
  roadmapWand: (draft) => ipcRenderer.invoke('roadmap:wand', draft),
  roadmapStop: (id: string) => ipcRenderer.invoke('roadmap:stop', id),
  roadmapAssign: (id: string, peerId: string) => ipcRenderer.invoke('roadmap:assign', id, peerId),
  importPlan: () => ipcRenderer.invoke('roadmap:import-plan'),
  resolveRoadmapConflict: (id: string, choice: RoadmapSyncResolution) =>
    ipcRenderer.invoke('roadmapSync:resolve', id, choice),
  roadmapLotConflict: (conflictId: string) => ipcRenderer.invoke('roadmapSync:lotConflict', conflictId),
  roadmapLotResolutionCompose: (conflictId, choice) => ipcRenderer.invoke('roadmapSync:composeLotResolution', conflictId, choice),
  roadmapLotResolve: (preview) => ipcRenderer.invoke('roadmapSync:resolveLotConflict', preview),
  roadmapSyncCurrent: () => ipcRenderer.invoke('roadmapSync:current'),
  roadmapLotPropose: (conflictId, choice, seen) => ipcRenderer.invoke('roadmapSync:proposeLotResolution', conflictId, choice, seen),
  roadmapLotProposals: () => ipcRenderer.invoke('roadmapSync:lotProposals'),
  roadmapLotProposalDismiss: (id) => ipcRenderer.invoke('roadmapSync:dismissLotProposal', id),
  agentsStop: (mode: StopMode, peerIds?: string[]) => ipcRenderer.invoke('agents:stop', { mode, peerIds }),
  agentsStopState: () => ipcRenderer.invoke('agents:stop-state'),
  agentsExit: (tileIds: string[]) => ipcRenderer.invoke('agents:exit', { tileIds }),
  removeWorktree: (path: string) => ipcRenderer.invoke('worktree:remove', path),
  listWorktrees: () => ipcRenderer.invoke('worktree:list'),
  createWorktree: (branch: string) => ipcRenderer.invoke('worktree:create', branch),
  journalList: (kind?: string | null) => ipcRenderer.invoke('journal:list', kind ?? null),
  journalExport: () => ipcRenderer.invoke('journal:export'),
  collectDiff: (dir: string) => ipcRenderer.invoke('diff:collect', dir),
  collectFileDiff: (dir: string, path: string) =>
    ipcRenderer.invoke('diff:collect-file', dir, path),
  reviewDiff: (dir: string) => ipcRenderer.invoke('diff:review', dir),
  explorerRoots: () => ipcRenderer.invoke('explorer:roots'),
  explorerList: (root: string, rel: string) => ipcRenderer.invoke('explorer:list', root, rel),
  explorerRead: (root: string, rel: string) => ipcRenderer.invoke('explorer:read', root, rel),
  rulesList: () => ipcRenderer.invoke('rules:list'),
  rulesSetEnabled: (toggleKey: string, enabled: boolean) =>
    ipcRenderer.invoke('rules:set-enabled', toggleKey, enabled),
  rulesSaveGlobal: (text: string, expectedHash: string | null) =>
    ipcRenderer.invoke('rules:save-global', text, expectedHash),
  rulesSaveRepo: (projectDir: string, text: string, expectedHash: string | null, expectedPath: string) =>
    ipcRenderer.invoke('rules:save-repo', projectDir, text, expectedHash, expectedPath),
  rulesApproveRepo: (projectDir: string, hash: string) =>
    ipcRenderer.invoke('rules:approve-repo', projectDir, hash),
  rulesTest: (rule: unknown, sampleText: string, opts?: TtsrTestOptions) =>
    ipcRenderer.invoke('rules:test', rule, sampleText, opts),
  getBrowserPreloadPath: () => ipcRenderer.invoke('browser:preload-path'),
  captureBrowser: (webContentsId: number) => ipcRenderer.invoke('browser:capture', webContentsId),
  saveAnnotation: (dataUrl: string) => ipcRenderer.invoke('browser:save-annotation', dataUrl),
  saveRecording: (data: Uint8Array, ext: 'mp4' | 'webm') =>
    ipcRenderer.invoke('browser:save-recording', data, ext),
  listCaptureWindows: () => ipcRenderer.invoke('design:list-windows'),
  captureWindow: (id: string) => ipcRenderer.invoke('design:capture-window', id),
  loadReview: () => ipcRenderer.invoke('browser:review-load'),
  saveReview: (state) => ipcRenderer.invoke('browser:review-save', state),
  clearReview: () => ipcRenderer.invoke('browser:review-clear'),
  ensureSupervisor: (trigger) => ipcRenderer.invoke('supervisor:ensure', trigger),
  askHelp: (question: string, view: DeckView, transcript: HelpExchange[], selection?: HelpSelection) =>
    ipcRenderer.invoke('help:ask', question, view, transcript, selection),
  askDigest: () => ipcRenderer.invoke('help:digest'),

  listTemplates: () => ipcRenderer.invoke('template:list'),
  readTemplateFile: (path: string) => ipcRenderer.invoke('template:read', path),
  writeTemplateFile: (name, local, tpl, sourcePath) =>
    ipcRenderer.invoke('template:write', name, local, tpl, sourcePath),
  exportTemplate: (name: string, local: boolean) =>
    ipcRenderer.invoke('template:export', name, local),
  applyTemplate: (path: string, mode: 'append' | 'replace') =>
    ipcRenderer.invoke('template:apply', path, mode),
  deleteTemplate: (path: string) => ipcRenderer.invoke('template:delete', path),

  listSnippets: () => ipcRenderer.invoke('snippet:list'),
  saveSnippet: (name: string, local: boolean, text: string) =>
    ipcRenderer.invoke('snippet:save', name, local, text),
  deleteSnippet: (path: string) => ipcRenderer.invoke('snippet:delete', path),

  modelCatalogs: (refresh?: boolean) => ipcRenderer.invoke('models:catalog', refresh),
  usageRead: (refresh?: boolean) => ipcRenderer.invoke('usage:read', refresh),
  graphList: () => ipcRenderer.invoke('graph:list'),
  graphCreate: (name: string) => ipcRenderer.invoke('graph:create', name),
  graphDelete: (id: string) => ipcRenderer.invoke('graph:delete', id),
  graphSave: (doc) => ipcRenderer.invoke('graph:save', doc),
  graphCompile: (graphId: string, nodeId: string) =>
    ipcRenderer.invoke('graph:compile', graphId, nodeId),
  graphInfer: (graphId, req) => ipcRenderer.invoke('graph:infer', graphId, req),
  graphDraftOpen: (draft) => ipcRenderer.invoke('graphDraft:open', draft),
  inboxHistory: () => ipcRenderer.invoke('inbox:history'),
  approvalReply: (id, text) => ipcRenderer.invoke('approvals:reply', id, text),
  approvalDecline: (id) => ipcRenderer.invoke('approvals:decline', id),
  approvalAck: (id) => ipcRenderer.invoke('approvals:ack', id),
  approvalAllow: (id) => ipcRenderer.invoke('approvals:allow', id),
  approvalAnswers: (id, answers) => ipcRenderer.invoke('approvals:answers', id, answers),
  approvalHandback: (id) => ipcRenderer.invoke('approvals:handback', id),
  inboxReply: (entry, text) => ipcRenderer.invoke('inbox:reply', entry, text),
  inboxAckState: () => ipcRenderer.invoke('inbox:ack-state'),
  inboxMarkSeen: (entry) => ipcRenderer.invoke('inbox:mark-seen', entry),
  inboxAck: (entry) => ipcRenderer.invoke('inbox:ack', entry),
  inboxDelete: (ids: number[]) => ipcRenderer.invoke('inbox:delete', ids),
  inboxArchive: () => ipcRenderer.invoke('inbox:archive'),

  companionStart: (selection) => ipcRenderer.invoke('companion:start', selection),
  companionInterfaces: () => ipcRenderer.invoke('companion:interfaces'),
  companionStop: () => ipcRenderer.invoke('companion:stop'),
  companionStatus: () => ipcRenderer.invoke('companion:status'),
  openNotes: (noteId) => ipcRenderer.invoke('notes:open', noteId),
  notesForCard: (cardId) => ipcRenderer.invoke('notes:for-card', cardId),
  notesBadge: () => ipcRenderer.invoke('notes:badge'),
  onNotesBadgeChanged: (cb) => subscribe('notes:badge-changed', () => cb()),
  approvalChannels: () => ipcRenderer.invoke('approvals:channels'),
  approvalPendingList: () => ipcRenderer.invoke('approvals:pending-list'),
  approvalConnect: (kind: 'telegram' | 'discord' | 'ntfy', args: { token?: string; server?: string }) =>
    ipcRenderer.invoke('approvals:connect', kind, args),
  approvalDisconnect: (kind: 'telegram' | 'discord' | 'ntfy') =>
    ipcRenderer.invoke('approvals:disconnect', kind),
  approvalEnrolmentExport: () => ipcRenderer.invoke('approvals:enrolment-export'),
  approvalEnrolmentApply: (payload: unknown) =>
    ipcRenderer.invoke('approvals:enrolment-apply', payload),
  companionDevices: () => ipcRenderer.invoke('companion:devices'),
  companionRevoke: (id: string) => ipcRenderer.invoke('companion:revoke', id),
  companionRevokeAll: () => ipcRenderer.invoke('companion:revoke-all'),
  companionCandidates: () => ipcRenderer.invoke('companion:candidates'),
  companionConfirm: (ref) => ipcRenderer.invoke('companion:confirm', ref),
  companionReject: (ref) => ipcRenderer.invoke('companion:reject', ref),
  onCompanionChanged: (cb) => subscribe('companion:changed', cb),
  onCompanionDeviceConnected: (cb) => subscribe('companion:device-connected', cb),

  onPtyData: (cb: (e: PtyDataEvent) => void) => onPtyDataMux(cb),
  onPtyExit: (cb: (e: PtyExitEvent) => void) => onPtyExitMux(cb),
  onSessionsChanged: (cb: (sessions: SessionRuntime[]) => void) =>
    subscribe('sessions:changed', cb),
  onSessionThinking: (cb: (e: SessionThinkingEvent) => void) =>
    subscribe('session:thinking', cb),
  onSessionQuota: (cb: (e: SessionQuotaEvent) => void) => subscribe('session:quota', cb),
  onSessionSequence: (cb: (view: SessionSequenceView) => void) => subscribe('sessions:sequence', cb),
  onApprovalNotApplied: (cb: (e: ApprovalNotAppliedEvent) => void) => subscribe('approvals:not-applied', cb),
  onSessionAttention: (cb: (e: SessionAttentionEvent) => void) =>
    subscribe('session:attention', cb),
  onInboxMessages: (cb: (messages: InboxMessage[]) => void) => subscribe('inbox:new', cb),
  onInboxCleared: (cb: () => void) => subscribe('inbox:cleared', () => cb()),
  onInboxArchive: (cb) => subscribe('inbox:archive-changed', cb),
  onPendingApprovals: (cb) => subscribe('approvals:pending', cb),
  onGraphDrafts: (cb) => subscribe('graphDrafts:update', cb),
  onRoadmapSync: (cb: (event: RoadmapSyncEvent) => void) => subscribe('roadmap:sync', cb),
  onRoadmapLotProposals: (cb) => subscribe('roadmapSync:lotProposalsChanged', cb),
  onPeersConfig: (cb: (summary: PeersConfigSummary) => void) => subscribe('peersConfig:summary', cb),
  onInboxOpen: (cb: (target?: InboxOpenTarget) => void) =>
    subscribe<InboxOpenTarget | undefined>('inbox:open', (target) => cb(target)),
  onFocusSession: (cb: (id: string) => void) => subscribe('session:focus', cb),
  onNotificationSound: (cb) => subscribe('notify:sound', cb),
  notificationSoundReady: () => ipcRenderer.send('notify:sound-ready'),
  onDesignPick: (cb: (event: DesignPickEvent) => void) => subscribe('design:pick', cb),
  onConfigChanged: (cb: (config: AppConfig) => void) => subscribe('config:changed', cb),
  onRulesChanged: (cb: (list: TtsrRulesList) => void) => subscribe('rules:changed', cb),
  onMenuSettings: (cb: () => void) => subscribe('menu:settings', () => cb()),
  onMenuNewClear: (cb: () => void) => subscribe('menu:new-clear', () => cb()),
  onMenuSave: (cb: () => void) => subscribe('menu:save', () => cb()),
  onMenuSaveAs: (cb: () => void) => subscribe('menu:save-as', () => cb()),
  onMenuRestore: (cb: () => void) => subscribe('menu:restore', () => cb()),
  onMenuListWorkspaces: (cb: () => void) => subscribe('menu:list', () => cb()),
  onMenuUseTemplate: (cb: () => void) => subscribe('menu:use-template', () => cb()),
  onMenuEditTemplate: (cb: () => void) => subscribe('menu:edit-template', () => cb()),
  onMenuSaveTemplate: (cb: () => void) => subscribe('menu:save-template', () => cb()),
  onWorkspaceCurrent: (cb: (ws: WorkspaceSummary | null) => void) =>
    subscribe('workspace:current', cb),
  onBrokerStatus: (cb: (status: BrokerStatusEvent) => void) => subscribe('broker:status', cb),
  onOperatorTrustStatus: (cb: (status: OperatorTrustStatusEvent) => void) =>
    subscribe('operator-trust:status', cb)
}

contextBridge.exposeInMainWorld('api', api)
