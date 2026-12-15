import type { ParsedNFe } from './types'

export function cleanDigits(value: string): string {
  return value.replace(/\D/g, '')
}

export function extractAccessKey(raw: string): string | null {
  const decoded = decodeURIComponentSafely(raw).trim().toUpperCase()

  // QR Code da NFS-e Nacional: prioriza a chave informada no parâmetro "chave".
  try {
    const url = new URL(decoded)
    const queryKey = url.searchParams.get('chave')?.replace(/\s+/g, '')
    if (queryKey && /^\d{50}$/.test(queryKey)) return queryKey
  } catch {
    // O conteúdo pode ser a própria chave, e não uma URL.
  }

  // NFS-e Nacional: chave pública composta por exatamente 50 dígitos numéricos.
  const nfseMatch = decoded.match(/\d{50}/)
  if (nfseMatch?.[0]) return nfseMatch[0]

  // Identificador interno do XML: prefixo "NFS" seguido da chave pública.
  const internalNfseMatch = decoded.match(/NFS(\d{50})/)
  if (internalNfseMatch?.[1]) return internalNfseMatch[1]

  // NF-e/NFC-e e outros documentos com chave de 44 dígitos.
  const nfeMatch = decoded.match(/\d{44}/)
  return nfeMatch?.[0] ?? (cleanDigits(decoded).length === 44 ? cleanDigits(decoded) : null)
}

function decodeURIComponentSafely(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function validateNFeKey(chave: string): { valid: boolean; reason?: string } {
  if (!/^\d{44}$/.test(chave)) {
    return { valid: false, reason: 'A chave deve conter exatamente 44 dígitos.' }
  }

  // A estrutura de chave de 44 dígitos é compartilhada por diferentes documentos
  // fiscais eletrônicos. Não restringir o modelo a 55 (NF-e); validar o DV.
  const model = chave.slice(20, 22)
  if (!/^\d{2}$/.test(model)) {
    return { valid: false, reason: 'Código de modelo fiscal inválido na chave.' }
  }

  const body = chave.slice(0, 43)
  const expected = modulo11(body)
  const actual = Number(chave[43])

  if (expected !== actual) {
    return { valid: false, reason: `Dígito verificador inválido. Esperado ${expected}, recebido ${actual}.` }
  }

  return { valid: true }
}

function validateNFSeKey(chave: string): { valid: boolean; reason?: string } {
  if (!/^[0-9A-Z]{50}$/.test(chave)) {
    return { valid: false, reason: 'A chave da NFS-e deve conter 50 posições alfanuméricas.' }
  }

  // A chave pública nacional da NFS-e possui 50 dígitos numéricos.
  if (!/^\d{50}$/.test(chave)) {
    return { valid: false, reason: 'Formato da chave da NFS-e inválido: são esperados 50 dígitos.' }
  }

  return { valid: true }
}

function modulo11(body: string): number {
  let weight = 2
  let sum = 0

  for (let i = body.length - 1; i >= 0; i -= 1) {
    const value = Number(body[i])
    if (Number.isNaN(value)) return -1
    sum += value * weight
    weight = weight === 9 ? 2 : weight + 1
  }

  const remainder = sum % 11
  return remainder === 0 || remainder === 1 ? 0 : 11 - remainder
}

export function parseNFe(raw: string): ParsedNFe | null {
  const chave = extractAccessKey(raw)
  if (!chave) return null

  if (chave.length === 50) {
    const validation = validateNFSeKey(chave)
    if (!validation.valid) return null

    const tipoInscricao = chave[8]
    const inscricao = cleanDigits(chave.slice(9, 23))
    const numero = chave.slice(23, 36).replace(/^0+/, '') || '0'

    return {
      numeroNF: numero,
      cnpjEmitente: tipoInscricao === '1' ? inscricao.slice(-11) : inscricao,
      chaveAcesso: chave,
    }
  }

  const validation = validateNFeKey(chave)
  if (!validation.valid) return null

  const cnpj = cleanDigits(chave.slice(6, 20))
  const numero = chave.slice(25, 34).replace(/^0+/, '') || '0'

  return {
    numeroNF: numero,
    cnpjEmitente: cnpj,
    chaveAcesso: chave,
  }
}

export function explainNFeError(raw: string): string {
  const chave = extractAccessKey(raw)
  if (!chave) return 'Não foi encontrada uma chave fiscal de 44 dígitos ou uma chave de NFS-e de 50 posições.'

  const validation = chave.length === 50
    ? validateNFSeKey(chave)
    : validateNFeKey(chave)

  return validation.valid ? 'Chave válida.' : validation.reason ?? 'Chave inválida.'
}
