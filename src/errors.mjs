export class PolicyError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'PolicyError'
    this.code = code
    this.detail = detail
  }
}

export function fail(code, message, detail) {
  throw new PolicyError(code, message, detail)
}

export function assertPolicy(condition, code, message, detail) {
  if (!condition) fail(code, message, detail)
}
