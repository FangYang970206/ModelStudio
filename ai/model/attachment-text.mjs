// 允许常见的文本排版字符，拦截二进制文件中常见的控制字符。
export function isAttachmentText(text) {
  return typeof text === 'string' && text.isWellFormed() && !/[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]/.test(text)
}

export function decodeAttachmentText(bytes) {
  const hasUtf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  let text
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes)
  } catch (error) {
    if (hasUtf8Bom || encoding !== 'utf-8') throw error
    text = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
  }
  if (!isAttachmentText(text)) throw new TypeError('附件包含非文本字符。')
  return text
}
