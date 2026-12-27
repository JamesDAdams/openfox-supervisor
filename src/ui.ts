import type { DeclarativeNode, LocalizedString } from './openfox.js'
import type { BoardState, DispatchDraft, EscalationItem, SupervisorFinding } from './types.js'

export const SUPERVISOR_PANEL_ID = 'supervisor-board'
export const SUPERVISOR_MENU_ACTION_ID = 'supervisor-open'

export const FINDING_LABELS: Record<SupervisorFinding['kind'], LocalizedString> = {
  contradiction: { en: 'Contradiction', fr: 'Contradiction' },
  blocker: { en: 'Blocked', fr: 'Bloqué' },
  timeout: { en: 'Timeout', fr: 'Expiration' },
  file_conflict: { en: 'File conflict', fr: 'Conflit de fichier' },
  orphan_escalation: { en: 'Orphan escalation', fr: 'Escalade orpheline' },
}

export interface SupervisorDraftState {
  chatInput: string
  resolveInputs: Record<string, string>
}

export function estimateBoardContent(board: BoardState): DeclarativeNode[] {
  const agents = board.agents
  const agentRows = agents.map((agent) => [
    agent.projectName,
    `${agent.title} (${agent.sessionId.slice(0, 8)})`,
    agent.state ?? '—',
    agent.phase,
    agent.isRunning ? 'yes' : 'no',
    agent.waitingForUser ? 'yes' : 'no',
    agent.activeSubAgent?.subAgentType ?? '—',
    agent.workflowStep ?? '—',
  ])

  const findingRows = board.findings.map((f) => [
    FINDING_LABELS[f.kind].en,
    f.severity,
    f.sessionIds.map((id) => id.slice(0, 8)).join(', '),
    f.summary,
  ])

  const children: DeclarativeNode[] = [
    {
      type: 'keyValue',
      items: [
        { key: { en: 'Sessions', fr: 'Sessions' }, value: String(board.counts.sessions) },
        { key: { en: 'Running', fr: 'En cours' }, value: String(board.counts.running) },
        { key: { en: 'Waiting', fr: 'En attente' }, value: String(board.counts.waiting) },
        { key: { en: 'Sub-agents', fr: 'Sous-agents' }, value: String(board.counts.subAgents) },
        { key: { en: 'Findings', fr: 'Constats' }, value: String(board.counts.findings) },
        { key: { en: 'Open escalations', fr: 'Escalades ouvertes' }, value: String(board.counts.openEscalations) },
        { key: { en: 'Draft dispatches', fr: 'Envois brouillons' }, value: String(board.counts.draftDispatches) },
      ],
    },
    { type: 'table', columns: [
      { en: 'Project', fr: 'Projet' },
      { en: 'Session', fr: 'Session' },
      { en: 'State', fr: 'État' },
      { en: 'Phase', fr: 'Phase' },
      { en: 'Running', fr: 'En cours' },
      { en: 'Waiting', fr: 'En attente' },
      { en: 'Sub-agent', fr: 'Sous-agent' },
      { en: 'Step', fr: 'Étape' },
    ], rows: agentRows },
    { type: 'table', columns: [
      { en: 'Kind', fr: 'Type' },
      { en: 'Severity', fr: 'Gravité' },
      { en: 'Sessions', fr: 'Sessions' },
      { en: 'Summary', fr: 'Résumé' },
    ], rows: findingRows },
  ]

  return children
}

function escalationNodes(escalations: EscalationItem[], drafts: SupervisorDraftState): DeclarativeNode[] {
  if (escalations.length === 0) {
    return [{ type: 'text', text: { en: 'No open escalation.', fr: 'Aucune escalade ouverte.' }, muted: true }]
  }
  return escalations.map((item) => ({
    type: 'card',
    title: {
      en: `${item.kind === 'question' ? 'Question' : 'Confirmation'} — ${item.sessionId.slice(0, 8)}`,
      fr: `${item.kind === 'question' ? 'Question' : 'Confirmation'} — ${item.sessionId.slice(0, 8)}`,
    },
    children: [
      { type: 'text', text: { en: item.prompt, fr: item.prompt } },
      ...(item.paths && item.paths.length > 0
        ? [{ type: 'text' as const, text: { en: item.paths.join(', '), fr: item.paths.join(', ') }, muted: true }]
        : []),
      {
        type: 'input',
        id: `resolve-${item.id}`,
        label: { en: 'Reply / message to the agent', fr: 'Réponse / message à l’agent' },
        inputType: 'text',
        defaultValue: drafts.resolveInputs[item.id] ?? '',
        onChange: { kind: 'rpc', method: 'setResolveDraft', params: { id: item.id } },
      },
      {
        type: 'stack',
        direction: 'row',
        gap: 'sm',
        children: [
          ...(item.kind === 'question'
            ? [
                {
                  type: 'button' as const,
                  label: { en: 'Resolve', fr: 'Résoudre' },
                  variant: 'primary' as const,
                  onActivate: { kind: 'rpc' as const, method: 'escalations.resolve', params: { id: item.id } },
                },
              ]
            : [
                {
                  type: 'button' as const,
                  label: { en: 'Approve', fr: 'Approuver' },
                  variant: 'primary' as const,
                  onActivate: {
                    kind: 'rpc' as const,
                    method: 'escalations.resolve',
                    params: { id: item.id, approved: true },
                  },
                },
                {
                  type: 'button' as const,
                  label: { en: 'Deny', fr: 'Refuser' },
                  variant: 'danger' as const,
                  onActivate: {
                    kind: 'rpc' as const,
                    method: 'escalations.resolve',
                    params: { id: item.id, approved: false },
                  },
                },
              ]),
        ],
      },
    ],
  }))
}

