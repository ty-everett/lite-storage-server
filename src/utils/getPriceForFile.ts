import axios from 'axios'

const { PRICE_PER_GB_MO, MIN_HOSTING_MINUTES } = process.env
const minimum = Math.max(1, Number(MIN_HOSTING_MINUTES) || 1)

// Do not charge for objects that cannot pass the signed PUT parser.
export function validSize (size: number): boolean {
  return Number.isSafeInteger(size) && size > 0 && size <= 2 * 1024 ** 3
}

export function validMinutes (minutes: number, min = minimum): boolean {
  return Number.isSafeInteger(minutes) && minutes >= min && minutes <= 69000000
}

// Coalesce concurrent estimates and bound external provider work. Preserve the
// service's existing fallback exchange rate during a temporary provider outage.
let cachedRate: Promise<number> | undefined
let refreshAt = 0
function rate () {
  if (!cachedRate || Date.now() >= refreshAt) {
    refreshAt = Date.now() + 30000
    cachedRate = axios.get('https://api.whatsonchain.com/v1/bsv/main/exchangerate', {
      timeout: 5000, maxRedirects: 0, maxContentLength: 16384
    }).then(({ data }) => {
      const value = Number(data?.rate)
      if (!Number.isFinite(value) || value <= 0) throw new Error('Invalid rate')
      return value
    }).catch(() => {
      console.warn('Exchange rate unavailable, using fallback rate of 30')
      return 30
    })
  }
  return cachedRate
}

export default async function getPriceForFile (
  { retentionPeriod, fileSize }: { retentionPeriod: number, fileSize: number }
): Promise<number> {
  const pricePerGBMonth = Number(PRICE_PER_GB_MO)
  if (!Number.isFinite(pricePerGBMonth) || pricePerGBMonth < 0 ||
      !Number.isSafeInteger(fileSize) || fileSize <= 0 || !validMinutes(retentionPeriod, 1)) {
    throw new Error('Invalid storage price inputs')
  }
  const usdPrice = (fileSize / 1000000000) * (retentionPeriod / (60 * 24 * 30)) * pricePerGBMonth
  const satPrice = Math.max(10, Math.floor(usdPrice * (1 / ((await rate()) / 100000000))))
  if (!Number.isSafeInteger(satPrice)) throw new Error('Invalid storage price')
  return satPrice
}
