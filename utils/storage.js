// 本地存储工具库

const KEYS = {
  GAMES: 'poker_games',
  USER_PROFILE: 'poker_user_profile',
  ROOMS: 'poker_rooms',
  STORAGE_VERSION: 'poker_storage_version',
  GAME_KEY_PREFIX: 'poker_game_',
  ROOM_KEY_PREFIX: 'poker_room_',
  INITIALIZED: 'poker_initialized'
}

// 生成唯一ID
function genId() {
  return Date.now().toString(36) + Math.random().toString(36).substr(2, 9)
}

function gameStorageKey(id) {
  return KEYS.GAME_KEY_PREFIX + id
}

function roomStorageKey(id) {
  return KEYS.ROOM_KEY_PREFIX + id
}

function isTea(player) {
  return player.role === 'tea' || (!player.openid && player.name === '茶水')
}

function countedGame(game) {
  if (game.status !== 'finished') return game.status !== 'closed'
  const count = game.rounds ? game.rounds.length : game.roundCount
  if (count === 0) return false
  const players = game.players || []
  // 早期本地牌局没有微信身份，按真实座位统计。
  return !players.length || players.filter(player => !isTea(player)).length >= 2
}

function bestPlayer(game) {
  const people = new Set((game.players || []).filter(player => !isTea(player)).map(p => p.id))
  const totals = game.playerTotals || Object.entries(calcGameScores(game)).map(([id, score]) => ({ id, ...score }))
  let winner = null
  for (const item of totals) {
    if (people.has(item.id) && item.total > 0 && (!winner || item.total > winner.total)) winner = item
  }
  return winner
}

function summarizeGame(game) {
  var playerTotals = []
  var topPlayer = null

  if (game.status === 'finished') {
    var scores = calcGameScores(game)
    for (var pid in scores) {
      var item = {
        id: pid,
        name: scores[pid].name,
        total: scores[pid].total
      }
      playerTotals.push(item)
    }
    topPlayer = bestPlayer({ players: game.players, playerTotals })
  }

  return {
    id: game.id,
    typeName: game.typeName,
    players: game.players || [],
    roundCount: game.rounds ? game.rounds.length : (game.roundCount || 0),
    playerTotals: playerTotals,
    topPlayer: topPlayer,
    baseScore: game.baseScore || 1,
    location: game.location || '',
    note: game.note || '',
    status: game.status,
    createdAt: game.createdAt,
    updatedAt: game.updatedAt,
    finishedAt: game.finishedAt || 0
  }
}

function summarizeRoom(room) {
  return {
    id: room.id,
    revision: room.revision || 0,
    name: room.name,
    players: room.players || [],
    status: room.status,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    finishedAt: room.finishedAt || 0
  }
}

function migrateSplitStorage() {
  if (wx.getStorageSync(KEYS.STORAGE_VERSION) === 2) return

  var games = wx.getStorageSync(KEYS.GAMES) || []
  var gameSummaries = []
  for (var i = 0; i < games.length; i++) {
    if (games[i] && games[i].id) {
      if (games[i].rounds) {
        wx.setStorageSync(gameStorageKey(games[i].id), games[i])
        gameSummaries.push(summarizeGame(games[i]))
      } else {
        gameSummaries.push(games[i])
      }
    }
  }
  wx.setStorageSync(KEYS.GAMES, gameSummaries)

  var rooms = wx.getStorageSync(KEYS.ROOMS) || []
  var roomSummaries = []
  for (var j = 0; j < rooms.length; j++) {
    if (rooms[j] && rooms[j].id) {
      if (rooms[j].rounds) {
        wx.setStorageSync(roomStorageKey(rooms[j].id), rooms[j])
        roomSummaries.push(summarizeRoom(rooms[j]))
      } else {
        roomSummaries.push(rooms[j])
      }
    }
  }
  wx.setStorageSync(KEYS.ROOMS, roomSummaries)
  wx.setStorageSync(KEYS.STORAGE_VERSION, 2)
}

// 格式化日期
function formatDate(date, fmt) {
  if (typeof date === 'number') date = new Date(date)
  if (typeof date === 'string') {
    const parsed = Number(date)
    date = Number.isNaN(parsed) ? new Date(date) : new Date(parsed)
  }
  fmt = fmt || 'YYYY-MM-DD HH:mm'
  if (/(Y+)/.test(fmt)) {
    fmt = fmt.replace(RegExp.$1, (date.getFullYear() + '').substr(4 - RegExp.$1.length))
  }
  const o = {
    'M+': date.getMonth() + 1,
    'D+': date.getDate(),
    'H+': date.getHours(),
    'm+': date.getMinutes(),
    's+': date.getSeconds()
  }
  for (let k in o) {
    if (new RegExp('(' + k + ')').test(fmt)) {
      const val = '' + o[k]
      fmt = fmt.replace(RegExp.$1, RegExp.$1.length === 1 ? val : ('00' + val).substr(val.length))
    }
  }
  return fmt
}

