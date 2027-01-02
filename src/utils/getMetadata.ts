import { getWallet } from './walletSingleton'
import { PushDrop, Transaction, Utils } from '@bsv/sdk'

// Select one owned, unexpired advertisement. For renewals fetch and decode
// its proof before taking payment. Never apply pagination a second time to a
// narrower query after charging the uploader.
export async function getMetadata (
  uhrpUrl: string, uploaderIdentityKey: string, limit = 200, offset = 0, forRenewal = false
) {
  const wallet = await getWallet()
  const tags = [
    `uhrp_url_${Utils.toHex(Utils.toArray(uhrpUrl, 'utf8'))}`,
    `uploader_identity_key_${uploaderIdentityKey}`
  ]
  const { outputs, BEEF } = await wallet.listOutputs({
    basket: 'uhrp advertisements',
    tags,
    tagQueryMode: 'all',
    includeTags: true,
    ...(forRenewal ? { include: 'entire transactions' as const } : {}),
    limit,
    offset
  })

  let latest
  for (const out of outputs) {
    if (!tags.every(tag => out.tags?.includes(tag))) continue
    const value = (prefix: string) => out.tags?.find(t => t.startsWith(prefix))?.slice(prefix.length)
    const id = value('object_identifier_')
    const expiryTime = Number(value('expiry_time_'))
    const name = value('name_')
    const size = value('size_')
    const contentType = value('content_type_')
    if (!id || !name || !size || !contentType || !Number.isSafeInteger(expiryTime) ||
        expiryTime * 1000 <= Date.now() || (latest && expiryTime <= latest.expiryTime)) continue

    const objectIdentifier = Utils.toUTF8(Utils.toArray(id, 'hex'))
    if (objectIdentifier) latest = { objectIdentifier, name, size, contentType, expiryTime, out }
  }
  if (!latest) throw new Error('No active advertisement found for this uploader')
  if (!forRenewal) return { ...latest, proof: undefined }
  if (!BEEF) throw new Error('Missing advertisement proof')
  const [txid, index] = latest.out.outpoint.split('.')
  const tx = Transaction.fromBEEF(BEEF, txid)
  const { fields } = PushDrop.decode(tx.outputs[Number(index)].lockingScript)
  if (fields.length < 5) throw new Error('Incomplete advertisement')
  return { ...latest, proof: { BEEF, fields } }
}
