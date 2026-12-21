// 所有 AI 接口使用同一错误外形。上游报文、请求头、密钥和本机绝对路径
// 不会进入 message 或 details。
export class AiError extends Error {
  constructor(status, code, message, { retryable = false, details = null, requestId = null } = {}) {
    super(message)
    this.name = 'AiError'
    this.status = status
    this.code = code
    this.retryable = retryable
    this.details = details
    this.requestId = requestId
  }
  body() {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details, requestId: this.requestId }
  }
}

export function errorBody(error, requestId = null) {
  if (error instanceof AiError) {
    if (requestId && !error.requestId) error.requestId = requestId
    return { status: error.status, body: error.body() }
  }
  // 数据库异常和第三方异常只记录稳定错误码，正文留在本机进程日志以外的地方也不收集。
  if (process.env.MODELSTUDIO_AI_DEBUG === '1') console.error(error)
  const code = typeof error?.code === 'string' && /^[a-z0-9_]+$/i.test(error.code) ? error.code : 'internal_error'
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return { status: 409, body: { code: 'conflict', message: '资源名称或唯一标识已存在。', retryable: false, details: null, requestId } }
  }
  return { status: 500, body: { code: 'internal_error', message: '数据服务异常，请稍后重试或查看本机服务日志。', retryable: true, details: { cause: code }, requestId } }
}

export function assert(condition, status, code, message, options) {
  if (!condition) throw new AiError(status, code, message, options)
}

export function safeErrorText(error) {
  if (!error) return null
  if (error instanceof AiError) return error.code
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return 'aborted'
  if (typeof error?.statusCode === 'number') return 'upstream_' + error.statusCode
  return typeof error?.code === 'string' ? error.code : 'upstream_error'
}