// 初始化
function init() {
  const initialized = wx.getStorageSync(KEYS.INITIALIZED)
  if (!initialized) {
    wx.setStorageSync(KEYS.INITIALIZED, true)
  }

  // 确保存储结构存在
  if (!wx.getStorageSync(KEYS.GAMES)) {
    wx.setStorageSync(KEYS.GAMES, [])
  }
  if (!wx.getStorageSync(KEYS.ROOMS)) {
    wx.setStorageSync(KEYS.ROOMS, [])
  }
  if (!wx.getStorageSync(KEYS.USER_PROFILE)) {
    wx.setStorageSync(KEYS.USER_PROFILE, { nickname: '', avatarUrl: '' })
  }

  migrateSplitStorage()
}

// ========== 牌局操作 ==========

function getGames() {
  return (wx.getStorageSync(KEYS.GAMES) || []).filter(countedGame)
}

function getGameById(id) {
  const game = wx.getStorageSync(gameStorageKey(id))
  if (game) return game

  const games = getGames()
  return games.find(g => g.id === id) || null
}

function saveGame(game) {
  const games = wx.getStorageSync(KEYS.GAMES) || []
  const index = games.findIndex(g => g.id === game.id)
  const summary = summarizeGame(game)
  if (index >= 0) {
    games[index] = summary
  } else {
    games.unshift(summary)
  }
  wx.setStorageSync(gameStorageKey(game.id), game)
  wx.setStorageSync(KEYS.GAMES, games)
  return game
}

function deleteGame(id) {
  let games = wx.getStorageSync(KEYS.GAMES) || []
  games = games.filter(g => g.id !== id)
  wx.removeStorageSync(gameStorageKey(id))
  wx.setStorageSync(KEYS.GAMES, games)
}

// ========== 统计 ==========

// 存储继续使用原有的积分数值，运算时以 0.01 积分为整数单位。
function scoreUnits(value) {
  return Math.round(value * 100)
}

function addScores(left, right) {
  return (scoreUnits(left) + scoreUnits(right)) / 100
}

// 计算单个牌局的玩家总分
function calcGameScores(game) {
  const result = {}
  const players = (game && game.players) || []
  const rounds = (game && game.rounds) || []

  players.forEach(p => {
    result[p.id] = { name: p.name, total: 0 }
  })
  if (!game.rounds && Array.isArray(game.playerTotals)) {
    game.playerTotals.forEach(item => {
      if (result[item.id]) result[item.id].total = item.total
    })
  }
  rounds.forEach(round => {
    for (let pid in round.scores) {
      if (result[pid]) {
        result[pid].total = addScores(result[pid].total, round.scores[pid])
      }
    }
  })
  return result
}

// ========== 用户资料 ==========

function getUserProfile() {
  return wx.getStorageSync(KEYS.USER_PROFILE) || { nickname: '', avatarUrl: '' }
}

function saveUserProfile(profile) {
  const existing = getUserProfile()
  const updated = { ...existing, ...profile }
  wx.setStorageSync(KEYS.USER_PROFILE, updated)
  return updated
}

// 获取用户个人统计
function getUserStats() {
  const profile = getUserProfile()
  if (!profile.nickname) {
    return { totalGames: 0, winCount: 0, winRate: 0 }
  }

  const games = getGames()
  let totalGames = 0
  let winCount = 0
  let gamesForWinRate = 0

  games.forEach(game => {
    const players = game.players || []
    const playerEntry = players.some(p => p.openid)
      ? players.find(p => p.openid && p.openid === profile.openid)
      : players.find(p => p.name === profile.nickname)
    if (!playerEntry) return

    // 只统计已结束的牌局
    if (game.status !== 'finished') return

    totalGames++

    const totals = Array.isArray(game.playerTotals) ? game.playerTotals : summarizeGame(game).playerTotals
    const playerScore = totals.find(function (item) {
      return item.id === playerEntry.id
    })
    if (!playerScore) return

    // 积分为0不参与胜率统计
    if (playerScore.total === 0) return

    gamesForWinRate++

    const winner = bestPlayer({ players, playerTotals: totals })
    if (winner && playerScore.total === winner.total) winCount++
  })

  const winRate = gamesForWinRate > 0 ? Math.round(winCount / gamesForWinRate * 100) : 0

  return { totalGames, winCount, winRate }
}

