export interface RedactOptions {
  /** Workdir paths to replace with a placeholder. Longest first. */
  workdirs?: string[]
  placeholder?: string
}

const DEFAULT_PLACEHOLDER = '[redacted]'
const SECRET_FIELD_PATTERN = /('?(?:api[_-]?key|token|secret|password|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key)'?"?\s*[:=]\s*"?)([^"',\s}]+)/gi

const PATTERNS: RegExp[] = [
  // Bearer / basic authorization headers
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // OpenAI / Anthropic style keys
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  // GitHub tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/g,
  // AWS access key ids
  /\bAKIA[0-9A-Z]{12,}\b/g,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{12,}\b/g,
  // Slack tokens
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  // JWTs
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
]

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Remove secrets and (optionally) local filesystem paths from text before it
 * can reach an external LLM. Deterministic, no config, no network.
 */
export function redact(text: string, options: RedactOptions = {}): string {
  const placeholder = options.placeholder ?? DEFAULT_PLACEHOLDER
  if (!text) return text

  let out = text
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, placeholder)
  }
  out = out.replace(SECRET_FIELD_PATTERN, (_match, prefix: string) => `${prefix}${placeholder}`)

  const workdirs = [...(options.workdirs ?? [])]
    .map((w) => w.trim().replace(/\/+$/, ''))
    .filter((w) => w.length > 2)
    .sort((a, b) => b.length - a.length)
  for (const dir of workdirs) {
    out = out.replace(new RegExp(escapeRegExp(dir), 'g'), '<workdir>')
  }
  return out
}

export const REDACTION_PATTERNS: ReadonlyArray<RegExp> = PATTERNS
