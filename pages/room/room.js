var storage = require('../../utils/storage')
var api = require('../../utils/api')
var roomEntry = require('../../utils/room-entry')
const interaction = require('../../utils/interaction')
const roomWrite = require('../../utils/room-write')

function cacheProfile(profile) {
  try {
    storage.saveUserProfile(profile)
  } catch (err) {
    console.error('cache profile failed', err)
  }
}

function isEnded(room) {
  return room.status === 'finished' || room.status === 'closed'
}

function writeErrorMessage(err, fallback) {
  if (err.transportFailed || err.code === 'internal_error') return fallback
  return api.getErrorMessage(err, fallback)
}

Page({
  data: {
    theme: 'light',
    roomId: '',
    pendingRoomCode: '',
    myPlayerId: '',
    isOwner: false,
    room: { players: [], rounds: [], status: 'playing' },
    teaIndex: -1,
    displayRounds: [],
    showNumpad: false,
    scoringPlayer: {},
    scoreInput: '',
    pendingScore: null,
    keyboardHeight: 0,
    showQR: false,
    qrImageUrl: '',
    qrReady: false,
    showProfileModal: false,
    profileNickname: '',
    profileAvatarUrl: '',
    showSettlement: false,
    closingWithoutHistory: false,
    settlementList: []
  },

  onLoad: function (options) {
    var theme = wx.getStorageSync('poker_theme') || 'light'
    var entry = roomEntry.getEntryFromOptions(options)
    this.showCodeOnEntry = options && options.created === '1'
    this.setData({ theme: theme, roomId: entry.roomId, pendingRoomCode: entry.roomCode || '' })
    this.setNavBar(theme)
  },

  onShow: function () {
    this.roomVisible = true
    interaction.listenForEscape(this)
    if (!this.data.showProfileModal && this.data.room.status === 'playing') this.enterRoom()
  },

  onHide: function () {
    this.roomVisible = false
    interaction.stopListening(this)
    this.stopRoomSync()
  },

  onUnload: function () {
    this.onHide()
    clearTimeout(this.submitTimer)
    clearTimeout(this.backTimer)
    this.unloaded = true
  },

  onKeyboardHeightChange: interaction.onKeyboardHeightChange,

  onEscape() {
    if (this.data.showNumpad) this.onCloseNumpad()
    else if (this.data.showQR) this.onCloseQR()
    else if (this.data.showSettlement) this.onCloseSettlement()
    else if (this.data.showProfileModal) this.onLeaveRoom()
  },

  stopTap() {},

  async enterRoom() {
    if (this.entering || this.unloaded || this.leaving) return
    this.entering = true
    const created = this.showCodeOnEntry && api.takeCreatedRoom(this.data.roomId)
    const needsEntry = !created || !created.profile
    if (needsEntry) wx.showLoading({ title: '进入中', mask: true })
    try {
      if (!this.data.roomId) {
        const room = await api.getRoomByCode(this.data.pendingRoomCode)
        if (this.unloaded) return
        this.setData({ roomId: room.id, pendingRoomCode: '' })
      }

      // 扫码、分享、房间码和重进都由云函数确认微信身份和座位。
      const result = needsEntry ? await api.addPlayer(this.data.roomId) : created
      if (this.unloaded) return
      const profile = result.profile || await api.getMyProfile()
      if (!profile || !profile.openid || result.player.openid !== profile.openid) {
        throw new Error('openid_required')
      }
      this.openid = profile.openid
      cacheProfile(profile)
      this.setData({ showProfileModal: false, keyboardHeight: 0 })
      this.applyRemoteRoom(result.room)
      if (created) this.setData({ qrImageUrl: created.qrImageUrl })
      else this.prepareRoomCode(result.room)
      if (this.showCodeOnEntry && this.data.isOwner) this.onShowQR()
      this.showCodeOnEntry = false
      if (this.roomVisible) this.startRoomSync()
    } catch (err) {
      if (this.unloaded) return
      if (err.code === 'room_finished' || err.code === 'room_closed') {
        try {
          const profile = await api.getMyProfile()
          const room = await api.getRoom(this.data.roomId)
          if (this.unloaded) return
          if (isEnded(room) && profile && profile.openid && room.players.some(p => p.openid === profile.openid)) {
            this.openid = profile.openid
            this.setData({ showProfileModal: false, keyboardHeight: 0 })
            this.applyRemoteRoom(room)
            return
          }
        } catch (readError) {
          if (this.unloaded) return
          if (readError.code !== 'player_not_found') err = readError
        }
      }
      if (err.code === 'profile_required') {
        this.nicknameDraft = undefined
        const profile = err.response.profile || {}
        this.setData({
          showProfileModal: true,
          profileNickname: profile.nickname || '',
          profileAvatarUrl: profile.avatarUrl || ''
        })
        return
      }
      const canRetry = !['room_finished', 'room_closed', 'room_not_found', 'room_code_required', 'room_code_conflict'].includes(err.code)
      wx.showModal({
        title: '进入房间失败',
        content: api.getErrorMessage(err, '请检查网络后重试'),
        showCancel: canRetry,
        cancelText: '返回',
        confirmText: canRetry ? '重试' : '返回首页',
        success: res => {
          if (res.confirm && canRetry) this.enterRoom()
          else this.onLeaveRoom()
        }
      })
    } finally {
      if (needsEntry) wx.hideLoading()
      this.entering = false
      if (this.restoredOutcome && !this.unloaded) {
        this.notifyScoreOutcome(this.restoredOutcome)
        this.restoredOutcome = null
      }
    }
  },

  onLeaveRoom: function () {
    if (this.leaving || this.savingProfile || this.unloaded) return
    this.leaving = true
    clearTimeout(this.submitTimer)
    clearTimeout(this.backTimer)
    wx.reLaunch({ url: '/pages/index/index', fail: () => { this.leaving = false } })
  },

  setNavBar: function (theme) {
    if (theme === 'dark') {
      wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#0a0a0a' })
    } else {
      wx.setNavigationBarColor({ frontColor: '#000000', backgroundColor: '#f5f0e8' })
    }
  },


  startRoomSync: function () {
    if (!this.data.roomId || this.data.room.status !== 'playing') return
    this.stopRoomSync()

    if (!this.startRoomWatch()) {
      this.startRoomPolling()
    }
  },

  stopRoomSync: function () {
    this.syncVersion = (this.syncVersion || 0) + 1
    clearTimeout(this.watchTimeout)
    if (this.roomWatcher) {
      try {
        this.roomWatcher.close()
      } catch (err) {
        console.error('close room watcher failed', err)
      }
      this.roomWatcher = null
    }

    this.stopRoomPolling()
  },

  stopRoomPolling() {
    clearInterval(this.roomPollTimer)
    this.roomPollTimer = null
    this.pollRequest = null
  },

  startRoomWatch: function () {
    var that = this
    const version = this.syncVersion
    if (!wx.cloud || !wx.cloud.database) return false

    try {
      var db = wx.cloud.database()
      this.watchTimeout = setTimeout(() => this.startRoomPolling(), 5000)
      this.roomWatcher = db.collection('poker_rooms').doc(this.data.roomId).watch({
        onChange: function (snapshot) {
          if (!that.roomVisible || version !== that.syncVersion) return
          clearTimeout(that.watchTimeout)
          var room = that.getRoomFromSnapshot(snapshot)
          if (!room) return that.startRoomPolling()
          that.stopRoomPolling()
          that.applyRemoteRoom(room)
        },
        onError: function (err) {
          if (version !== that.syncVersion) return
          clearTimeout(that.watchTimeout)
          console.error('room watch failed', err)
          if (!that.roomPollTimer) that.startRoomPolling()
        }
      })
      return true
    } catch (err) {
      clearTimeout(this.watchTimeout)
      console.error('start room watch failed', err)
      this.roomWatcher = null
      return false
    }
  },

  startRoomPolling: function () {
    var that = this
    if (!this.roomVisible || this.roomPollTimer || this.data.room.status !== 'playing') return

    this.roomPollTimer = setInterval(function () {
      that.pollRoom()
    }, 2000)
  },

  async pollRoom() {
    if (this.pollRequest || !this.data.roomId || !this.roomVisible) return
    const request = api.getRoom(this.data.roomId)
    this.pollRequest = request
    try {
      const room = await request
      if (this.pollRequest === request) this.applyRemoteRoom(room)
    } catch (err) {
      console.error('poll room failed', err)
    } finally {
      if (this.pollRequest === request) this.pollRequest = null
    }
  },

  getRoomFromSnapshot: function (snapshot) {
    var docs = (snapshot && snapshot.docs) || []
    var doc = docs[0] || (snapshot && (snapshot.doc || snapshot.data))
    if (!doc) return null

    var room = Object.assign({}, doc)
    room.id = room.id || room._id || this.data.roomId
    delete room._id
    delete room._openid
    return room
  },

  applyRemoteRoom: function (room) {
    if (this.unloaded || !room || room.id !== this.data.roomId) return
    const current = this.data.room
    if (current.id === room.id) {
      if (current.revision && (room.revision || 0) <= current.revision) return
      if (!current.revision && !room.revision && room.updatedAt < current.updatedAt) return
    }

    const players = room.players.map(player => ({
      ...player,
      initial: Array.from(player.name || '')[0] || '?'
    }))
    const mine = players.find(player => player.openid && player.openid === this.openid)
    const myPlayerId = mine ? mine.id : ''
    const ownerId = room.ownerId || (players[0] && players[0].id)
    const viewRoom = { ...room, players }
    const patch = {
      myPlayerId,
      isOwner: !!myPlayerId && myPlayerId === ownerId,
      room: viewRoom,
      teaIndex: players.findIndex(storage.isTea),
      displayRounds: this.buildDisplayRounds(viewRoom, myPlayerId)
    }
    if (myPlayerId && myPlayerId !== this.data.myPlayerId) {
      this.pendingScore = roomWrite.read(room.id, myPlayerId)
    }
    if (this.pendingScore) {
      const state = roomWrite.outcome(room, this.pendingScore)
      if (state === 'pending') {
        if (!this.writingRoom) patch.pendingScore = this.pendingScore
      } else {
        roomWrite.clear(this.pendingScore)
        this.pendingScore = null
        patch.pendingScore = null
        patch.showNumpad = false
        patch.keyboardHeight = 0
        if (this.entering) this.restoredOutcome = state
        else if (!this.writingRoom) this.notifyScoreOutcome(state)
      }
    }
    if (this.data.showNumpad) {
      const target = players.find(player => player.id === this.data.scoringPlayer.id)
      if (target && mine && target.id !== myPlayerId) patch.scoringPlayer = target
      else patch.showNumpad = false
    }
    if (this.data.showSettlement && room.revision > this.settlementRevision && room.status === 'playing') {
      patch.showSettlement = false
      wx.showToast({ title: '房间已更新，请重新结算', icon: 'none' })
    }
    if (isEnded(room)) {
      this.stopRoomSync()
      patch.showNumpad = false
      patch.showSettlement = false
      patch.showQR = false
    }
    if (this.data.showNumpad && patch.showNumpad === false) wx.hideKeyboard()
    this.setData(patch)
    try {
      if (mine && room.status === 'finished') storage.archiveRoom(room)
      else storage.saveRoom(room)
    } catch (err) {
      console.error('cache room failed', err)
      wx.showToast({ title: '本机存储不足，房间已同步到云端', icon: 'none' })
    }
  },

  onChooseProfileAvatar: function (e) {
    if (e.detail.avatarUrl && this.data.showProfileModal && !this.savingProfile && !this.unloaded) {
      this.setData({ profileAvatarUrl: e.detail.avatarUrl })
    }
  },

  onAvatarError: interaction.onAvatarError,

  onRemoveProfileAvatar: function () {
    this.setData({ profileAvatarUrl: '' })
  },

  onNicknameInput: interaction.onNicknameInput,

  onSaveTap() {
    interaction.submitOnTap(this, this.onSaveInvitedProfile, this.data.profileNickname)
  },

  async onSaveInvitedProfile(e) {
    clearTimeout(this.submitTimer)
    if (this.savingProfile || this.entering || !this.data.showProfileModal || this.leaving) return
    const nickname = interaction.submittedValue(e, '', 'nickname').trim()
    const avatarUrl = this.data.profileAvatarUrl
    if (!nickname) {
      wx.showToast({ title: '请输入昵称', icon: 'none' })
      return
    }

    this.setData({ profileNickname: nickname })
    this.savingProfile = true
    wx.hideKeyboard()
    let saved
    try {
      saved = await interaction.withLoading('保存中', () => api.saveMyProfile({ nickname, avatarUrl }))
      if (this.unloaded) return
      cacheProfile(saved)
      this.setData({ profileAvatarUrl: saved.avatarUrl, showProfileModal: false, keyboardHeight: 0 })
    } catch (err) {
      wx.showToast({ title: api.getErrorMessage(err, '保存失败，请重试'), icon: 'none' })
      return
    } finally {
      this.savingProfile = false
    }
    if (!this.unloaded) await this.enterRoom()
    if (saved.syncPending && this.data.room.id && !this.unloaded) {
      wx.showToast({ title: '资料已保存，其他房间同步中', icon: 'none' })
    }
  },

  buildDisplayRounds: function (room, myPlayerId) {
    var players = room.players || []
    var playersById = {}
    for (var i = 0; i < players.length; i++) {
      playersById[players[i].id] = players[i]
    }

    var roundGroups = {}
    var sourceRounds = room.rounds || []
    var periodStartTime = 0
    var periodIndex = -1
    var periodDuration = 2 * 60 * 1000

    for (var g = 0; g < sourceRounds.length; g++) {
      var createdAt = sourceRounds[g].createdAt || 0
      if (periodIndex < 0 || createdAt - periodStartTime >= periodDuration) {
        periodIndex++
        periodStartTime = createdAt
      }
      roundGroups[sourceRounds[g].id] = periodIndex
    }

    var rounds = sourceRounds.slice().reverse()
    var displayRounds = []
    for (var j = 0; j < rounds.length; j++) {
      var round = rounds[j]
      var scores = round.scores || {}
      var sourceId = ''
      var targetId = ''
      var amount = Math.abs(round.amount || 0)

      for (var pid in scores) {
        if (scores[pid] < 0) sourceId = pid
        if (scores[pid] > 0) {
          targetId = pid
          if (!amount) amount = Math.abs(scores[pid])
        }
      }

      var source = playersById[sourceId] || { name: '未知', avatarUrl: '' }
      var target = playersById[targetId] || { name: '未知', avatarUrl: '' }
      var sourceName = source.name || '未知'
      var nextRound = rounds[j + 1]
      var periodGroup = roundGroups[round.id]

      displayRounds.push({
        id: round.id,
        hasPeriodGap: !!nextRound && periodGroup !== roundGroups[nextRound.id],
        isMine: sourceId === myPlayerId,
        actorName: sourceName,
        actorAvatarUrl: source.avatarUrl || '',
        actorInitial: source.initial || sourceName.charAt(0),
        targetName: target.name || '未知',
        amount: amount,
        timeText: storage.formatDate(round.createdAt, 'YYYY-MM-DD HH:mm:ss')
      })
    }

    return displayRounds
  },

  onPlayerAvatarError: function (e) {
    const index = e.currentTarget.dataset.index
    const player = this.data.room.players[index]
    if (player && player.id === e.currentTarget.dataset.id) {
      this.setData({ ['room.players[' + index + '].avatarUrl']: '' })
    }
  },

  onScoringAvatarError: function () {
    this.setData({ 'scoringPlayer.avatarUrl': '' })
  },

  // ========== 头像点击 → 转分 ==========

  notifyScoreOutcome(state) {
    const messages = {
      saved: '上一笔已记入',
      revoked: '这笔旧记录已失效',
      ended: '房间已结束，这笔未记入',
      missing: '玩家已离开，这笔未记入'
    }
    wx.showToast({ title: messages[state], icon: 'none' })
  },

  async refreshAfterWrite() {
    try {
      const latest = await api.getRoom(this.data.roomId)
      this.applyRemoteRoom(latest)
    } catch (err) {
      console.error('check room write failed', err)
    }
  },

  onOpenPendingScore() {
    const score = this.pendingScore
    if (!score || this.writingRoom || this.data.showNumpad) return
    const target = this.data.room.players.find(p => p.id === score.targetId)
    if (!target) return
    this.setData({
      showNumpad: true,
      scoringPlayer: target,
      scoreInput: String(score.amount),
      keyboardHeight: 0
    })
  },

  onTapPlayer(e) {
    const { room, myPlayerId, showNumpad, showSettlement, showQR } = this.data
    if (this.writingRoom || showNumpad || showSettlement || showQR || !myPlayerId || room.status !== 'playing') return
    const player = room.players.find(item => item.id === e.currentTarget.dataset.id)
    if (!player || player.id === myPlayerId) return

    if (this.pendingScore) return this.onOpenPendingScore()
    this.setData({ showNumpad: true, scoringPlayer: player, scoreInput: '', keyboardHeight: 0 })
  },

  onCloseNumpad() {
    if (this.writingRoom) return
    wx.hideKeyboard()
    this.setData({ showNumpad: false, keyboardHeight: 0 })
  },

  onScoreInput(e) {
    this.setData({ scoreInput: e.detail.value })
  },

  async onConfirmScore(event) {
    const { room, myPlayerId, scoringPlayer, scoreInput, showNumpad } = this.data
    if (!showNumpad || this.writingRoom || room.status !== 'playing') return
    const input = this.pendingScore ? String(this.pendingScore.amount) : interaction.submittedValue(event, scoreInput).trim()
    if (!/^(?:\d{1,6}(?:\.\d{1,2})?|\.\d{1,2})$/.test(input) || Number(input) === 0) {
      wx.showToast({ title: api.getErrorMessage({ code: 'amount_invalid' }), icon: 'none' })
      return
    }

    const targetId = scoringPlayer.id
    if (!myPlayerId || myPlayerId === targetId || !room.players.some(p => p.id === targetId)) {
      wx.showToast({ title: '请重新选择玩家', icon: 'none' })
      return
    }
    const amount = Number(input)
    const score = this.pendingScore || {
      roomId: room.id, sourceId: myPlayerId, targetId, amount,
      targetName: scoringPlayer.name, requestId: storage.genId()
    }
    if (score.sourceId !== myPlayerId || score.targetId !== targetId) return
    // 发送前保留原请求，回包丢失、关闭弹窗或重进房间后均可核对。
    this.pendingScore = score
    roomWrite.remember(score)
    this.writingRoom = true
    this.setData({ scoreInput: input })
    wx.hideKeyboard()
    try {
      const updated = await interaction.withLoading('保存中', () =>
        api.addRound(room.id, myPlayerId, targetId, amount, score.requestId))
      if (this.unloaded) return
      this.applyRemoteRoom(updated)
      if (this.pendingScore) throw new Error('score_unconfirmed')
      const state = roomWrite.outcome(this.data.room, score)
      if (state !== 'saved') this.notifyScoreOutcome(state)
    } catch (err) {
      if (this.unloaded) return
      if (roomWrite.outcome(this.data.room, score) === 'pending') await this.refreshAfterWrite()
      if (this.unloaded) return
      const state = roomWrite.outcome(this.data.room, score)
      if (state !== 'pending') {
        this.notifyScoreOutcome(state)
        return
      }
      const rejected = ['request_invalid', 'amount_invalid', 'invalid_source', 'player_not_found', 'round_not_found',
        'room_not_found', 'room_finished', 'room_closed', 'client_outdated']
      if (rejected.includes(err.code)) {
        roomWrite.clear(score)
        this.pendingScore = null
        this.setData({ pendingScore: null, showNumpad: false })
        wx.showToast({ title: api.getErrorMessage(err, '未记入'), icon: 'none' })
        return
      }
      this.setData({ pendingScore: score, keyboardHeight: 0 })
      wx.showToast({ title: '记分待确认，请按原单重试', icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  },

  // ========== 房间号 ==========

  prepareRoomCode(room) {
    if (this.data.room.status !== 'playing' || this.data.qrImageUrl || this.qrRequest) return
    if (room.qrFileID && room.qrFileID !== this.failedQRFile) {
      this.setData({ qrImageUrl: room.qrFileID })
    } else {
      this.loadOfficialQRCode()
    }
  },

  async loadOfficialQRCode() {
    const roomId = this.data.roomId
    if (!roomId || this.qrRequest || this.data.room.status !== 'playing') return
    this.qrRequest = true
    try {
      const result = await api.getRoomQRCode(roomId)
      if (this.unloaded || roomId !== this.data.roomId || this.data.room.status !== 'playing') return
      const url = result.tempFileURL || result.fileID
      if (!url || url === this.failedQRFile) throw new Error('room_qr_failed')
      this.setData({ qrImageUrl: url })
    } catch (err) {
      this.onQRCodeUnavailable()
    } finally {
      this.qrRequest = false
    }
  },

  onQRCodeLoaded(e) {
    if (this.unloaded || this.data.room.status !== 'playing' || e.currentTarget.dataset.src !== this.data.qrImageUrl) return
    const showQR = this.data.showQR || (this.waitingForQR && !this.data.showNumpad && !this.data.showSettlement)
    this.waitingForQR = false
    this.setData({ qrReady: true, showQR: !!showQR })
  },

  onQRCodeError(e) {
    const src = e.currentTarget.dataset.src
    if (this.unloaded || src !== this.data.qrImageUrl) return
    this.waitingForQR = this.waitingForQR || this.data.showQR
    this.setData({ qrImageUrl: '', qrReady: false, showQR: false })
    // 本机临时文件或云文件失效时，重新取微信小程序码的临时链接。
    if (src && !src.startsWith('https://') && src !== this.failedQRFile) {
      this.failedQRFile = src
      this.loadOfficialQRCode()
    } else {
      this.onQRCodeUnavailable()
    }
  },

  onQRCodeUnavailable() {
    if (this.unloaded || !this.waitingForQR || this.data.room.status !== 'playing') return
    this.waitingForQR = false
    wx.showToast({ title: '小程序码加载失败，请重试', icon: 'none' })
  },

  onShowQR: function () {
    if (this.data.showQR || this.data.room.status !== 'playing' || this.writingRoom) return
    if (this.data.qrReady) {
      this.setData({ showQR: true })
    } else {
      this.waitingForQR = true
      if (!this.data.qrImageUrl) this.loadOfficialQRCode()
    }
  },

  onCloseQR: function () {
    this.waitingForQR = false
    this.setData({ showQR: false })
  },

  onCopyRoomName: function () {
    wx.setClipboardData({
      data: this.data.room.name,
      success: function () { wx.showToast({ title: '已复制房间号', icon: 'success' }) }
    })
  },

  onShareAppMessage: function () {
    var room = this.data.room || {}
    var roomId = this.data.roomId || room.id || ''
    var roomName = room.name || ''

    return {
      title: roomName ? '加入房间 ' + roomName : '加入房间',
      path: '/pages/room/room?id=' + encodeURIComponent(roomId)
    }
  },

  // ========== 结算 ==========

  async onSettlement() {
    const { room, showSettlement } = this.data
    if (this.writingRoom || showSettlement || room.status !== 'playing') return
    if (this.pendingScore) return this.onOpenPendingScore()
    this.writingRoom = true
    try {
      const snapshot = await interaction.withLoading('结算中', () => api.getSettlementPreview(room.id))
      if (this.unloaded || this.data.room.status !== 'playing') return
      const revision = snapshot.revision
      if (!Number.isInteger(revision) || revision < this.data.room.revision) {
        wx.showToast({ title: '房间已更新，请重新结算', icon: 'none' })
        return
      }
      if (!Array.isArray(snapshot.settlementList)) throw new Error('invalid_settlement')
      const closingWithoutHistory = snapshot.empty === true || snapshot.solo === true
      this.settlementRevision = revision
      const settlementList = Array.from(snapshot.settlementList, (entry, index) => ({
        id: index, from: entry.from, to: entry.to, amount: entry.amount,
        fromId: entry.fromId, toId: entry.toId
      }))
      this.setData({ settlementList, showSettlement: true, closingWithoutHistory })
    } catch (err) {
      if (this.unloaded) return
      if (err.code === 'room_finished' || err.code === 'room_closed') await this.refreshAfterWrite()
      if (!isEnded(this.data.room)) wx.showToast({ title: api.getErrorMessage(err, '结算失败'), icon: 'none' })
    } finally {
      this.writingRoom = false
    }
  },

  onCloseSettlement() {
    if (!this.writingRoom) this.setData({ showSettlement: false })
  },

  async onConfirmEndRoom() {
    if (this.writingRoom || !this.data.isOwner || !this.data.showSettlement || this.data.room.status !== 'playing') return
    this.writingRoom = true
    try {
      const closingWithoutHistory = this.data.closingWithoutHistory
      if (!closingWithoutHistory) {
        const answer = await wx.showModal({ title: '结束房间', content: '确定结束当前房间？' })
        if (!answer.confirm || this.unloaded || !this.data.showSettlement) return
      }
      const result = await interaction.withLoading(closingWithoutHistory ? '关闭中' : '结束中', () =>
        api.finishRoom(this.data.roomId, this.settlementRevision))
      if (this.unloaded) return
      if (!result.room || !isEnded(result.room)) throw new Error('finish_unconfirmed')
      this.applyRemoteRoom(result.room)
    } catch (err) {
      if (this.unloaded) return
      if (!isEnded(this.data.room)) await this.refreshAfterWrite()
      if (this.unloaded) return
      if (!isEnded(this.data.room)) {
        if (err.code === 'room_changed') this.setData({ showSettlement: false })
        const title = writeErrorMessage(err, '结果待确认，请重新核对')
        wx.showToast({ title, icon: 'none' })
        return
      }
    } finally {
      this.writingRoom = false
    }
    wx.showToast({ title: this.data.room.status === 'closed' ? '房间已关闭' : '已结束', icon: 'success' })
    this.backTimer = setTimeout(() => this.onLeaveRoom(), 1500)
  }
})
