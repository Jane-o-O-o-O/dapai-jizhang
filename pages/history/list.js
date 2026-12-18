const storage = require('../../utils/storage')
const api = require('../../utils/api')
const roomEntry = require('../../utils/room-entry')
const interaction = require('../../utils/interaction')

Page({
  data: {
    theme: 'light',
    visibleGames: [],
    filteredCount: -1,
    pageSize: 20,
    keyword: '',
    selectedDate: '',
    currentFilter: 'all',
    filters: [
      { label: '全部', value: 'all' },
      { label: '本周', value: 'week' },
      { label: '本月', value: 'month' }
    ]
  },

  onShow() {
    var theme = wx.getStorageSync('poker_theme') || 'light'
    this.setData({ theme: theme })
    this.setNavBar(theme)
    this.loadGames()
  },

  onUnload() {
    this.unloaded = true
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

  loadGames() {
    const games = storage.getGames()
    this._allGames = games
    this.applyFilter()
  },

  onSearchInput(e) {
    this.setData({ keyword: e.detail.value })
    this.applyFilter()
  },

  onSearch(event) {
    this.setData({ keyword: interaction.submittedValue(event, this.data.keyword) })
    wx.hideKeyboard()
    this.applyFilter()
  },

  onClearSearch() {
    this.setData({ keyword: '' })
    this.applyFilter()
  },

  onDateChange(e) {
    this.setData({ selectedDate: e.detail.value })
    this.applyFilter()
  },

  onClearDate() {
    this.setData({ selectedDate: '' })
    this.applyFilter()
  },

  onFilter(e) {
    this.setData({ currentFilter: e.currentTarget.dataset.value })
    this.applyFilter()
  },

  applyFilter() {
    let games = [...(this._allGames || [])]
    const { keyword, selectedDate, currentFilter } = this.data

    // 关键词搜索
    const kw = keyword.trim().toLowerCase()
    if (kw) {
      games = games.filter(g => {
        if (g.typeName && g.typeName.toLowerCase().includes(kw)) return true
        if (g.location && g.location.toLowerCase().includes(kw)) return true
        if (g.note && g.note.toLowerCase().includes(kw)) return true
        if ((g.players || []).some(p => p.name && p.name.toLowerCase().includes(kw))) return true
        return false
      })
    }

    // 日期筛选
    if (selectedDate) {
      games = games.filter(g => storage.formatDate(g.createdAt, 'YYYY-MM-DD') === selectedDate)
    }

    if (currentFilter !== 'all') {
      const now = Date.now()
      const first = new Date(now)
      first.setHours(0, 0, 0, 0)
      if (currentFilter === 'week') {
        first.setDate(first.getDate() - (first.getDay() + 6) % 7)
      } else {
        first.setDate(1)
      }
      games = games.filter(g => g.createdAt >= first.getTime() && g.createdAt <= now)
    }

    this._filteredGames = games
    this.setData({
      filteredCount: games.length,
      visibleGames: games.slice(0, this.data.pageSize)
    })
  },

  onReachBottom() {
    const games = this._filteredGames || []
    const nextCount = this.data.visibleGames.length + this.data.pageSize
    if (this.data.visibleGames.length >= games.length) return

    this.setData({
      visibleGames: games.slice(0, nextCount)
    })
  },

  async onCreateRoom() {
    if (this.creating) return
    this.creating = true
    try {
      const room = await interaction.withLoading('创建中', () => api.createRoom())
      if (this.unloaded) return
      try {
        storage.saveRoom(room)
      } catch (err) {
        console.error('cache created room failed', err)
      }
      wx.redirectTo({
        url: roomEntry.createdRoomPath(room.id),
        fail: () => {
          this.creating = false
          wx.showToast({ title: '房间已创建，请从首页进入', icon: 'none' })
        }
      })
    } catch (err) {
      this.creating = false
      if (this.unloaded) return
      if (err.code === 'profile_required') {
        wx.reLaunch({ url: '/pages/index/index?create=1' })
        return
      }
      wx.showToast({ title: api.getErrorMessage(err, '创建失败'), icon: 'none' })
    }
  }
})
