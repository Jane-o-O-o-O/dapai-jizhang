// 输入法确认返回字符串，原生表单提交返回按字段名组织的对象。
function submittedValue(event, fallback = '', field = '') {
  const value = event && event.detail && event.detail.value
  if (typeof value === 'string') return value
  if (value && typeof value[field] === 'string') return value[field]
  return fallback
}

function onKeyboardHeightChange(event) {
  const height = Math.max(0, Number(event.detail.height) || 0)
  if (height !== this.data.keyboardHeight) this.setData({ keyboardHeight: height })
}

function onNicknameInput(event) {
  this.nicknameDraft = event.detail.value
}

function onAvatarError(event) {
  const message = event.detail.errMsg || ''
  if (/cancel/i.test(message)) return
  const title = /privacy|auth|permission/i.test(message) ? '请允许微信选择头像' : '头像选择失败，请重试'
  wx.showToast({ title, icon: 'none' })
}

// 优先使用微信表单提交的最终值。部分 PC 点击只触发 tap，等原生提交和失焦事件后再兜底。
function submitOnTap(page, handler, initialName) {
  clearTimeout(page.submitTimer)
  page.submitTimer = setTimeout(() => {
    const value = page.nicknameDraft === undefined ? initialName : page.nicknameDraft
    handler.call(page, { detail: { value } })
  }, 120)
}

// PC 端输入框聚焦时由 bindconfirm 负责确认，页面只监听取消操作。
function listenForEscape(page) {
  if (page.escapeHandler || !wx.onKeyDown || !wx.offKeyDown) return
  page.escapeHandler = event => {
    if (event.key === 'Escape' || event.code === 'Escape') page.onEscape()
  }
  wx.onKeyDown(page.escapeHandler)
}

function stopListening(page) {
  if (page.escapeHandler) wx.offKeyDown(page.escapeHandler)
  page.escapeHandler = null
}

async function withLoading(title, operation) {
  wx.showLoading({ title, mask: true })
  try {
    return await operation()
  } finally {
    wx.hideLoading()
  }
}

module.exports = {
  submittedValue,
  onNicknameInput,
  onAvatarError,
  submitOnTap,
  onKeyboardHeightChange,
  listenForEscape,
  stopListening,
  withLoading
}
