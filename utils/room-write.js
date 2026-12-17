// 每个房间的每个座位同一时间只发起一笔记分。页面重建时继续使用原请求号。
const inMemory = new Map()

function keyFor(roomId, sourceId) {
  return 'poker_pending_score_' + roomId + '_' + sourceId
}

function read(roomId, sourceId) {
  const key = keyFor(roomId, sourceId)
  if (inMemory.has(key)) return inMemory.get(key)
  try {
    const score = wx.getStorageSync(key)
    if (score && score.roomId === roomId && score.sourceId === sourceId && score.requestId) return score
  } catch (err) {
    console.error('read pending score failed', err)
  }
  return null
}

function remember(score) {
  const key = keyFor(score.roomId, score.sourceId)
  inMemory.set(key, score)
  try {
    wx.setStorageSync(key, score)
  } catch (err) {
    console.error('cache pending score failed', err)
  }
}

function clear(score) {
  const key = keyFor(score.roomId, score.sourceId)
  const current = read(score.roomId, score.sourceId)
  if (!current || current.requestId !== score.requestId) return
  inMemory.delete(key)
  try {
    wx.removeStorageSync(key)
  } catch (err) {
    console.error('clear pending score failed', err)
  }
}

function outcome(room, score) {
  const key = score.sourceId + ':' + score.requestId
  if ((room.revokedRequests || []).includes(key)) return 'revoked'
  if (room.rounds.some(round => round.requestKey === key)) return 'saved'
  if (room.status !== 'playing') return 'ended'
  if (!room.players.some(p => p.id === score.targetId)) return 'missing'
  return 'pending'
}

module.exports = { read, remember, clear, outcome }
