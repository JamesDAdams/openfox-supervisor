import { describe, expect, it } from 'vitest'
import { redact } from './redactor.js'

describe('redact', () => {
  it('masks API keys and bearer tokens', () => {
    const input = 'key=sk-abcdefghijklmnop and Authorization: Bearer abcdef1234567890'
    const output = redact(input)
    expect(output).not.toContain('sk-abcdefghijklmnop')
    expect(output).not.toContain('abcdef1234567890')
    expect(output).toContain('[redacted]')
  })

  it('masks JSON secret fields', () => {
    const output = redact('{"apiKey":"oc_sk_supersecretvalue","name":"demo"}')
    expect(output).not.toContain('oc_sk_supersecretvalue')
    expect(output).toContain('"name":"demo"')
  })

  it('masks workdir paths when provided', () => {
    const output = redact('working in /Users/me/secret-project and /Users/me/secret-project/sub', {
      workdirs: ['/Users/me/secret-project'],
    })
    expect(output).not.toContain('/Users/me/secret-project')
    expect(output).toContain('<workdir>')
  })

  it('leaves ordinary text untouched', () => {
    const text = 'Session build finished with 3 findings in project alpha.'
    expect(redact(text)).toBe(text)
  })
})
