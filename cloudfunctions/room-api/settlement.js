// 最多 2^18 个状态。先抵消等额的两人组，限制只作用于剩余非零座位。
const EXACT_LIMIT = 18

function settlementOrder(seats) {
  const paired = []
  const waiting = new Map()
  for (const seat of seats) {
    const opposite = waiting.get(-seat.units)
    if (opposite && opposite.length) {
      paired.push(opposite.pop(), seat)
    } else {
      if (!waiting.has(seat.units)) waiting.set(seat.units, [])
      waiting.get(seat.units).push(seat)
    }
  }

  const remaining = Array.from(waiting.values()).flat()
  remaining.sort((a, b) => Math.abs(b.units) - Math.abs(a.units))
  if (remaining.length > EXACT_LIMIT) return paired.concat(remaining)

  // k 个独立零和组最少需要 n-k 笔。对每个座位子集，寻找零和前缀最多的排列。
  const size = 1 << remaining.length
  const sums = new Float64Array(size)
  const groups = new Uint8Array(size)
  const last = new Uint8Array(size)
  for (let mask = 1; mask < size; mask++) {
    const firstBit = mask & -mask
    const firstIndex = 31 - Math.clz32(firstBit)
    sums[mask] = sums[mask ^ firstBit] + remaining[firstIndex].units
    let best = -1
    for (let bits = mask; bits; bits &= bits - 1) {
      const bit = bits & -bits
      const count = groups[mask ^ bit]
      if (count > best) {
        best = count
        last[mask] = 31 - Math.clz32(bit)
      }
    }
    groups[mask] = best + (sums[mask] === 0 ? 1 : 0)
  }

  // 逆序还原时各组仍然连续，组内按两侧余额依次抵消。
  for (let mask = size - 1; mask; mask ^= 1 << last[mask]) {
    paired.push(remaining[last[mask]])
  }
  return paired
}

function computeSettlement(players = []) {
  const names = new Map()
  for (const player of players) names.set(player.name, (names.get(player.name) || 0) + 1)

  const seats = []
  let positive = 0
  let negative = 0
  players.forEach((player, index) => {
    const units = Math.round(player.score * 100)
    if (!Number.isSafeInteger(units)) throw new Error('room_unbalanced')
    if (!units) return
    if (units > 0) positive += units
    else negative -= units
    const name = names.get(player.name) > 1 ? player.name + '（' + (index + 1) + '号）' : player.name
    seats.push({ id: player.id, name, units })
  })
  if (positive !== negative || !Number.isSafeInteger(positive)) throw new Error('room_unbalanced')

  const ordered = settlementOrder(seats)
  const debtors = ordered.filter(seat => seat.units < 0)
  const creditors = ordered.filter(seat => seat.units > 0)
  const list = []
  let next = 0
  for (const debtor of debtors) {
    while (debtor.units < 0) {
      const creditor = creditors[next]
      const amount = Math.min(-debtor.units, creditor.units)
      list.push({
        fromId: debtor.id,
        toId: creditor.id,
        from: debtor.name,
        to: creditor.name,
        amount: amount / 100
      })
      debtor.units += amount
      creditor.units -= amount
      if (creditor.units === 0) next++
    }
  }
  return list
}

module.exports = { computeSettlement }
