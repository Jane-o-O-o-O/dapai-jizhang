const storage = require('../../utils/storage')

Component({
  properties: {
    game: {
      type: Object,
      value: {}
    },
    theme: {
      type: String,
      value: 'light'
    }
  },

  data: {
    timeText: '',
    topPlayer: null
  },

  observers: {
    'game'() {
      this.updateDisplay()
    }
  },

  methods: {
    updateDisplay() {
      const game = this.data.game
      const timeText = game && game.createdAt ? storage.formatDate(game.createdAt, 'YYYY-MM-DD') : ''
      const winner = game && game.status === 'finished' ? storage.bestPlayer(game) : null
      const topPlayer = winner && winner.total > 0 ? { name: winner.name, score: winner.total } : null
      this.setData({ timeText, topPlayer })
    },

    onTap() {
      const game = this.data.game
      if (!game || !game.id || this.opening) return
      this.opening = true
      wx.navigateTo({
        url: '/pages/game/detail?id=' + encodeURIComponent(game.id),
        complete: () => { this.opening = false }
      })
    }
  }
})
