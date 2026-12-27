/**
 * Minimal local mirror of the `openfox/plugin` contract.
 *
 * Plugins in this workspace declare the contract they consume instead of
 * importing host internals, so the plugin builds without the host installed.
 */

export interface LocalizedString {
  en: string
  fr: string
}

export type PluginSettingValue = string | number | boolean

export interface PluginSettingsField {
  key: string
  type:
    | 'text'
    | 'password'
    | 'number'
    | 'boolean'
    | 'select'
    | 'textarea'
    | 'path'
    | 'button'
    | 'status'
    | 'info'
    | 'list'
  label: LocalizedString
  description?: LocalizedString
  default?: PluginSettingValue
  options?: Array<{ value: string; label: LocalizedString }>
  required?: boolean
  secret?: boolean
  placeholder?: string
  width?: 'full' | 'half'
  section?: LocalizedString
  scope?: 'global' | 'project'
}

export interface PluginSettingsSchema {
  fields: PluginSettingsField[]
}

export interface PluginRuntime {
  readonly mode: 'production' | 'development'
  readonly configDirectory: string
}

export interface PluginLogger {
  debug(message: string, context?: Record<string, unknown>): void
  info(message: string, context?: Record<string, unknown>): void
  warn(message: string, context?: Record<string, unknown>): void
  error(message: string, context?: Record<string, unknown>): void
}

export interface PluginSessionSummary {
  sessionId: string
  title: string
  workdir: string
  projectId?: string
  projectName?: string
}

export interface PluginInteractions {
  answerQuestion(callId: string, answer: string, skip?: boolean): boolean
  confirmPath(callId: string, approved: boolean, alwaysAllow?: boolean): boolean
  resumeWorkflow(sessionId: string, choiceId: string): boolean
  getSessionSummary(sessionId: string): PluginSessionSummary | null
}

export interface PluginContext {
  readonly id: string
  readonly version: string
  readonly runtime: PluginRuntime
  readonly logger: PluginLogger
  readonly storage: {
    get(key: string): PluginSettingValue | undefined
    set(key: string, value: PluginSettingValue): void
  }
  readonly interactions?: PluginInteractions
  settings(scope?: 'global' | 'project', projectId?: string): Record<string, PluginSettingValue>
  notify(request: {
    title: LocalizedString
    body?: LocalizedString
    level?: 'info' | 'success' | 'warning' | 'error'
  }): void
  publish(panelId: string | undefined, key: string, value: unknown): void
}

export interface PluginToolContext {
  sessionId: string
  workdir: string
  projectId?: string
  signal?: AbortSignal
}

export type PluginActivation =
  | { kind: 'rpc'; method: string; params?: Record<string, unknown> }
  | { kind: 'openPanel'; panelId: string }
  | { kind: 'closePanel' }
  | { kind: 'openSettings'; tab?: string }
  | { kind: 'openUrl'; url: string }

export type DeclarativeNode =
  | { type: 'text'; text: LocalizedString; muted?: boolean; className?: string }
  | { type: 'keyValue'; items: Array<{ key: LocalizedString; value: string }> }
  | { type: 'table'; columns: LocalizedString[]; rows: string[][] }
  | { type: 'badge'; label: LocalizedString; tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger' }
  | {
      type: 'button'
      label: LocalizedString
      title?: LocalizedString
      variant?: 'default' | 'primary' | 'danger' | 'success' | 'ghost' | 'pill' | 'link'
      icon?: string
      disabled?: boolean
      onActivate?: PluginActivation
    }
  | { type: 'divider' }
  | {
      type: 'stack'
      direction?: 'row' | 'column'
      gap?: 'none' | 'xs' | 'sm' | 'md' | 'lg'
      align?: 'start' | 'center' | 'end' | 'stretch'
      justify?: 'start' | 'center' | 'end' | 'between'
      children: DeclarativeNode[]
    }
  | { type: 'card'; title?: LocalizedString; subtitle?: LocalizedString; children: DeclarativeNode[] }
  | { type: 'callout'; tone?: 'neutral' | 'info' | 'success' | 'warning' | 'danger'; title?: LocalizedString; text: LocalizedString }
  | {
      type: 'input'
      id: string
      inputType?: 'text' | 'number' | 'password' | 'checkbox' | 'textarea'
      label?: LocalizedString
      placeholder?: LocalizedString
      defaultValue?: string
      rows?: number
      disabled?: boolean
      onChange?: PluginActivation
      onBlur?: PluginActivation
    }

export interface PluginUiAction {
  id: string
  slot: string
  label: LocalizedString
  icon?: string
  variant?: 'default' | 'primary' | 'danger' | 'ghost'
  tooltip?: LocalizedString
  onActivate: PluginActivation
}

export interface PluginUiPanel {
  id: string
  title: LocalizedString
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | 'full'
  kind: 'declarative'
  content: DeclarativeNode[]
}

export type PluginHookEvent =
  | 'session.created'
  | 'turn.completed'
  | 'workflow.step.completed'
  | 'workflow.execution.changed'
  | 'task.completed'
  | 'message.created'
  | 'tool.completed'
  | 'llm.completed'
  | 'criterion.updated'
  | 'user.question'
  | 'user.question.resolved'
  | 'user.confirmation'
  | 'user.confirmation.resolved'

export interface PluginHookPayload {
  event: PluginHookEvent
  sessionId: string
  projectId?: string
  timestamp: string
  data: Record<string, unknown>
}

export type PluginHookHandler = (payload: PluginHookPayload) => void | Promise<void>

export type PluginRpcHandler = (
  params: Record<string, unknown>,
  context: PluginToolContext,
) => unknown | Promise<unknown>

export interface PluginRegistry {
  readonly runtime: PluginRuntime
  readonly context: PluginContext
  registerSettings(schema: PluginSettingsSchema): void
  registerUiAction(action: PluginUiAction): void
  registerUiPanel(panel: PluginUiPanel): void
  registerHook(event: PluginHookEvent, handler: PluginHookHandler): void
  registerRpc(method: string, handler: PluginRpcHandler): void
}
