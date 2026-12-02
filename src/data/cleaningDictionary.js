import {
  DOC_KEY_CLEANING_DICTIONARY,
  deleteDocument,
  readDocument,
  writeDocument,
} from './repo.js'

// 清洗字典的本机覆盖：设置页单独导入「产品资料 / 出码率」后写入，读的时候优先于内置字典。
// 放 IndexedDB 而不是 localStorage：字典约 2 MB，localStorage 容量和同步写入都不合适。
export async function readCleaningDictionaryOverride() {
  const document = await readDocument(DOC_KEY_CLEANING_DICTIONARY)
  if (!document) return null
  const productMaster = Array.isArray(document.productMaster) ? document.productMaster : []
  const rates = Array.isArray(document.rates) ? document.rates : []
  if (!productMaster.length && !rates.length) return null
  return {
    productMaster,
    rates,
    updatedAt: document.updatedAt ?? null,
    sourceFiles: Array.isArray(document.sourceFiles) ? document.sourceFiles : [],
  }
}

export async function writeCleaningDictionaryOverride({ productMaster, rates, sourceFiles = [] }) {
  const payload = {
    productMaster: Array.isArray(productMaster) ? productMaster : [],
    rates: Array.isArray(rates) ? rates : [],
    sourceFiles: Array.isArray(sourceFiles) ? sourceFiles : [],
    updatedAt: new Date().toISOString(),
  }
  await writeDocument(DOC_KEY_CLEANING_DICTIONARY, payload)
  return payload
}

export async function clearCleaningDictionaryOverride() {
  await deleteDocument(DOC_KEY_CLEANING_DICTIONARY)
}