// ========== 房间操作 ==========

function getRooms() {
  return wx.getStorageSync(KEYS.ROOMS) || []
}

function getRoomById(id) {
  var room = wx.getStorageSync(roomStorageKey(id))
  if (room) return room

  var rooms = getRooms()
  for (var i = 0; i < rooms.length; i++) {
    if (rooms[i].id === id) return rooms[i]
  }
  return null
}

function saveRoom(room) {
  var rooms = getRooms()
  var index = -1
  var summary = summarizeRoom(room)
  for (var i = 0; i < rooms.length; i++) {
    if (rooms[i].id === room.id) { index = i; break }
  }
  if (index >= 0) {
    const saved = rooms[index]
    if (saved.revision > (room.revision || 0) || (saved.status !== 'playing' && room.status === 'playing')) {
      return getRoomById(room.id)
    }
    rooms[index] = summary
  } else {
    rooms.unshift(summary)
  }
  wx.setStorageSync(roomStorageKey(room.id), room)
  wx.setStorageSync(KEYS.ROOMS, rooms)
  return room
}

function createRoom(playerName, avatarUrl) {
  // 生成唯一的5位随机房间名（字母+数字）
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  var existingRooms = getRooms()
  var roomName = ''
  var isUnique = false

  while (!isUnique) {
    roomName = ''
    for (var i = 0; i < 5; i++) {
      roomName += chars.charAt(Math.floor(Math.random() * chars.length))
    }

    // 检查房间名是否已存在
    var exists = false
    for (var j = 0; j < existingRooms.length; j++) {
      if (existingRooms[j].name === roomName) {
        exists = true
        break
      }
    }

    if (!exists) {
      isUnique = true
    }
  }

  var room = {
    id: genId(),
    name: roomName,
    players: [
      {
        id: genId(),
        name: playerName,
        avatarUrl: avatarUrl || '',
        score: 0
      },
      {
        id: genId(),
        name: '茶水',
        avatarUrl: '',
        score: 0
      }
    ],
    rounds: [],
    status: 'playing',
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  wx.setStorageSync(roomStorageKey(room.id), room)
  existingRooms.unshift(summarizeRoom(room))
  wx.setStorageSync(KEYS.ROOMS, existingRooms)
  return room
}

function addPlayerToRoom(roomId, playerName, avatarUrl) {
  var room = getRoomById(roomId)
  if (!room || room.status !== 'playing' || !String(playerName || '').trim()) return null

  for (var i = 0; i < room.players.length; i++) {
    if (room.players[i].name === playerName) return room
  }

  var newPlayer = {
    id: genId(),
    name: playerName,
    avatarUrl: avatarUrl || '',
    score: 0
  }

  // 找到茶水玩家的位置，插入到它前面
  var teaIndex = -1
  for (var i = 0; i < room.players.length; i++) {
    if (room.players[i].name === '茶水') {
      teaIndex = i
      break
    }
  }

  if (teaIndex >= 0) {
    room.players.splice(teaIndex, 0, newPlayer)
  } else {
    room.players.push(newPlayer)
  }

  room.updatedAt = Date.now()
  return saveRoom(room)
}

function syncRoomOwnerProfile(roomId, profile) {
  var room = getRoomById(roomId)
  if (!room || room.status !== 'playing' || !room.players || room.players.length === 0 || !profile) return room

  var owner = room.players[0]
  var changed = false

  if (profile.nickname && owner.name !== profile.nickname) {
    owner.name = profile.nickname
    changed = true
  }

  if (typeof profile.avatarUrl === 'string' && owner.avatarUrl !== profile.avatarUrl) {
    owner.avatarUrl = profile.avatarUrl
    changed = true
  }

  if (changed) {
    room.updatedAt = Date.now()
    return saveRoom(room)
  }

  return room
}

function addRoomRound(roomId, scores, note, amount) {
  var room = getRoomById(roomId)
  if (!room || room.status !== 'playing' || !scores) return null
  const ids = Object.keys(scores)
  if (!ids.length || ids.some(id => !room.players.some(p => p.id === id))) return null
  if (ids.some(id => !Number.isFinite(scores[id]) || scoreUnits(scores[id]) / 100 !== scores[id])) return null
  if (ids.reduce((total, id) => total + scoreUnits(scores[id]), 0) !== 0) return null
  if (amount != null && (!Number.isFinite(amount) || amount < 0 || scoreUnits(amount) / 100 !== amount)) return null

  var round = {
    id: genId(),
    scores: scores,
    note: note || '',
    amount: amount || 0,
    createdAt: Date.now()
  }
  room.rounds.push(round)

  for (var i = 0; i < room.players.length; i++) {
    var pid = room.players[i].id
    if (scores[pid] !== undefined) {
      room.players[i].score = addScores(room.players[i].score, scores[pid])
    }
  }

  room.updatedAt = Date.now()
  saveRoom(room)
  return round
}

function deleteRoomRound(roomId, roundId) {
  var room = getRoomById(roomId)
  if (!room || room.status !== 'playing') return null

  var round = null
  for (var i = 0; i < room.rounds.length; i++) {
    if (room.rounds[i].id === roundId) {
      round = room.rounds[i]
      break
    }
  }

  if (round) {
    for (var i = 0; i < room.players.length; i++) {
      var pid = room.players[i].id
      if (round.scores[pid] !== undefined) {
        room.players[i].score = addScores(room.players[i].score, -round.scores[pid])
      }
    }
    room.rounds = room.rounds.filter(function (r) { return r.id !== roundId })
  }

  room.updatedAt = Date.now()
  saveRoom(room)
  return room
}

function finishRoom(roomId) {
  var room = getRoomById(roomId)
  if (!room || room.status !== 'playing') return room

  room.status = room.rounds.length ? 'finished' : 'closed'
  room.finishedAt = Date.now()
  room.updatedAt = Date.now()
  archiveRoom(room)
  return room
}

function archiveRoom(room) {
  // 先保存完整历史，再更改本地房间状态。中途失败后可从进行中列表重试。
  if (room.status === 'finished' && countedGame(room)) saveFinishedGame(room)
  saveRoom(room)
}

function saveFinishedGame(room) {
  if (room.status !== 'finished' || !countedGame(room)) return null
  var game = {
    id: room.id,
    typeName: room.name || '房间',
    players: room.players.map(function (p) {
      return { id: p.id, name: p.name, openid: p.openid || '' }
    }),
    rounds: room.rounds,
    baseScore: 1,
    location: '',
    note: '',
    status: 'finished',
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    finishedAt: room.finishedAt
  }
  return saveGame(game)
}

function clearPlayingRoomsByPlayer(playerName) {
  var rooms = getRooms()
  var kept = []
  var removed = []

  for (var i = 0; i < rooms.length; i++) {
    var room = rooms[i]
    var shouldRemove = room.status === 'playing' && (room.players || []).some(function (player) {
      return player.name === playerName
    })

    if (shouldRemove) {
      wx.removeStorageSync(roomStorageKey(room.id))
      removed.push(room)
    } else {
      kept.push(room)
    }
  }

  wx.setStorageSync(KEYS.ROOMS, kept)
  return removed
}

// 检查并自动结算超过12小时未更新的房间
function checkAutoFinishRooms() {
  var rooms = getRooms()
  var autoFinished = []
  var now = Date.now()
  var timeout = 12 * 60 * 60 * 1000 // 12小时

  for (var i = 0; i < rooms.length; i++) {
    // 云端房间由云端决定何时结算，不能按某台设备的缓存时间结束。
    if (rooms[i].revision || (rooms[i].players || []).some(player => player.openid)) continue
    if (rooms[i].status === 'playing') {
      var lastUpdate = rooms[i].updatedAt || rooms[i].createdAt
      if (now - lastUpdate > timeout) {
        var finished = finishRoom(rooms[i].id)
        if (finished && finished.status === 'finished') {
          autoFinished.push(finished)
        }
      }
    }
  }

  return autoFinished
}

module.exports = {
  init,
  genId,
  formatDate,
  getGames,
  getGameById,
  saveGame,
  isTea,
  bestPlayer,
  deleteGame,
  calcGameScores,
  getUserProfile,
  saveUserProfile,
  getUserStats,
  getRooms,
  getRoomById,
  saveRoom,
  createRoom,
  addPlayerToRoom,
  syncRoomOwnerProfile,
  addRoomRound,
  deleteRoomRound,
  finishRoom,
  archiveRoom,
  saveFinishedGame,
  clearPlayingRoomsByPlayer,
  checkAutoFinishRooms
}
