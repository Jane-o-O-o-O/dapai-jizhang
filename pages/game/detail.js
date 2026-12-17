const storage = require('../../utils/storage')

Page({
  data: {
    theme: 'light',
    gameId: '',
    game: {},
    rankings: [],
    timeText: ''
  },

  onLoad(options) {
    if (options.id) {
      this.setData({ gameId: options.id })
    }
  },

  onShow() {
    var theme = wx.getStorageSync('poker_theme') || 'light'
    this.setData({ theme: theme })
    this.setNavBar(theme)
    this.loadGame()
  },

  onUnload() {
    this.unloaded = true
    clearTimeout(this.backTimer)
  },

  setNavBar: function (theme) {
    if (theme === 'dark') {
      wx.setNavigationBarColor({
        frontColor: '#ffffff',
        backgroundColor: '#0a0a0a'
      })
    } else {
      wx.setNavigationBarColor({
        frontColor: '#000000',
        backgroundColor: '#f5f0e8'
      })
    }
  },

  loadGame() {
    const game = storage.getGameById(this.data.gameId)
    if (!game) {
      wx.showToast({ title: '牌局不存在', icon: 'none' })
      this.backTimer = setTimeout(() => wx.navigateBack(), 1500)
      return
    }

    const scores = storage.calcGameScores(game)
    const tea = (game.players || []).find(storage.isTea)
    const rankings = (game.players || []).filter(player => !storage.isTea(player)).map(p => ({
      ...p,
      total: scores[p.id] ? scores[p.id].total : 0
    })).sort((a, b) => b.total - a.total)

    const rounds = (game.rounds || []).map(round => {
      // 旧记录的自动备注可能仍是改名前的昵称。保留手写备注。
      if (!round.note || !round.note.includes(' -> ')) return round
      const ids = Object.keys(round.scores || {})
      const from = scores[ids.find(id => round.scores[id] < 0)]
      const to = scores[ids.find(id => round.scores[id] > 0)]
      if (ids.length !== 2 || !from || !to) return round
      return { ...round, note: from.name + ' -> ' + to.name }
    })
    this.setData({
      game: { ...game, rounds },
      rankings,
      teaScore: tea && scores[tea.id] ? scores[tea.id].total : 0,
      timeText: storage.formatDate(game.createdAt, 'YYYY-MM-DD HH:mm')
    })
  },

  async onDelete() {
    if (this.deleting || this.backTimer || !this.data.game.id) return
    this.deleting = true
    try {
      const result = await wx.showModal({
        title: '删除牌局',
        content: '确定删除本机上的这条牌局记录吗？'
      })
      if (!result.confirm || this.unloaded) return
      storage.deleteGame(this.data.gameId)
      wx.showToast({ title: '已删除', icon: 'success' })
      this.backTimer = setTimeout(() => wx.navigateBack(), 1000)
    } catch (err) {
      wx.showToast({ title: '删除失败，请重试', icon: 'none' })
    } finally {
      this.deleting = false
    }
  }
})
