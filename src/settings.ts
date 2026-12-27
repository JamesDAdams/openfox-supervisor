import type { LocalizedString, PluginSettingsSchema, PluginSettingValue } from './openfox.js'

export const SETTINGS_KEYS = {
  TRIAGE_MODEL: 'triageModel',
  ESCALATION_MODEL: 'escalationModel',
  PROVIDER_ID: 'providerId',
  MODE: 'mode',
  IDLE_TIMEOUT_MS: 'idleTimeoutMs',
  TICK_DEBOUNCE_MS: 'tickDebounceMs',
  MASK_WORKDIR_PATHS: 'maskWorkdirPaths',
  MAX_PROMPT_CHARS: 'maxPromptChars',
} as const

export const SETTINGS: PluginSettingsSchema = {
  fields: [
    {
      section: { en: 'Models', fr: 'Modèles' },
      key: SETTINGS_KEYS.TRIAGE_MODEL,
      type: 'text',
      label: { en: 'Triage model', fr: 'Modèle de triage' },
      description: {
        en: 'Model used for board summaries and supervisor chat. Leave empty to use the active default model.',
        fr: 'Modèle utilisé pour les résumés du tableau et la discussion superviseur. Laisser vide pour utiliser le modèle par défaut.',
      },
      default: '',
    },
    {
      key: SETTINGS_KEYS.ESCALATION_MODEL,
      type: 'text',
      label: { en: 'Escalation model', fr: 'Modèle d’escalade' },
      description: {
        en: 'Optional model for escalation synthesis and arbitration. Falls back to the triage model when empty.',
        fr: 'Modèle optionnel pour la synthèse et l’arbitrage des escalades. Retombe sur le modèle de triage s’il est vide.',
      },
      default: '',
    },
    {
      key: SETTINGS_KEYS.PROVIDER_ID,
      type: 'text',
      label: { en: 'Provider id', fr: 'Identifiant du fournisseur' },
      description: {
        en: 'Provider used for supervisor calls. Leave empty to follow the active provider.',
        fr: 'Fournisseur utilisé pour les appels superviseur. Laisser vide pour suivre le fournisseur actif.',
      },
      default: '',
    },
    {
      section: { en: 'Behavior', fr: 'Comportement' },
      key: SETTINGS_KEYS.MODE,
      type: 'select',
      label: { en: 'Dispatch mode', fr: 'Mode d’envoi' },
      description: {
        en: 'draft_only keeps every message to an agent as a draft until you approve it. auto_dispatch sends proposals immediately.',
        fr: 'draft_only garde chaque message vers un agent en brouillon jusqu’à validation. auto_dispatch envoie les propositions immédiatement.',
      },
      options: [
        { value: 'draft_only', label: { en: 'Draft only', fr: 'Brouillon uniquement' } },
        { value: 'auto_dispatch', label: { en: 'Auto dispatch', fr: 'Envoi automatique' } },
      ],
      default: 'draft_only',
    },
    {
      key: SETTINGS_KEYS.IDLE_TIMEOUT_MS,
      type: 'number',
      label: { en: 'Stall timeout (ms)', fr: 'Délai d’immobilisme (ms)' },
      description: {
        en: 'A running or waiting session untouched for longer than this is flagged as a timeout.',
        fr: 'Une session en cours ou en attente sans activité au-delà de ce délai est signalée comme expirée.',
      },
      default: 600000,
    },
    {
      key: SETTINGS_KEYS.TICK_DEBOUNCE_MS,
      type: 'number',
      label: { en: 'Refresh debounce (ms)', fr: 'Anti-rebond de rafraîchissement (ms)' },
      description: {
        en: 'How long to coalesce EventStore hook activity before recomputing the board.',
        fr: 'Durée de regroupement de l’activité des hooks avant de recalculer le tableau.',
      },
      default: 3000,
    },
    {
      key: SETTINGS_KEYS.MASK_WORKDIR_PATHS,
      type: 'boolean',
      label: { en: 'Mask workdir paths', fr: 'Masquer les chemins de travail' },
      description: {
        en: 'Replace configured project workdirs with a placeholder before sending state to the LLM.',
        fr: 'Remplacer les répertoires de travail configurés par un espace réservé avant d’envoyer l’état au LLM.',
      },
      default: true,
    },
    {
      key: SETTINGS_KEYS.MAX_PROMPT_CHARS,
      type: 'number',
      label: { en: 'Max prompt characters', fr: 'Caractères max du prompt' },
      description: {
        en: 'Hard cap on the compact board state sent to the LLM.',
        fr: 'Plafond strict de l’état compact du tableau envoyé au LLM.',
      },
      default: 12000,
    },
  ],
}

export interface SupervisorSettings {
  triageModel: string
  escalationModel: string
  providerId: string
  mode: 'draft_only' | 'auto_dispatch'
  idleTimeoutMs: number
  tickDebounceMs: number
  maskWorkdirPaths: boolean
  maxPromptChars: number
}

export const DEFAULT_SUPERVISOR_SETTINGS: SupervisorSettings = {
  triageModel: '',
  escalationModel: '',
  providerId: '',
  mode: 'draft_only',
  idleTimeoutMs: 600_000,
  tickDebounceMs: 3000,
  maskWorkdirPaths: true,
  maxPromptChars: 12_000,
}

function str(value: PluginSettingValue | undefined, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: PluginSettingValue | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function parseSettings(values: Record<string, PluginSettingValue>): SupervisorSettings {
  const mode = values[SETTINGS_KEYS.MODE] === 'auto_dispatch' ? 'auto_dispatch' : 'draft_only'
  return {
    triageModel: str(values[SETTINGS_KEYS.TRIAGE_MODEL], '').trim(),
    escalationModel: str(values[SETTINGS_KEYS.ESCALATION_MODEL], '').trim(),
    providerId: str(values[SETTINGS_KEYS.PROVIDER_ID], '').trim(),
    mode,
    idleTimeoutMs: Math.max(10_000, num(values[SETTINGS_KEYS.IDLE_TIMEOUT_MS], DEFAULT_SUPERVISOR_SETTINGS.idleTimeoutMs)),
    tickDebounceMs: Math.max(250, num(values[SETTINGS_KEYS.TICK_DEBOUNCE_MS], DEFAULT_SUPERVISOR_SETTINGS.tickDebounceMs)),
    maskWorkdirPaths: values[SETTINGS_KEYS.MASK_WORKDIR_PATHS] !== false,
    maxPromptChars: Math.max(500, num(values[SETTINGS_KEYS.MAX_PROMPT_CHARS], DEFAULT_SUPERVISOR_SETTINGS.maxPromptChars)),
  }
}

export const DRAFT_MODE_LABELS: Record<'draft_only' | 'auto_dispatch', LocalizedString> = {
  draft_only: { en: 'Draft only', fr: 'Brouillon uniquement' },
  auto_dispatch: { en: 'Auto dispatch', fr: 'Envoi automatique' },
}