function dispatchNodes(dispatches: DispatchDraft[]): DeclarativeNode[] {
  if (dispatches.length === 0) {
    return [{ type: 'text', text: { en: 'No pending draft.', fr: 'Aucun brouillon en attente.' }, muted: true }]
  }
  return dispatches.map((d) => ({
    type: 'card',
    title: { en: `Draft → ${d.sessionId.slice(0, 8)}`, fr: `Brouillon → ${d.sessionId.slice(0, 8)}` },
    children: [
      { type: 'text', text: { en: d.content, fr: d.content } },
      { type: 'text', text: { en: d.reason, fr: d.reason }, muted: true },
      {
        type: 'stack',
        direction: 'row',
        gap: 'sm',
        children: [
          {
            type: 'button',
            label: { en: 'Approve and send', fr: 'Approuver et envoyer' },
            variant: 'primary',
            onActivate: { kind: 'rpc', method: 'dispatches.approve', params: { id: d.id } },
          },
        ],
      },
    ],
  }))
}

export function buildPanelContent(
  board: BoardState,
  drafts: SupervisorDraftState,
  lastAnswer: string | undefined,
  lastError: string | undefined,
): DeclarativeNode[] {
  const content: DeclarativeNode[] = [
    {
      type: 'stack',
      direction: 'row',
      gap: 'sm',
      children: [
        {
          type: 'button',
          label: { en: 'Refresh board', fr: 'Rafraîchir le tableau' },
          onActivate: { kind: 'rpc', method: 'board' },
        },
        {
          type: 'button',
          label: { en: 'Close', fr: 'Fermer' },
          variant: 'ghost',
          onActivate: { kind: 'closePanel' },
        },
      ],
    },
    ...(lastError
      ? [
          {
            type: 'callout' as const,
            tone: 'danger' as const,
            title: { en: 'Supervisor error', fr: 'Erreur du superviseur' },
            text: { en: lastError, fr: lastError },
          },
        ]
      : []),
    ...estimateBoardContent(board),
    { type: 'divider' },
    {
      type: 'card',
      title: { en: 'Escalations', fr: 'Escalades' },
      children: escalationNodes(board.escalations, drafts),
    },
    {
      type: 'card',
      title: { en: 'Draft dispatches', fr: 'Envois en brouillon' },
      children: dispatchNodes(board.dispatches),
    },
    {
      type: 'card',
      title: { en: 'Supervisor chat', fr: 'Discussion superviseur' },
      children: [
        {
          type: 'input',
          id: 'supervisor-chat',
          inputType: 'textarea',
          rows: 3,
          label: { en: 'Ask the supervisor', fr: 'Demander au superviseur' },
          placeholder: {
            en: 'What is the state? Reply X to agent Y.',
            fr: 'Quel est l’état ? Réponds X à l’agent Y.',
          },
          defaultValue: drafts.chatInput,
          onChange: { kind: 'rpc', method: 'setChatDraft' },
        },
        {
          type: 'stack',
          direction: 'row',
          gap: 'sm',
          children: [
            {
              type: 'button',
              label: { en: 'Send', fr: 'Envoyer' },
              variant: 'primary',
              onActivate: { kind: 'rpc', method: 'chat' },
            },
          ],
        },
        ...(lastAnswer
          ? [
              {
                type: 'callout' as const,
                tone: 'info' as const,
                title: { en: 'Supervisor answer', fr: 'Réponse du superviseur' },
                text: { en: lastAnswer, fr: lastAnswer },
              },
            ]
          : []),
      ],
    },
  ]
  return content
}
