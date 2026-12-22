import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Session } from '@supabase/supabase-js'
import Scanner from './Scanner'
import { explainNFeError, parseNFe } from './nfe'
import { loadNotes, saveNotes } from './storage'
import type { NotaFiscal } from './types'
import {
  deleteCloudNote,
  fetchCloudNotes,
  fetchSuppliers,
  findSupplierByCnpj,
  getSession,
  mergeLocalNotesIntoCloud,
  signOut,
  subscribeToAuthChanges,
  subscribeToCloudChanges,
  updateCloudNote,
  updateCloudNotesDataEnvio,
  upsertCloudNote,
  upsertSupplier,
  deleteSupplier,
} from './cloud'
import { isSupabaseConfigured, turnstileSiteKey } from './supabase'
import Turnstile from './Turnstile'
import { signInUsername } from './auth'
import {
  createManagedUser,
  deleteManagedUser,
  fetchManagedUsers,
  resetManagedUserPassword,
  updateManagedUsername,
  type ManagedUser,
} from './adminUsers'

type SyncStatus = 'local' | 'connecting' | 'online' | 'offline'

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function makeStoredZip(files: Array<{ name: string; content: string }>): Blob {
  const encoder = new TextEncoder()
  const entries: Array<{ name: Uint8Array; data: Uint8Array; crc: number; offset: number }> = []
  const chunks: Uint8Array[] = []
  let offset = 0
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (data: Uint8Array): number => {
    let crc = 0xffffffff
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
    return (crc ^ 0xffffffff) >>> 0
  }
  const write16 = (view: DataView, at: number, value: number) => view.setUint16(at, value, true)
  const write32 = (view: DataView, at: number, value: number) => view.setUint32(at, value >>> 0, true)
  for (const file of files) {
    const name = encoder.encode(file.name)
    const data = encoder.encode(file.content)
    const crc = crc32(data)
    const local = new Uint8Array(30 + name.length)
    const localView = new DataView(local.buffer)
    write32(localView, 0, 0x04034b50); write16(localView, 4, 20); write16(localView, 6, 0x0800)
    write16(localView, 8, 0); write16(localView, 10, 0); write16(localView, 12, 0)
    write32(localView, 14, crc); write32(localView, 18, data.length); write32(localView, 22, data.length)
    write16(localView, 26, name.length); write16(localView, 28, 0); local.set(name, 30)
    entries.push({ name, data, crc, offset })
    chunks.push(local, data)
    offset += local.length + data.length
  }
  const centralStart = offset
  for (const entry of entries) {
    const central = new Uint8Array(46 + entry.name.length)
    const view = new DataView(central.buffer)
    write32(view, 0, 0x02014b50); write16(view, 4, 20); write16(view, 6, 20); write16(view, 8, 0x0800)
    write16(view, 10, 0); write16(view, 12, 0); write16(view, 14, 0); write32(view, 16, entry.crc)
    write32(view, 20, entry.data.length); write32(view, 24, entry.data.length); write16(view, 28, entry.name.length)
    write16(view, 30, 0); write16(view, 32, 0); write16(view, 34, 0); write16(view, 36, 0)
    write32(view, 38, 0); write32(view, 42, entry.offset); central.set(entry.name, 46)
    chunks.push(central); offset += central.length
  }
  const centralSize = offset - centralStart
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  write32(endView, 0, 0x06054b50); write16(endView, 4, 0); write16(endView, 6, 0)
  write16(endView, 8, entries.length); write16(endView, 10, entries.length)
  write32(endView, 12, centralSize); write32(endView, 16, centralStart); write16(endView, 20, 0)
  chunks.push(end)
  const parts: BlobPart[] = chunks.map((chunk) => chunk.slice().buffer as ArrayBuffer)
  return new Blob(parts, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}

function exportNotesToXlsx(notes: NotaFiscal[]): void {
  if (!notes.length) return
  const headers = ['Número da NF', 'CNPJ do emitente', 'Razão social do emitente', 'Valor total (R$)', 'Chave de acesso', 'Data de cadastro', 'Data de envio', 'Natureza da operação']
  const cell = (value: string | number, row: number, col: number): string => {
    const ref = String.fromCharCode(65 + col) + row
    if (typeof value === 'number' && Number.isFinite(value)) return '<c r="' + ref + '" t="n"><v>' + value + '</v></c>'
    return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(String(value)) + '</t></is></c>'
  }
  const rows: Array<Array<string | number>> = [headers, ...notes.map((note) => [
    note.numeroNF, note.cnpjEmitente, note.fornecedor, note.valor == null ? '' : note.valor, note.chaveAcesso,
    note.dataCadastro ? new Date(note.dataCadastro).toLocaleDateString('pt-BR') : '',
    note.dataEnvio ? new Date(note.dataEnvio + 'T12:00:00').toLocaleDateString('pt-BR') : '',
    note.naturezaOperacao,
  ])]
  const sheetRows = rows.map((row, rowIndex) => '<row r="' + (rowIndex + 1) + '">' + row.map((value, colIndex) => cell(value, rowIndex + 1, colIndex)).join('') + '</row>').join('')
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + sheetRows + '</sheetData><autoFilter ref="A1:H' + rows.length + '"/></worksheet>'
  const files = [
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
    { name: '_rels/.rels', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Notas fiscais" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: sheet },
  ]
  const blob = makeStoredZip(files)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'notas-fiscais-selecionadas-' + new Date().toISOString().slice(0, 10) + '.xlsx'
  document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url)
}
export default function App() {
  const [notes, setNotes] = useState<NotaFiscal[]>(() => loadNotes())
  const [entryModal, setEntryModal] = useState<'scanner' | 'key' | 'xml' | null>(null)
  const [activePage, setActivePage] = useState<'main' | 'dashboard' | 'suppliers' | 'users'>('main')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [manualValue, setManualValue] = useState('')
  const [manualNoteOpen, setManualNoteOpen] = useState(false)
  const [xmlDragActive, setXmlDragActive] = useState(false)
  const [manualNoteNumber, setManualNoteNumber] = useState('')
  const [manualNoteCnpj, setManualNoteCnpj] = useState('')
  const [manualNoteSupplier, setManualNoteSupplier] = useState('')
  const [manualNoteValue, setManualNoteValue] = useState('')
  const [manualNoteSaving, setManualNoteSaving] = useState(false)
  const [toast, setToast] = useState<{ type: 'success' | 'warning' | 'error'; text: string } | null>(null)
  const [search, setSearch] = useState('')
  const [session, setSession] = useState<Session | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(isSupabaseConfigured ? 'connecting' : 'local')
  const [supplierMap, setSupplierMap] = useState<Record<string, string>>({})
  const [supplierRecords, setSupplierRecords] = useState<Array<{ id: string; cnpj: string; nome: string }>>([])
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set())
  const [selectionMenuOpen, setSelectionMenuOpen] = useState(false)
  const lastSelectedNoteId = useRef<string | null>(null)
  const [bulkSendDate, setBulkSendDate] = useState('')
  const [recentNoteId, setRecentNoteId] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [notesPage, setNotesPage] = useState(1)
  const [notesPageSize, setNotesPageSize] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem('nf-scanner-notes-page-size'))
      return [20, 40, 80, 100, 200].includes(saved) ? saved : 40
    } catch {
      return 40
    }
  })

  useEffect(() => {
    try {
      window.localStorage.setItem('nf-scanner-notes-page-size', String(notesPageSize))
    } catch {
      // A preferência continua funcionando durante a sessão, mesmo se o armazenamento estiver indisponível.
    }
  }, [notesPageSize])
  const selectionMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!selectionMenuOpen) return
    const close = (event: MouseEvent) => { if (selectionMenuRef.current && !selectionMenuRef.current.contains(event.target as Node)) setSelectionMenuOpen(false) }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [selectionMenuOpen])

  useEffect(() => {
    if (!isSupabaseConfigured) {
      setAuthLoading(false)
      return
    }

    let active = true

    void getSession()
      .then((currentSession) => {
        if (active) setSession(currentSession)
      })
      .catch(() => {
        if (active) setSession(null)
      })
      .finally(() => {
        if (active) setAuthLoading(false)
      })

    const unsubscribe = subscribeToAuthChanges((nextSession) => {
      setSession(nextSession)
      if (!nextSession) {
        setNotes(loadNotes())
        setSupplierMap({})
        setSupplierRecords([])
        setSyncStatus('local')
      }
    })

    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    if (!session || !isSupabaseConfigured) return

    let cancelled = false
    let unsubscribe: () => void = () => undefined
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let refreshInFlight = false
    let refreshQueued = false
    let refreshDebounce: ReturnType<typeof setTimeout> | null = null

    const refreshFromCloud = async () => {
      if (refreshInFlight) {
        refreshQueued = true
        return
      }
      refreshInFlight = true

      try {
        const [cloudNotes, suppliers] = await Promise.all([
          fetchCloudNotes(),
          fetchSuppliers(),
        ])

        if (cancelled) return

        const pendingLocal = loadNotes().filter((note) => note.syncPending)
        const cloudKeys = new Set(cloudNotes.map((note) => note.chaveAcesso))
        const mergedNotes = [
          ...pendingLocal.filter((note) => !cloudKeys.has(note.chaveAcesso)),
          ...cloudNotes,
        ]

        setNotes(mergedNotes)
        setSupplierMap(toSupplierMap(suppliers))
        setSupplierRecords(suppliers)
        setSyncStatus('online')
      } catch {
        if (!cancelled) setSyncStatus('offline')
      } finally {
        refreshInFlight = false
        if (refreshQueued && !cancelled) {
          refreshQueued = false
          void refreshFromCloud()
        }
      }
    }

    const requestRefresh = () => {
      if (refreshDebounce) clearTimeout(refreshDebounce)
      refreshDebounce = setTimeout(() => void refreshFromCloud(), 250)
    }

    const refreshHandler = () => requestRefresh()
    const visibilityHandler = () => {
      if (document.visibilityState === 'visible') requestRefresh()
    }

    const hydrate = async () => {
      setSyncStatus('connecting')

      try {
        const localNotes = loadNotes()
        await mergeLocalNotesIntoCloud(localNotes)

        if (cancelled) return

        saveNotes(localNotes.map((note) =>
          note.syncPending ? { ...note, syncPending: false } : note,
        ))

        // Start Realtime before the initial cloud fetch so changes during hydration are not missed.
        unsubscribe = subscribeToCloudChanges(
          session.user.id,
          requestRefresh,
          (status) => {
            if (cancelled) return
            if (status === 'SUBSCRIBED') {
              setSyncStatus('online')
              requestRefresh()
            } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
              setSyncStatus('offline')
            }
          },
        )

        await refreshFromCloud()

        if (cancelled) return

        window.addEventListener('nf-scanner-refresh', refreshHandler)
        window.addEventListener('focus', refreshHandler)
        document.addEventListener('visibilitychange', visibilityHandler)

        // Safety fallback: if Realtime disconnects or a change event is missed,
        // other devices are still reflected without manual refresh.
        pollTimer = setInterval(() => {
          if (document.visibilityState === 'visible') void refreshFromCloud()
        }, 15000)

        const previousUnsubscribe = unsubscribe
        unsubscribe = () => {
          previousUnsubscribe()
          window.removeEventListener('nf-scanner-refresh', refreshHandler)
          window.removeEventListener('focus', refreshHandler)
          document.removeEventListener('visibilitychange', visibilityHandler)
          if (pollTimer) clearInterval(pollTimer)
          if (refreshDebounce) clearTimeout(refreshDebounce)
        }
      } catch {
        if (!cancelled) {
          setSyncStatus('offline')
          setToast({
            type: 'warning',
            text: 'Não foi possível sincronizar agora. Os registros continuam neste aparelho.',
          })
        }
      }
    }

    void hydrate()

    return () => {
      cancelled = true
      unsubscribe()
      if (pollTimer) clearInterval(pollTimer)
      if (refreshDebounce) clearTimeout(refreshDebounce)
    }
  }, [session?.user.id])

  useEffect(() => {
    saveNotes(notes)
  }, [notes])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), 3000)
    return () => window.clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (!session || !isSupabaseConfigured) return

    const missingSuppliers = notes.filter((note) => {
      if (note.fornecedor.trim()) return false
      return Boolean(supplierMap[note.cnpjEmitente])
    })

    if (!missingSuppliers.length) return

    let cancelled = false

    const fillMissingSuppliers = async () => {
      const updates = missingSuppliers.map((note) => ({
        ...note,
        fornecedor: supplierMap[note.cnpjEmitente].trim(),
        syncPending: true,
      }))

      setNotes((current) =>
        current.map((note) => {
          const update = updates.find((item) => item.id === note.id)
          return update ? update : note
        }),
      )

      for (const note of updates) {
        try {
          await updateCloudNote(note)

          if (cancelled) return

          setNotes((current) =>
            current.map((item) =>
              item.id === note.id
                ? { ...item, syncPending: false }
                : item,
            ),
          )
        } catch {
          // Mantém syncPending=true para a sincronização automática tentar novamente.
        }
      }
    }

    void fillMissingSuppliers()

    return () => {
      cancelled = true
    }
  }, [notes, session?.user.id, supplierMap])

  async function importNFeXml(file: File): Promise<void> {
    if (!file.name.toLowerCase().endsWith('.xml')) {
      setToast({ type: 'error', text: 'Selecione um arquivo XML de NF-e ou NFS-e.' })
      return
    }

    try {
      const xmlText = await file.text()
      const xmlDoc = new DOMParser().parseFromString(xmlText, 'application/xml')
      if (xmlDoc.querySelector('parsererror')) {
        setToast({ type: 'error', text: 'O arquivo XML está inválido ou corrompido.' })
        return
      }

      const elements = Array.from(xmlDoc.getElementsByTagName('*'))
      const findElement = (parent: Element | Document, localName: string): Element | undefined =>
        Array.from(parent.getElementsByTagName('*')).find((item) => item.localName === localName)
      const getText = (parent: Element | Document, localName: string): string =>
        findElement(parent, localName)?.textContent?.trim() || ''

      // NFS-e do Padrão Nacional: a chave fica no Id de infNFSe, após o prefixo "NFS".
      const infNFSe = elements.find((element) => element.localName === 'infNFSe')
      if (infNFSe) {
        const key = (infNFSe.getAttribute('Id') || '').replace(/^NFS/i, '').toUpperCase()
        if (!/^\d{23}[0-9A-Z]{27}$/.test(key)) {
          setToast({ type: 'error', text: 'O XML foi identificado como NFS-e, mas não contém uma chave alfanumérica de 50 posições válida no Id de infNFSe.' })
          return
        }

        const emit = findElement(infNFSe, 'emit')
        const values = findElement(infNFSe, 'valores')
        const number = getText(infNFSe, 'nNFSe')
        const cnpj = getText(emit || infNFSe, 'CNPJ').replace(/\D/g, '')
        const company = getText(emit || infNFSe, 'xNome')
        const amountText = getText(values || infNFSe, 'vLiq') || getText(values || infNFSe, 'vTotNF')
        const amount = amountText ? Number(amountText.replace(',', '.')) : null
        const issueDate = getText(infNFSe, 'dhProc') || getText(infNFSe, 'dhEmi')

        if (!number || cnpj.length !== 14 || !company) {
          setToast({ type: 'error', text: 'Não foi possível identificar número, CNPJ e razão social do prestador no XML da NFS-e.' })
          return
        }

        await addNoteFromRaw(key, {
          numeroNF: number,
          cnpjEmitente: cnpj,
          fornecedor: company,
          valor: amount !== null && Number.isFinite(amount) ? amount : null,
          naturezaOperacao: 'Serviço',
          dataEmissao: issueDate,
        })
        return
      }

      // NF-e de produtos: mantém a extração original.
      const infNFe = elements.find((element) => element.localName === 'infNFe')
      const keyFromId = infNFe?.getAttribute('Id')?.replace(/^NFe/i, '') || ''
      const keyFromProtocol = getText(xmlDoc, 'chNFe')
      const key = keyFromProtocol || keyFromId
      if (!/^\d{44}$/.test(key)) {
        setToast({ type: 'error', text: 'Não foi encontrada uma chave válida de NF-e (44 dígitos) ou NFS-e (50 dígitos) no XML.' })
        return
      }

      const ide = findElement(xmlDoc, 'ide')
      const emit = findElement(xmlDoc, 'emit')
      const total = findElement(xmlDoc, 'ICMSTot')
      const number = getText(ide || xmlDoc, 'nNF')
      const cnpj = getText(emit || xmlDoc, 'CNPJ').replace(/\D/g, '')
      const company = getText(emit || xmlDoc, 'xNome')
      const amountText = getText(total || xmlDoc, 'vNF')
      const amount = amountText ? Number(amountText.replace(',', '.')) : null
      const nature = getText(ide || xmlDoc, 'natOp')
      const issueDate = getText(ide || xmlDoc, 'dhEmi') || getText(ide || xmlDoc, 'dEmi')

      await addNoteFromRaw(key, {
        numeroNF: number,
        cnpjEmitente: cnpj,
        fornecedor: company,
        valor: amount !== null && Number.isFinite(amount) ? amount : null,
        naturezaOperacao: nature,
        dataEmissao: issueDate,
      })
    } catch {
      setToast({ type: 'error', text: 'Não foi possível ler o arquivo XML.' })
    }
  }
  const addNoteFromRaw = useCallback(async (raw: string, xmlData?: { numeroNF?: string; cnpjEmitente?: string; fornecedor?: string; valor?: number | null; naturezaOperacao?: string; dataEmissao?: string }) => {
    const parsed = parseNFe(raw)

    if (!parsed) {
      setToast({ type: 'error', text: explainNFeError(raw) })
      return
    }

    if (notes.some((note) => note.chaveAcesso === parsed.chaveAcesso)) {
      setToast({ type: 'warning', text: `NF ${parsed.numeroNF} já está cadastrada.` })
      return
    }

    let fornecedor = xmlData?.fornecedor?.trim() || supplierMap[parsed.cnpjEmitente] || ''

    if (!fornecedor && session && isSupabaseConfigured) {
      try {
        const knownSupplier = await findSupplierByCnpj(parsed.cnpjEmitente)
        if (knownSupplier) {
          fornecedor = knownSupplier.nome
          setSupplierMap((current) => ({
            ...current,
            [parsed.cnpjEmitente]: knownSupplier.nome,
          }))
        }
      } catch {
        // A consulta de fornecedor é opcional; a leitura continua normalmente.
      }
    }

    const note: NotaFiscal = {
      ...parsed,
      id: crypto.randomUUID(),
      fornecedor,
      valor: xmlData?.valor ?? null,
      dataCadastro: new Date().toISOString(),
      dataEnvio: null,
      naturezaOperacao: xmlData?.naturezaOperacao?.trim() || 'Venda',
      syncPending: true,
    }

    setNotes((current) => [note, ...current])
    setRecentNoteId(note.id)
    window.setTimeout(() => {
      setRecentNoteId((current) => current === note.id ? null : current)
    }, 4500)

    if (session && isSupabaseConfigured) {
      try {
        await upsertCloudNote(note)
        setNotes((current) =>
          current.map((item) =>
            item.id === note.id ? { ...item, syncPending: false } : item,
          ),
        )
        setSyncStatus('online')
      } catch {
        setSyncStatus('offline')
        setToast({
          type: 'warning',
          text: `NF ${parsed.numeroNF} salva neste aparelho, mas não foi sincronizada ainda.`,
        })
      }
    }

    if (fornecedor) {
      setToast({ type: 'success', text: `NF ${parsed.numeroNF} adicionada.` })
    } else {
      setToast({ type: 'success', text: `NF ${parsed.numeroNF} adicionada. Cadastre o fornecedor nesta linha.` })
    }

    setManualValue('')
    // Mantém o comportamento de feedback após o cadastro; os popups de entrada
    // controlam seu próprio fechamento no componente que os abriu.

    if ('vibrate' in navigator) navigator.vibrate?.(70)
    playBeep()
  }, [notes, session, supplierMap])

  async function lookupManualSupplier(cnpjValue: string): Promise<void> {
    const cnpj = cnpjValue.replace(/\D/g, '')
    if (cnpj.length !== 14) return

    const localName = supplierMap[cnpj]
    if (localName) {
      setManualNoteSupplier(localName)
      return
    }

    if (!session || !isSupabaseConfigured) return
    try {
      const supplier = await findSupplierByCnpj(cnpj)
      if (supplier) setManualNoteSupplier(supplier.nome)
    } catch {
      // O usuário pode preencher a razão social manualmente se a consulta falhar.
    }
  }

  function handleManualNoteEnter(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.form?.requestSubmit()
  }

  async function addManualNote(): Promise<void> {
    if (manualNoteSaving) return

    const numeroNF = manualNoteNumber.trim()
    const cnpj = manualNoteCnpj.replace(/\D/g, '')
    const fornecedor = manualNoteSupplier.trim()
    const valor = parseMoney(manualNoteValue)

    if (!numeroNF || cnpj.length !== 14 || !fornecedor || valor == null || valor < 0) {
      setToast({ type: 'error', text: 'Preencha número, CNPJ válido, razão social e valor da nota.' })
      return
    }

    if (notes.some((note) => note.chaveAcesso === 'Não aplicável' && note.numeroNF === numeroNF && note.cnpjEmitente === cnpj)) {
      setToast({ type: 'warning', text: 'Já existe uma nota manual com esse número e CNPJ.' })
      return
    }

    const note: NotaFiscal = {
      id: crypto.randomUUID(),
      numeroNF,
      cnpjEmitente: cnpj,
      fornecedor,
      valor,
      chaveAcesso: 'Não aplicável',
      dataCadastro: new Date().toISOString(),
      dataEnvio: null,
      naturezaOperacao: 'Venda',
      syncPending: true,
    }

    setManualNoteSaving(true)
    setNotes((current) => [note, ...current])
    setRecentNoteId(note.id)
    setManualNoteOpen(false)
    setManualNoteNumber('')
    setManualNoteCnpj('')
    setManualNoteSupplier('')
    setManualNoteValue('')

    let syncFailed = false
    if (session && isSupabaseConfigured) {
      try {
        await upsertCloudNote(note)
        setNotes((current) => current.map((item) => item.id === note.id ? { ...item, syncPending: false } : item))
        setSyncStatus('online')
      } catch {
        syncFailed = true
        setSyncStatus('offline')
      }
    }

    setManualNoteSaving(false)
    setToast(syncFailed
      ? { type: 'warning', text: `Nota ${numeroNF} cadastrada neste aparelho, mas ainda não foi sincronizada.` }
      : { type: 'success', text: `Nota ${numeroNF} cadastrada manualmente.` })
  }

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qKey = q.replace(/\s+/g, '')

    return notes.filter((note) => {
      if (!q) return true

      return (
        note.numeroNF.toLowerCase().includes(q) ||
        note.cnpjEmitente.toLowerCase().includes(q) ||
        note.fornecedor.toLowerCase().includes(q) ||
        String(note.valor ?? '').includes(q) ||
        note.chaveAcesso.toLowerCase().replace(/\s+/g, '').includes(qKey)
      )
    })
  }, [notes, search])

  const notesTotalPages = Math.max(1, Math.ceil(filteredNotes.length / notesPageSize))

  useEffect(() => {
    setNotesPage(1)
  }, [search])

  useEffect(() => {
    if (notesPage > notesTotalPages) {
      setNotesPage(notesTotalPages)
    }
  }, [notesPage, notesTotalPages])

  const paginatedNotes = useMemo(() => {
    const start = (notesPage - 1) * notesPageSize
    return filteredNotes.slice(start, start + notesPageSize)
  }, [filteredNotes, notesPage, notesPageSize])

  function toggleNoteSelection(id: string, shiftKey = false): void {
    setSelectedNoteIds((current) => {
      const next = new Set(current)
      const currentIndex = filteredNotes.findIndex((note) => note.id === id)
      const anchorIndex = lastSelectedNoteId.current
        ? filteredNotes.findIndex((note) => note.id === lastSelectedNoteId.current)
        : -1

      if (shiftKey && anchorIndex >= 0 && currentIndex >= 0) {
        const start = Math.min(anchorIndex, currentIndex)
        const end = Math.max(anchorIndex, currentIndex)
        for (let index = start; index <= end; index += 1) {
          next.add(filteredNotes[index].id)
        }
      } else if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }

      lastSelectedNoteId.current = id
      return next
    })
  }

  function handleRefresh(): void {
    if (refreshing) return
    setRefreshing(true)
    window.dispatchEvent(new Event('nf-scanner-refresh'))
    window.setTimeout(() => setRefreshing(false), 850)
  }

  async function deleteSingleNote(note: NotaFiscal): Promise<void> {
    const confirmed = window.confirm('Excluir a NF ' + note.numeroNF + ' de ' + (note.fornecedor || note.cnpjEmitente) + '? Esta ação não pode ser desfeita.')
    if (!confirmed) return
    try {
      const cnpj = note.cnpjEmitente.replace(/\D/g, '')
      const nome = note.fornecedor.trim()
      if (session && isSupabaseConfigured) {
        if (nome && cnpj.length === 14) await upsertSupplier(cnpj, nome)
        await deleteCloudNote(note.id)
        const suppliers = await fetchSuppliers()
        setSupplierRecords(suppliers)
        setSupplierMap(toSupplierMap(suppliers))
      }
      setNotes((current) => current.filter((item) => item.id !== note.id))
      setSelectedNoteIds((current) => { const next = new Set(current); next.delete(note.id); return next })
      setToast({ type: 'success', text: 'NF ' + note.numeroNF + ' excluída.' })
    } catch {
      setSyncStatus('offline')
      setToast({ type: 'error', text: 'Não foi possível excluir esta NF.' })
    }
  }
  async function deleteSelectedNotes(): Promise<void> {
    const ids = [...selectedNoteIds]
    if (!ids.length) return
    const confirmed = window.confirm(`Excluir ${ids.length} NF${ids.length === 1 ? '' : 's'} selecionada${ids.length === 1 ? '' : 's'}? Esta ação não pode ser desfeita.`)
    if (!confirmed) return

    try {
      const selectedNotes = notes.filter((note) => selectedNoteIds.has(note.id))
      if (session && isSupabaseConfigured) {
        // Persiste os fornecedores antes de excluir notas, mantendo a base independente das NFs.
        for (const note of selectedNotes) {
          const cnpj = note.cnpjEmitente.replace(/\D/g, '')
          const nome = note.fornecedor.trim()
          if (nome && cnpj.length === 14) {
            await upsertSupplier(cnpj, nome)
          }
        }
        await Promise.all(ids.map((id) => deleteCloudNote(id)))
        const suppliers = await fetchSuppliers()
        setSupplierRecords(suppliers)
        setSupplierMap(toSupplierMap(suppliers))
      }
      setNotes((current) => current.filter((note) => !selectedNoteIds.has(note.id)))
      setSelectedNoteIds(new Set())
      lastSelectedNoteId.current = null
      setToast({ type: 'success', text: ids.length + ' NF' + (ids.length === 1 ? '' : 's') + ' excluída' + (ids.length === 1 ? '' : 's') + '.' })
    } catch {
      setSyncStatus('offline')
      setToast({ type: 'error', text: 'Não foi possível excluir todas as NFs selecionadas.' })
    }
  }

  async function applyBulkSendDate(): Promise<void> {
    if (!bulkSendDate || !selectedNoteIds.size) return

    const ids = [...selectedNoteIds]

    try {
      await updateCloudNotesDataEnvio(ids, bulkSendDate)
      setNotes((current) =>
        current.map((note) =>
          selectedNoteIds.has(note.id)
            ? { ...note, dataEnvio: bulkSendDate }
            : note,
        ),
      )
      setSelectedNoteIds(new Set())
      lastSelectedNoteId.current = null
      setBulkSendDate('')
      setToast({
        type: 'success',
        text: 'Data de envio aplicada a ' + ids.length + ' NF' + (ids.length === 1 ? '' : 's') + '.',
      })
    } catch {
      setToast({
        type: 'error',
        text: 'Não foi possível aplicar a data de envio.',
      })
    }
  }


  async function persistNote(note: NotaFiscal): Promise<void> {
    const pendingNote = { ...note, syncPending: true }
    setNotes((current) => current.map((item) => item.id === note.id ? pendingNote : item))

    if (!session || !isSupabaseConfigured) return

    try {
      if (pendingNote.fornecedor.trim()) {
        await upsertSupplier(pendingNote.cnpjEmitente, pendingNote.fornecedor)
        setSupplierMap((current) => ({
          ...current,
          [pendingNote.cnpjEmitente]: pendingNote.fornecedor.trim(),
        }))
      }

      await updateCloudNote(pendingNote)
      setNotes((current) => current.map((item) =>
        item.id === note.id ? { ...item, syncPending: false } : item,
      ))
      setSyncStatus('online')
    } catch {
      setSyncStatus('offline')
      setToast({
        type: 'warning',
        text: 'A alteração ficou salva neste aparelho, mas não foi sincronizada.',
      })
    }
  }



  async function handleSignOut() {
    try {
      if (session && isSupabaseConfigured) {
        await signOut()
      }
    } catch {
      setToast({ type: 'error', text: 'Não foi possível sair agora.' })
    }
  }

  if (isSupabaseConfigured && authLoading) {
    return (
      <div className="auth-shell">
        <div className="auth-card">
          <div className="brand-mark large">NF</div>
          <h1>NF Scanner</h1>
          <p>Verificando acesso…</p>
        </div>
      </div>
    )
  }

  if (isSupabaseConfigured && !session) {
    return <AuthScreen />
  }

  const syncLabel = {
    local: 'Somente neste aparelho',
    connecting: 'Sincronizando…',
    online: 'Sincronizado',
    offline: 'Sem conexão com a nuvem',
  }[syncStatus]

  const username = String(session?.user.user_metadata?.username ?? 'usuário')
  const isAdmin = session?.user.app_metadata?.role === 'admin'
  const recentNote = recentNoteId ? notes.find((note) => note.id === recentNoteId) ?? null : null

  async function handleSupplierSave(cnpj: string, nome: string): Promise<void> {
    await upsertSupplier(cnpj, nome)
    setSupplierMap((current) => ({ ...current, [cnpj]: nome }))
    setSupplierRecords((current) => {
      const existing = current.find((item) => item.cnpj === cnpj)
      if (existing) {
        return current.map((item) => item.cnpj === cnpj ? { ...item, nome } : item)
      }

      return [...current, { id: crypto.randomUUID(), cnpj, nome }].sort((a, b) => a.nome.localeCompare(b.nome))
    })
    setToast({ type: 'success', text: 'Fornecedor atualizado.' })
  }

  async function handleSupplierDelete(id: string): Promise<void> {
    const supplier = supplierRecords.find((item) => item.id === id)
    if (!supplier) return

    if (!window.confirm(`Remover o fornecedor "${supplier.nome}" da base?`)) return

    await deleteSupplier(id)
    setSupplierRecords((current) => current.filter((item) => item.id !== id))
    setSupplierMap((current) => {
      const next = { ...current }
      delete next[supplier.cnpj]
      return next
    })
    setToast({ type: 'success', text: 'Fornecedor removido da base.' })
  }

  return (
    <div className="app-shell dark-theme">
      <header className="topbar">
        <div className="brand">
          {session && <button className="icon-btn menu-trigger sidebar-trigger" type="button" onClick={() => setSidebarOpen(true)} aria-label="Abrir navegação" title="Menu"><span /><span /><span /></button>}
          <img
            className="brand-logo"
            src={import.meta.env.BASE_URL + 'icons/nf-scanner-icon.svg'}
            alt=""
            aria-hidden="true"
          />
          <div>
            <div className="brand-title">NF Scanner</div>
            <div className="brand-subtitle">Leitura rápida de NF-e</div>
          </div>
          {session && (
            <div className={`sync-badge ${syncStatus}`} title={syncLabel}>
              <span className="sync-dot" />
              <span>{syncLabel}</span>
            </div>
          )}
        </div>
        {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />}
        <aside className={`app-sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="Navegação principal">
          <div className="sidebar-header"><div><strong>NF Scanner</strong><small>Navegação</small></div><button className="icon-btn sidebar-close" type="button" onClick={() => setSidebarOpen(false)}>×</button></div>
          <button className="sidebar-item" onClick={() => { setActivePage('main'); setEntryModal(null); setSidebarOpen(false) }}><span className="sidebar-icon">⌂</span><span><strong>Menu principal</strong><small>Lista e controle das notas</small></span></button>
          <div className="sidebar-section-label">Sistema</div>
          <button className="sidebar-item" onClick={() => { setActivePage('dashboard'); setSidebarOpen(false) }}><span className="sidebar-icon">▥</span><span><strong>Dashboard</strong><small>Resumo de notas</small></span></button>
          <button className="sidebar-item" onClick={() => { setActivePage('suppliers'); setSidebarOpen(false) }}><span className="sidebar-icon">▤</span><span><strong>Fornecedores</strong><small>Cadastro e consulta</small></span></button>
          {isAdmin && <button className="sidebar-item" onClick={() => { setActivePage('users'); setSidebarOpen(false) }}><span className="sidebar-icon">⚙</span><span><strong>Gestão de usuários</strong><small>Configuração de acesso</small></span></button>}
          <div className="sidebar-footer"><div className="sidebar-user"><strong>{username}</strong><small>{isAdmin ? 'Administrador' : 'Usuário'}</small></div><button className="sidebar-signout" onClick={() => { setSidebarOpen(false); void handleSignOut() }}>Sair</button></div>
        </aside>
      </header>

      {activePage === 'main' && <main className="content">
        <section className="hero-grid">
          <div className="scanner-panel">
            <div className="section-heading">
              <div>
                <h1>Escanear NF-e</h1>
                <p>Use a câmera para ler o código de barras ou QR Code.</p>
              </div>
              <div className="camera-actions">
                <button className="btn secondary" type="button" onClick={() => setEntryModal('scanner')}>
                  Abrir câmera
                </button>
                <button className="btn secondary" type="button" onClick={() => setEntryModal('key')}>
                  Digitar chave de acesso
                </button>
                <button
                  className="btn secondary"
                  type="button"
                  onClick={() => {
                    setManualNoteOpen(true)
                  }}
                >
                  Adicionar NF manualmente
                </button>
                <button className="btn secondary xml-import-button" type="button" onClick={() => setEntryModal('xml')}>
                  Importar XML
                </button>
              </div>
            </div>

          </div>
        </section>

        {entryModal && (
          <div className="modal-backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setEntryModal(null)
          }}>
            <div className="user-management manual-note-modal entry-action-modal" role="dialog" aria-modal="true" onMouseDown={(event) => event.stopPropagation()}>
              <div className="user-management-header">
                <div>
                  <h2>{entryModal === 'scanner' ? 'Abrir câmera' : entryModal === 'key' ? 'Digitar chave de acesso' : 'Importar XML'}</h2>
                  <p>{entryModal === 'scanner' ? 'Use a câmera para ler o código de barras ou QR Code da NF-e.' : entryModal === 'key' ? 'Digite ou cole a chave de acesso da NF-e.' : 'Importe o XML da NF-e para cadastrar os dados automaticamente.'}</p>
                </div>
                <button className="icon-btn modal-close" type="button" onClick={() => setEntryModal(null)} aria-label="Fechar">×</button>
              </div>

              {entryModal === 'scanner' && (
                <Scanner enabled={true} onDetected={(raw) => {
                  void addNoteFromRaw(raw)
                }} />
              )}

              {entryModal === 'key' && (
                <div className="manual-box entry-modal-key">
                  <label htmlFor="manual-key-modal">Chave de acesso</label>
                  <div className="manual-row">
                    <input id="manual-key-modal" inputMode="numeric" autoComplete="off" value={manualValue} maxLength={54} onChange={(event) => setManualValue(event.target.value)} placeholder="Digite ou cole a chave de 44 dígitos ou 50 posições" />
                    <button className="btn primary" type="button" onClick={() => {
                      void addNoteFromRaw(manualValue)
                      setEntryModal(null)
                    }}>Adicionar</button>
                  </div>
                  <div className="field-help">Também aceita chave com espaços ou formatação.</div>
                </div>
              )}

              {entryModal === 'xml' && (
                <div className={`xml-dropzone ${xmlDragActive ? 'drag-active' : ''}`} onDragOver={(event) => {
                  event.preventDefault()
                  setXmlDragActive(true)
                }} onDragLeave={(event) => {
                  event.preventDefault()
                  setXmlDragActive(false)
                }} onDrop={(event) => {
                  event.preventDefault()
                  setXmlDragActive(false)
                  const file = event.dataTransfer.files?.[0]
                  if (file) {
                    void importNFeXml(file)
                    setEntryModal(null)
                  }
                }}>
                  <div className="xml-dropzone-icon">⇩</div>
                  <strong>Arraste e solte o arquivo XML da NF-e aqui</strong>
                  <span>ou</span>
                  <label className="btn secondary xml-browse-button">
                    Selecionar arquivo XML
                    <input type="file" accept=".xml,text/xml,application/xml" hidden onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file) {
                        void importNFeXml(file)
                        setEntryModal(null)
                      }
                      event.currentTarget.value = ''
                    }} />
                  </label>
                  <small>Somente arquivos XML de NF-e</small>
                </div>
              )}
            </div>
          </div>
        )}

        {manualNoteOpen && (
          <div className="modal-backdrop" onMouseDown={(event) => {
            if (event.target === event.currentTarget) setManualNoteOpen(false)
          }}>
            <div className="user-management manual-note-modal" role="dialog" aria-modal="true" aria-labelledby="manual-note-title" onMouseDown={(event) => event.stopPropagation()}>
              <div className="user-management-header">
                <div>
                  <h2 id="manual-note-title">Adicionar NF manualmente</h2>
                  <p>Para NFS-e ou documentos sem chave de acesso.</p>
                </div>
                <button className="icon-btn modal-close" type="button" onClick={() => setManualNoteOpen(false)} aria-label="Fechar">×</button>
              </div>
              <form
                className="manual-note-form"
                onSubmit={(event) => { event.preventDefault(); void addManualNote() }}
              >
                <label htmlFor="manual-note-number">Número da nota</label>
                <input onKeyDown={handleManualNoteEnter} id="manual-note-number" value={manualNoteNumber} onChange={(event) => setManualNoteNumber(event.target.value)} placeholder="Ex.: 341" required />

                <label htmlFor="manual-note-cnpj">CNPJ do emitente</label>
                <input onKeyDown={handleManualNoteEnter} id="manual-note-cnpj" inputMode="numeric" value={manualNoteCnpj} onChange={(event) => {
                  const value = event.target.value
                  setManualNoteCnpj(value)
                  if (value.replace(/\D/g, '').length === 14) void lookupManualSupplier(value)
                }} onBlur={() => void lookupManualSupplier(manualNoteCnpj)} placeholder="00.000.000/0000-00" maxLength={18} required />

                <label htmlFor="manual-note-supplier">Razão social do emitente</label>
                <input onKeyDown={handleManualNoteEnter} id="manual-note-supplier" value={manualNoteSupplier} onChange={(event) => setManualNoteSupplier(event.target.value)} placeholder="Preenchida automaticamente pelo CNPJ, se cadastrado" required />
                <p className="manual-note-help">Se o CNPJ não estiver na base de fornecedores, informe a razão social manualmente.</p>

                <label htmlFor="manual-note-value">Valor total (R$)</label>
                <input onKeyDown={handleManualNoteEnter} id="manual-note-value" inputMode="decimal" value={manualNoteValue} onChange={(event) => setManualNoteValue(event.target.value)} placeholder="0,00" required />

                <div className="manual-note-actions">
                  <button className="btn ghost" type="button" onClick={() => setManualNoteOpen(false)}>Cancelar</button>
                  <button className="btn primary" type="submit" disabled={manualNoteSaving}>{manualNoteSaving ? 'Salvando…' : 'Cadastrar nota'}</button>
                </div>
              </form>
            </div>
          </div>
        )}

        {recentNote && (
          <div className="recent-note-banner" role="status">
            <div className="recent-note-icon">✓</div>
            <div className="recent-note-content">
              <strong>NF cadastrada com sucesso</strong>
              <span>
                Nº {recentNote.numeroNF} • CNPJ {recentNote.cnpjEmitente}
                {recentNote.fornecedor ? ` • ${recentNote.fornecedor}` : ' • Fornecedor pendente'}
              </span>
            </div>
            <button
              type="button"
              className="recent-note-close"
              onClick={() => setRecentNoteId(null)}
              aria-label="Fechar aviso"
            >
              ×
            </button>
          </div>
        )}

        <section className="list-panel">
          <div className="list-fixed-toolbar">
            <div className="list-search-actions">
              <div className="search-wrap">
                <span>⌕</span>
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Pesquisar NF, CNPJ, fornecedor ou chave"
                />
                {search && (
                  <button
                    type="button"
                    className="search-clear-btn"
                    onClick={() => setSearch('')}
                    aria-label="Limpar pesquisa"
                    title="Limpar pesquisa"
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`refresh-btn ${refreshing ? 'is-refreshing' : ''}`}
                onClick={handleRefresh}
                aria-label="Atualizar notas"
                title="Atualizar"
              >
                <span className="refresh-icon">↻</span>
              </button>
            </div>

            <div className={`bulk-toolbar ${selectedNoteIds.size === 0 ? 'is-disabled' : ''}`}>

                <div className="bulk-selected-count">
                  <strong>{selectedNoteIds.size}</strong> NF{selectedNoteIds.size === 1 ? '' : 's'} selecionada{selectedNoteIds.size === 1 ? '' : 's'}
                </div>
                <div className="bulk-actions">
                  <label htmlFor="bulk-send-date">Data de envio</label>
                  <input
                    id="bulk-send-date"
                    type="date"
                    value={bulkSendDate}
                    onChange={(event) => setBulkSendDate(event.target.value)}
                  />
                  <button
                    className="btn primary"
                    disabled={selectedNoteIds.size === 0 || !bulkSendDate}
                    onClick={() => void applyBulkSendDate()}
                  >
                    Aplicar data
                  </button>
                  <button
                    className="btn primary"
                    disabled={selectedNoteIds.size === 0}
                    onClick={() => {
                      const selectedNotes = notes.filter((note) => selectedNoteIds.has(note.id))
                      exportNotesToXlsx(selectedNotes)
                      setToast({ type: 'success', text: selectedNotes.length + ' NF' + (selectedNotes.length === 1 ? '' : 's') + ' exportada' + (selectedNotes.length === 1 ? '' : 's') + ' para XLSX.' })
                    }}
                    title="Exportar as NFs selecionadas para Excel"
                  >
                    Exportar XLSX
                  </button>
                  <button
                    className="btn danger bulk-delete-btn"
                    disabled={selectedNoteIds.size === 0}
                    onClick={() => void deleteSelectedNotes()}
                    title="Excluir as NFs selecionadas"
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 11v5m4-5v5" /></svg>
                  </button>
                </div>
              </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="check-cell selection-head">
                    <div className="selection-control" ref={selectionMenuRef}>
                      <input type="checkbox" aria-label="Selecionar todas as notas" checked={paginatedNotes.length > 0 && paginatedNotes.every((note) => selectedNoteIds.has(note.id))} ref={(el) => { if (el) el.indeterminate = paginatedNotes.some((note) => selectedNoteIds.has(note.id)) && !paginatedNotes.every((note) => selectedNoteIds.has(note.id)) }} onChange={() => { const ids = paginatedNotes.map((note) => note.id); const all = ids.length > 0 && ids.every((id) => selectedNoteIds.has(id)); setSelectedNoteIds((current) => { const next = new Set(current); ids.forEach((id) => all ? next.delete(id) : next.add(id)); return next }); lastSelectedNoteId.current = null }} />
                      <button type="button" className="selection-menu-trigger" aria-label="Opções de seleção" onClick={() => setSelectionMenuOpen((v) => !v)}>▾</button>
                      {selectionMenuOpen && <div className="selection-menu">
                        <button type="button" onClick={() => { setSelectedNoteIds(new Set(notes.map((note) => note.id))); setSelectionMenuOpen(false); lastSelectedNoteId.current = null }}>Todas</button>
                        <button type="button" onClick={() => { setSelectedNoteIds(new Set(notes.filter((note) => !note.dataEnvio).map((note) => note.id))); setSelectionMenuOpen(false); lastSelectedNoteId.current = null }}>Sem data de envio</button>
                      </div>}
                    </div>
                  </th>
                  <th>Número da NF-e</th>
                  <th>CNPJ do emitente</th>
                  <th>Razão social</th>
                  <th>Valor</th>
                  <th>Data de cadastro</th>
                  <th>Data de envio</th>
                  <th>Natureza da operação</th>
                  <th>Chave de acesso</th>
                  <th className="row-actions-head" aria-label="Ações"></th>
                </tr>
              </thead>
              <tbody>
                {paginatedNotes.map((note) => (
                  <EditableNoteRow
                    key={note.id}
                    note={note}
                    recent={recentNoteId === note.id}
                    selected={selectedNoteIds.has(note.id)}
                    onSelect={(shiftKey) => toggleNoteSelection(note.id, shiftKey)}
                    onSave={persistNote}
                    onDelete={deleteSingleNote}
                  />
                ))}
                {!filteredNotes.length && (
                  <tr>
                    <td colSpan={8} className="empty-row">
                      {notes.length ? 'Nenhum registro encontrado para a pesquisa.' : 'Nenhuma NF foi cadastrada ainda.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {filteredNotes.length > 0 && (
            <NotesPagination
              currentPage={notesPage}
              totalPages={notesTotalPages}
              totalItems={filteredNotes.length}
              pageSize={notesPageSize}
              onPageChange={setNotesPage}
              onPageSizeChange={(size) => { setNotesPageSize(size); setNotesPage(1) }}
            />
          )}
        </section>
      </main>}

      {activePage === 'dashboard' && <DashboardModal notes={notes} onClose={() => setActivePage('main')} />}
      {activePage === 'suppliers' && <SupplierManagement suppliers={supplierRecords} onSave={handleSupplierSave} onDelete={handleSupplierDelete} onClose={() => setActivePage('main')} />}
      {activePage === 'users' && isAdmin && session && <UserManagement onClose={() => setActivePage('main')} currentUserId={session.user.id} />}

      {toast && <div className={`toast ${toast.type}`} role="status" aria-live="polite">
        <span className="toast-icon" aria-hidden="true">{toast.type === 'success' ? '✓' : toast.type === 'warning' ? '!' : '×'}</span>
        <div className="toast-content">
          <strong>{toast.type === 'success' ? 'NF cadastrada' : toast.type === 'warning' ? 'Atenção' : 'Falha na leitura'}</strong>
          <span>{toast.text}</span>
        </div>
      </div>}

    </div>
  )
}

function NotesPagination({
  currentPage,
  totalPages,
  totalItems,
  pageSize,
  onPageChange,
  onPageSizeChange,
}: {
  currentPage: number
  totalPages: number
  totalItems: number
  pageSize: number
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
}) {
  const startItem = totalItems === 0 ? 0 : (currentPage - 1) * pageSize + 1
  const endItem = Math.min(currentPage * pageSize, totalItems)

  const pages: Array<number | 'ellipsis'> = []

  if (totalPages <= 10) {
    for (let page = 1; page <= totalPages; page += 1) pages.push(page)
  } else if (currentPage <= 6) {
    for (let page = 1; page <= 10; page += 1) pages.push(page)
    pages.push('ellipsis')
    pages.push(totalPages - 1)
    pages.push(totalPages)
  } else if (currentPage >= totalPages - 5) {
    pages.push(1)
    pages.push(2)
    pages.push('ellipsis')
    for (let page = totalPages - 9; page <= totalPages; page += 1) pages.push(page)
  } else {
    pages.push(1)
    pages.push(2)
    pages.push('ellipsis')
    for (let page = currentPage - 1; page <= currentPage + 1; page += 1) pages.push(page)
    pages.push('ellipsis')
    pages.push(totalPages - 1)
    pages.push(totalPages)
  }

  return (
    <div className="notes-pagination">
      <div className="pagination-topline">
        <div className="pagination-summary">
          Mostrando de <strong>{startItem}</strong> a <strong>{endItem}</strong> de <strong>{totalItems}</strong> registro(s)
        </div>
        <label className="pagination-size-control">
          <span className="sr-only">Quantidade de registros por página</span>
          <select
            value={pageSize}
            onChange={(event) => onPageSizeChange(Number(event.target.value))}
            aria-label="Quantidade de registros por página"
          >
            {[20, 40, 80, 100, 200].map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
      </div>

      <div className="pagination-controls" aria-label="Paginação das notas fiscais">
        <button
          type="button"
          className="pagination-btn pagination-nav"
          disabled={currentPage === 1}
          aria-label="Página anterior"
          onClick={() => onPageChange(Math.max(1, currentPage - 1))}
        >
          ‹
        </button>

        {pages.map((page, index) =>
          page === 'ellipsis' ? (
            <span className="pagination-ellipsis" key={`ellipsis-${index}`}>…</span>
          ) : (
            <button
              type="button"
              className={`pagination-btn ${page === currentPage ? 'active' : ''}`}
              key={page}
              onClick={() => onPageChange(page)}
            >
              {page}
            </button>
          ),
        )}

        <button
          type="button"
          className="pagination-btn pagination-nav"
          disabled={currentPage === totalPages}
          aria-label="Próxima página"
          onClick={() => onPageChange(Math.min(totalPages, currentPage + 1))}
        >
          ›
        </button>
      </div>
    </div>
  )
}

function DashboardModal({
  notes,
  onClose,
}: {
  notes: NotaFiscal[]
  onClose: () => void
}) {
  type DashboardPeriod = '6m' | '12m' | 'currentYear' | 'previousYear' | 'all'
  type SupplierSummary = { nome: string; quantidade: number; valor: number }

  const [period, setPeriod] = useState<DashboardPeriod>('6m')
  const [supplierSort, setSupplierSort] = useState<'quantidade' | 'valor'>('quantidade')
  const [supplierSortDirection, setSupplierSortDirection] = useState<'asc' | 'desc'>('desc')
  const toggleSupplierSort = (key: 'quantidade' | 'valor') => {
    if (supplierSort === key) setSupplierSortDirection((direction) => direction === 'desc' ? 'asc' : 'desc')
    else { setSupplierSort(key); setSupplierSortDirection('desc') }
  }
  const [showAllSuppliers, setShowAllSuppliers] = useState(false)

  const totalSalesNotes = notes.filter((note) => (note.naturezaOperacao ?? 'Venda') === 'Venda').length
  const totalRepairReturns = notes.filter((note) => note.naturezaOperacao === 'Retorno de conserto').length

  const periodStart = useMemo(() => {
    if (period === 'all') return null

    const now = new Date()

    if (period === 'currentYear') {
      return new Date(now.getFullYear(), 0, 1)
    }

    if (period === 'previousYear') {
      return new Date(now.getFullYear() - 1, 0, 1)
    }

    const months = period === '6m' ? 5 : 11
    return new Date(now.getFullYear(), now.getMonth() - months, 1)
  }, [period])

  const periodEnd = useMemo(() => {
    if (period === 'all') return null

    const now = new Date()

    if (period === 'currentYear') {
      return new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999)
    }

    if (period === 'previousYear') {
      return new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999)
    }

    return new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999)
  }, [period])

  const periodNotes = useMemo(() => {
    if (!periodStart || !periodEnd) return notes

    return notes.filter((note) => {
      const date = new Date(note.dataCadastro)
      return !Number.isNaN(date.getTime()) && date >= periodStart && date <= periodEnd
    })
  }, [notes, periodStart, periodEnd])

  const salesNotes = useMemo(() => periodNotes.filter((note) => (note.naturezaOperacao ?? 'Venda') === 'Venda'), [periodNotes])

  const monthlyData = useMemo(() => {
    const buckets = new Map<string, { date: Date; quantidade: number; valor: number }>()

    if (period === 'all') {
      salesNotes.forEach((note) => {
        const date = new Date(note.dataCadastro)
        if (Number.isNaN(date.getTime())) return
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
        const existing = buckets.get(key) ?? {
          date: new Date(date.getFullYear(), date.getMonth(), 1),
          quantidade: 0,
          valor: 0,
        }
        existing.quantidade += 1
        existing.valor += typeof note.valor === 'number' && note.valor > 0 ? note.valor : 0
        buckets.set(key, existing)
      })
    } else {
      const start = new Date(periodStart!)
      const end = new Date(periodEnd!)
      const cursor = new Date(start.getFullYear(), start.getMonth(), 1)

      while (cursor <= end) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`
        buckets.set(key, {
          date: new Date(cursor),
          quantidade: 0,
          valor: 0,
        })
        cursor.setMonth(cursor.getMonth() + 1)
      }

      salesNotes.forEach((note) => {
        const date = new Date(note.dataCadastro)
        if (Number.isNaN(date.getTime())) return
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
        const existing = buckets.get(key)
        if (!existing) return
        existing.quantidade += 1
        existing.valor += typeof note.valor === 'number' && note.valor > 0 ? note.valor : 0
      })
    }

    return [...buckets.values()].sort((a, b) => a.date.getTime() - b.date.getTime())
  }, [period, salesNotes, periodStart, periodEnd])

  const maxMonthlyQuantity = Math.max(1, ...monthlyData.map((item) => item.quantidade))
  const maxMonthlyValue = Math.max(1, ...monthlyData.map((item) => item.valor))

  const supplierSummary = useMemo<SupplierSummary[]>(() => {
    const map = new Map<string, SupplierSummary>()

    salesNotes.forEach((note) => {
      const nome = note.fornecedor.trim() || 'Fornecedor não cadastrado'
      const existing = map.get(nome) ?? { nome, quantidade: 0, valor: 0 }
      existing.quantidade += 1
      existing.valor += typeof note.valor === 'number' && note.valor > 0 ? note.valor : 0
      map.set(nome, existing)
    })

    return [...map.values()].sort((a, b) => {
      const primary = supplierSort === 'valor' ? a.valor - b.valor : a.quantidade - b.quantidade
      const secondary = supplierSort === 'valor' ? a.quantidade - b.quantidade : a.valor - b.valor
      const result = primary || secondary || a.nome.localeCompare(b.nome)
      return supplierSortDirection === 'asc' ? result : -result
    })
  }, [salesNotes, supplierSort, supplierSortDirection])

  const visibleSuppliers = showAllSuppliers ? supplierSummary : supplierSummary.slice(0, 10)

  return (
    <section className="system-page-view dashboard-page">
      <div className="dashboard-modal dashboard-modal-expanded">
        <div className="user-management-header">
          <div>
            <h2>Dashboard</h2>
            <p>Indicadores das notas fiscais cadastradas.</p>
          </div>
          <button className="icon-btn modal-close" onClick={onClose} aria-label="Fechar">×</button>
        </div>

        <div className="dashboard-main-card dashboard-main-card-triple">
          <div className="dashboard-main-metric">
            <span>Total de NFs cadastradas</span>
            <strong>{notes.length}</strong>
            <small>Todas as naturezas</small>
          </div>
          <div className="dashboard-main-metric">
            <span>Total de NFs de venda</span>
            <strong>{totalSalesNotes}</strong>
            <small>Natureza: Venda</small>
          </div>
          <div className="dashboard-main-metric">
            <span>Total de NFs de retorno de conserto</span>
            <strong>{totalRepairReturns}</strong>
            <small>Natureza: Retorno de conserto</small>
          </div>
        </div>
       <div className="dashboard-chart-area">
          <div className="dashboard-chart-area-toolbar">
            <strong>Indicadores por período</strong>
            <select
              value={period}
              onChange={(event) => {
                setPeriod(event.target.value as DashboardPeriod)
                setShowAllSuppliers(false)
              }}
              aria-label="Período do dashboard"
            >
              <option value="6m">Últimos 6 meses</option>
              <option value="12m">Últimos 12 meses</option>
              <option value="currentYear">Este ano</option>
              <option value="previousYear">Ano anterior</option>
              <option value="all">Todo o histórico</option>
            </select>
          </div>
          <div className="dashboard-chart-grid">
          <DashboardChart
            title="NFs cadastradas por mês"
            subtitle="Somente notas classificadas como Venda, pela Data Cadastro"
            data={monthlyData.map((item) => ({
              label: formatMonthLabel(item.date),
              value: item.quantidade,
              width: (item.quantidade / maxMonthlyQuantity) * 100,
              height: (item.quantidade / maxMonthlyQuantity) * 100,
              display: String(item.quantidade),
            }))}
            emptyText="Nenhuma NF cadastrada neste período."
          />

          <DashboardChart
            title="Valor cadastrado por mês"
            subtitle="Soma das notas classificadas como Venda, pela Data Cadastro"
            data={monthlyData.map((item) => ({
              label: formatMonthLabel(item.date),
              value: item.valor,
              width: (item.valor / maxMonthlyValue) * 100,
              height: (item.valor / maxMonthlyValue) * 100,
              display: formatCompactMoney(item.valor),
            }))}
            emptyText="Nenhum valor cadastrado neste período."
          />
          </div>
        </div>

        <section className="dashboard-suppliers">
          <div className="dashboard-section-heading">
            <div>
              <h3>Resumo por fornecedor</h3>
              <p>{supplierSummary.length} fornecedor{supplierSummary.length === 1 ? '' : 'es'} no período</p>
            </div>

          </div>

          <div className="dashboard-supplier-head">
            <span>Fornecedor</span>
            <button type="button" className={`dashboard-sort-heading ${supplierSort === 'quantidade' ? 'active' : ''}`} onClick={() => toggleSupplierSort('quantidade')} aria-label="Ordenar por número de NFs">
              Nº de NFs <span className="sort-indicator">{supplierSort === 'quantidade' ? (supplierSortDirection === 'asc' ? '↑' : '↓') : ''}</span>
            </button>
            <button type="button" className={`dashboard-sort-heading ${supplierSort === 'valor' ? 'active' : ''}`} onClick={() => toggleSupplierSort('valor')} aria-label="Ordenar por valor total">
              Valor total <span className="sort-indicator">{supplierSort === 'valor' ? (supplierSortDirection === 'asc' ? '↑' : '↓') : ''}</span>
            </button>
          </div>

          <div className="dashboard-supplier-list">
            {visibleSuppliers.map((supplier) => (
              <div className="dashboard-supplier-row" key={supplier.nome}>
                <span title={supplier.nome}>{supplier.nome}</span>
                <strong>{supplier.quantidade}</strong>
                <strong>{formatMoney(supplier.valor)}</strong>
              </div>
            ))}

            {!visibleSuppliers.length && (
              <div className="dashboard-empty">Nenhum fornecedor com notas neste período.</div>
            )}
          </div>

          {supplierSummary.length > 10 && (
            <button
              type="button"
              className="dashboard-see-all"
              onClick={() => setShowAllSuppliers((value) => !value)}
            >
              {showAllSuppliers ? 'Mostrar top 10' : `Ver todos (${supplierSummary.length})`}
            </button>
          )}
        </section> 
      </div>
    </section>
  )
}

function DashboardChart({
  title,
  subtitle,
  data,
  emptyText,
}: {
  title: string
  subtitle: string
  data: Array<{ label: string; value: number; width: number; height?: number; display: string }>
  emptyText: string
}) {
  return (
    <section className="dashboard-chart-card">
      <div className="dashboard-chart-title">
        <div>
          <h3>{title}</h3>
          <p>{subtitle}</p>
        </div>
      </div>

      <div className="dashboard-bars dashboard-bars-vertical">
        {data.map((item) => (
          <div className="dashboard-bar-column" key={item.label}>
            <strong>{item.display}</strong>
            <div className="dashboard-bar-track-vertical">
              <div className="dashboard-bar-fill" style={{ height: `${Math.max(item.height ?? item.width, item.value > 0 ? 5 : 0)}%` }} />
            </div>
            <span className="dashboard-bar-label">{item.label}</span>
          </div>
        ))}
        {!data.length && <div className="dashboard-empty">{emptyText}</div>}
      </div>
    </section>
  )
}

function formatMonthLabel(date: Date): string {
  return new Intl.DateTimeFormat('pt-BR', {
    month: 'short',
    year: '2-digit',
  }).format(date).replace('.', '')
}

function formatCompactMoney(value: number): string {
  if (value >= 1000000) return `R$ ${(value / 1000000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`
  if (value >= 1000) return `R$ ${(value / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mil`
  return `R$ ${formatMoney(value)}`
}

function SupplierManagement({
  onClose,
  suppliers,
  onSave,
  onDelete,
}: {
  onClose: () => void
  suppliers: Array<{ id: string; cnpj: string; nome: string }>
  onSave: (cnpj: string, nome: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}) {
  const [supplierRows, setSupplierRows] = useState(suppliers)
  const [addOpen, setAddOpen] = useState(false)
  const [newCnpj, setNewCnpj] = useState('')
  const [newName, setNewName] = useState('')
  const [searchSupplier, setSearchSupplier] = useState('')

  useEffect(() => setSupplierRows(suppliers), [suppliers])

  const filtered = supplierRows.filter((supplier) => {
    const query = searchSupplier.trim()

    if (!query) return true

    const normalizedQuery = query
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()

    const normalizedName = supplier.nome
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()

    const queryDigits = query.replace(/\D/g, '')
    const supplierCnpjDigits = supplier.cnpj.replace(/\D/g, '')

    const matchesName = normalizedName.includes(normalizedQuery)
    const matchesCnpj = queryDigits.length > 0 && supplierCnpjDigits.includes(queryDigits)

    return matchesName || matchesCnpj
  })

  async function saveNew() {
    const cnpj = newCnpj.replace(/\D/g, '')
    if (cnpj.length < 11 || cnpj.length > 14 || !newName.trim()) return

    await onSave(cnpj, newName.trim())

    setSupplierRows((current) => {
      const existing = current.find((item) => item.cnpj === cnpj)
      if (existing) {
        return current.map((item) => item.cnpj === cnpj ? { ...item, nome: newName.trim() } : item)
      }
      return [...current, { id: crypto.randomUUID(), cnpj, nome: newName.trim() }].sort((a, b) => a.nome.localeCompare(b.nome))
    })

    setNewCnpj('')
    setNewName('')
    setAddOpen(false)
  }

  async function removeSupplier(id: string) {
    await onDelete(id)
    setSupplierRows((current) => current.filter((item) => item.id !== id))
  }

  return (
    <section className="system-page-view supplier-page">
      <div className="user-management supplier-management">
        <div className="user-management-header">
          <div>
            <h2>Fornecedores</h2>
            <p>Base de fornecedores associada ao CNPJ.</p>
          </div>
          <button className="icon-btn modal-close" onClick={onClose} aria-label="Fechar">×</button>
        </div>

        {addOpen && (
          <div className="user-create-box">
            <div className="user-create-grid supplier-create-grid">
              <input
                value={newCnpj}
                onChange={(event) => setNewCnpj(event.target.value)}
                inputMode="numeric"
                placeholder="CNPJ somente números"
              />
              <input
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="Razão social"
              />
              <button className="btn primary" onClick={() => void saveNew()}>
                Salvar
              </button>
            </div>
          </div>
        )}

        <div className="supplier-toolbar">
          <button className="btn primary supplier-add-small" type="button" onClick={() => setAddOpen((value) => !value)}>{addOpen ? "Fechar" : "+ Adicionar"}</button>
          <div className="search-wrap supplier-search">
            <span>⌕</span>
            <input value={searchSupplier} onChange={(event) => setSearchSupplier(event.target.value)} placeholder="Pesquisar fornecedor ou CNPJ" />
          </div>
        </div>

        <div className="supplier-list-head">
          <span>CNPJ</span>
          <span>Razão social</span>
          <span>Ação</span>
        </div>

        <div className="supplier-list">
          {filtered.map((supplier) => (
            <SupplierRow
              key={supplier.id}
              supplier={supplier}
              onSave={onSave}
              onDelete={removeSupplier}
            />
          ))}
          {!filtered.length && <div className="user-empty">Nenhum fornecedor encontrado.</div>}
        </div> 
      </div>
    </section>
  )
}

function SupplierRow({
  supplier,
  onSave,
  onDelete,
}: {
  supplier: { id: string; cnpj: string; nome: string }
  onSave: (cnpj: string, nome: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
}) {
  const [nome, setNome] = useState(supplier.nome)
  const [editing, setEditing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menuOpen])

  useEffect(() => setNome(supplier.nome), [supplier.nome])

  async function saveEdit() {
    const value = nome.trim()
    if (value && value !== supplier.nome) await onSave(supplier.cnpj, value)
    setEditing(false)
    setMenuOpen(false)
  }

  return (
    <div className="supplier-row">
      <code>{supplier.cnpj}</code>
      {editing ? (
        <div className="supplier-edit-area">
          <input className="editable-cell-input" value={nome} onChange={(event) => setNome(event.target.value)} aria-label="Razão social" />
          <button type="button" className="supplier-menu-action" onClick={() => void saveEdit()}>Salvar</button>
          <button type="button" className="supplier-menu-action" onClick={() => { setNome(supplier.nome); setEditing(false) }}>Cancelar</button>
        </div>
      ) : <span className="supplier-name">{supplier.nome}</span>}
      <div className="supplier-row-menu" ref={menuRef}>
        <button type="button" className="supplier-more-btn" aria-label="Ações do fornecedor" onClick={() => setMenuOpen((v) => !v)}>⋯</button>
        {menuOpen && <div className="supplier-action-menu">
          <button type="button" onClick={() => { setEditing(true); setMenuOpen(false) }}>Editar</button>
          <button type="button" className="danger-text" onClick={() => { setMenuOpen(false); void onDelete(supplier.id) }}>Remover</button>
        </div>}
      </div>
    </div>
  )
}

function EditableNoteRow({
  note,
  recent,
  selected,
  onSelect,
  onSave,
  onDelete,
}: {
  note: NotaFiscal
  recent: boolean
  selected: boolean
  onSelect: (shiftKey: boolean) => void
  onSave: (note: NotaFiscal) => Promise<void>
  onDelete: (note: NotaFiscal) => Promise<void>
}) {
  const [fornecedor, setFornecedor] = useState(note.fornecedor)
  const [editing, setEditing] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPosition, setMenuPosition] = useState({ top: 0, right: 0 })
  const rowMenuRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const noteRowRef = useRef<HTMLTableRowElement>(null)
  const [valor, setValor] = useState(note.valor == null ? '' : formatMoney(note.valor))
  const [natureza, setNatureza] = useState(note.naturezaOperacao ?? '')

  useEffect(() => {
    if (!menuOpen) return
    const close = (event: PointerEvent) => {
      const target = event.target as Node
      if (!rowMenuRef.current?.contains(target) && !popoverRef.current?.contains(target)) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [menuOpen])

  function toggleRowMenu(button: HTMLButtonElement) {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    const rect = button.getBoundingClientRect()
    setMenuPosition({ top: rect.bottom + 5, right: Math.max(8, window.innerWidth - rect.right) })
    setMenuOpen(true)
  }

  useEffect(() => {
    setFornecedor(note.fornecedor)
  }, [note.fornecedor])

  useEffect(() => {
    setValor(note.valor == null ? '' : formatMoney(note.valor))
  }, [note.valor])

  useEffect(() => { setNatureza(note.naturezaOperacao ?? '') }, [note.naturezaOperacao])

  async function finishEditing() {
    const updatedNote: NotaFiscal = {
      ...note,
      fornecedor: fornecedor.trim(),
      valor: valor.trim() ? parseMoney(valor) : null,
      naturezaOperacao: natureza,
    }
    await onSave(updatedNote)
    setEditing(false)
  }

  useEffect(() => {
    if (!editing) return
    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        noteRowRef.current &&
        !noteRowRef.current.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        void finishEditing()
      }
    }
    document.addEventListener('click', closeOnOutsideClick)
    return () => document.removeEventListener('click', closeOnOutsideClick)
  }, [editing, fornecedor, valor, natureza, note])

  return (
    <tr ref={noteRowRef} className={recent ? 'new-note-row' : ''}>
      <td className="check-cell">
        <input
          type="checkbox"
          checked={selected}
          onClick={(event) => onSelect(event.shiftKey)}
          aria-label={`Selecionar NF ${note.numeroNF}`}
        />
      </td>
      <td><strong>{note.numeroNF}</strong></td>
      <td>{note.cnpjEmitente}</td>
      <td>
        {note.fornecedor && !editing ? (
          <span className="locked-cell-text" title="Dê dois cliques para editar" onDoubleClick={() => setEditing(true)}>{note.fornecedor}</span>
        ) : (
          <input
            className={`editable-cell-input ${fornecedor ? '' : 'pending'}`}
            value={fornecedor}
            placeholder="Cadastrar fornecedor"
            aria-label={`Fornecedor da NF ${note.numeroNF}`}
            onChange={(event) => setFornecedor(event.target.value)}
            onBlur={() => {
              const trimmed = fornecedor.trim()
              if (trimmed !== note.fornecedor) void onSave({ ...note, fornecedor: trimmed })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          />
        )}
      </td>
      <td>
        {note.valor != null && !editing ? (
          <span className="locked-cell-text" title="Dê dois cliques para editar" onDoubleClick={() => setEditing(true)}>R$ {formatMoney(note.valor)}</span>
        ) : (
          <div className="amount-field"><span>R$</span><input
            className={`editable-cell-input amount-input ${valor.trim() === '' || !(parseMoney(valor)! > 0) ? 'pending' : ''}`}
            inputMode="decimal"
            value={valor}
            placeholder="0,00"
            aria-label={`Valor da NF ${note.numeroNF}`}
            onChange={(event) => setValor(event.target.value)}
            onBlur={() => {
              const parsedValue = parseMoney(valor)
              if (parsedValue !== note.valor) void onSave({ ...note, valor: parsedValue })
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur()
            }}
          /></div>
        )}
      </td>
      <td className="date-cell">{formatDateTime(note.dataCadastro)}</td>
      <td>
        {note.dataEnvio && !editing ? (
          <span className="locked-cell-text" title="Dê dois cliques para editar" onDoubleClick={() => setEditing(true)}>{new Date(note.dataEnvio + 'T12:00:00').toLocaleDateString('pt-BR')}</span>
        ) : (
          <input
            className={`editable-cell-input control-date-input ${note.dataEnvio ? '' : 'pending'}`}
            type="date"
            value={note.dataEnvio ?? ''}
            aria-label={`Data de envio à controladoria da NF ${note.numeroNF}`}
            onChange={(event) => void onSave({
              ...note,
              dataEnvio: event.target.value || null,
            })}
          />
        )}
      </td>
      <td>
        {natureza && !editing ? (
          <span className="locked-cell-text" title="Dê dois cliques para editar" onDoubleClick={() => setEditing(true)}>{natureza}</span>
        ) : (
          <select
            className={`editable-cell-input nature-select ${natureza ? '' : 'pending'}`}
            value={natureza}
            aria-label={`Natureza da operação da NF ${note.numeroNF}`}
            onChange={(event) => { setNatureza(event.target.value); void onSave({ ...note, naturezaOperacao: event.target.value }) }}
          >
            <option value="">Selecionar natureza</option>
            <option>Venda</option>
            <option>Serviço</option>
            <option>Retorno de conserto</option>
          </select>
        )}
      </td>
      <td><code>{note.chaveAcesso}</code></td>
      <td className="row-actions-cell">
        <div className="row-actions-menu" ref={rowMenuRef}>
          <button type="button" className="row-more-btn" aria-label={`Ações da NF ${note.numeroNF}`} title="Mais opções" aria-expanded={menuOpen} onClick={(event) => toggleRowMenu(event.currentTarget)}>···</button>
        </div>
        {menuOpen && createPortal(
          <div ref={popoverRef} className="row-actions-popover" style={{ position: 'fixed', top: menuPosition.top, right: menuPosition.right, zIndex: 10000 }}>
            <button type="button" className="row-delete-action" onClick={() => { setMenuOpen(false); void onDelete(note) }}>Excluir NF</button>
          </div>,
          document.body,
        )}
      </td>
    </tr>
  )
}

function AuthScreen() {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [captchaToken, setCaptchaToken] = useState('')
  const [captchaResetKey, setCaptchaResetKey] = useState(0)
  const handleCaptchaReset = useCallback(() => {
    setCaptchaToken('')
  }, [])

  const handleCaptchaError = useCallback(() => {
    setCaptchaToken('')
    setMessage('Não foi possível concluir a verificação de segurança. Tente novamente.')
  }, [])

  async function submit() {
    const normalizedUsername = username.trim().toLowerCase()

    if (!/^[\p{L}\p{N}._-]{3,30}$/u.test(normalizedUsername)) {
      setMessage('O usuário deve ter de 3 a 30 caracteres e usar apenas letras, números, ponto, hífen ou sublinhado.')
      return
    }

    if (password.length < 12 || password.length > 72) {
      setMessage('A senha deve ter entre 6 e 72 caracteres.')
      return
    }

    if (turnstileSiteKey && !captchaToken) {
      setMessage('Conclua a verificação de segurança antes de entrar.')
      return
    }

    setBusy(true)
    setMessage(null)

    try {
      await signInUsername(normalizedUsername, password, captchaToken || undefined)
    } catch (cause: unknown) {
      setMessage(getAuthErrorMessage(cause))
    } finally {
      setBusy(false)
      setCaptchaToken('')
      if (turnstileSiteKey) setCaptchaResetKey((value) => value + 1)
    }
  }

  return (
    <div className="auth-shell">
      <div className="auth-card">
        <img
          className="auth-logo"
          src={`${import.meta.env.BASE_URL}icons/nf-scanner-icon.svg`}
          alt="NF Scanner"
        />
        <h1>NF Scanner</h1>
        <p className="auth-subtitle">Entre para usar a mesma base no celular e no computador.</p>

        <div className="auth-form">
          <label htmlFor="auth-username">Usuário</label>
          <div className="auth-input-wrap">
            <span className="auth-input-icon" aria-hidden="true">◯</span>
            <input
              id="auth-username"
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder="Informe seu usuário"
            />
          </div>

          <label htmlFor="auth-password">Senha</label>
          <div className="auth-input-wrap">
            <span className="auth-input-icon" aria-hidden="true">▣</span>
            <input
              id="auth-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Informe sua senha"
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submit()
              }}
            />
            <button
              type="button"
              className="auth-password-toggle"
              onClick={() => setShowPassword((value) => !value)}
              aria-label={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
              title={showPassword ? 'Ocultar senha' : 'Mostrar senha'}
            >
              {showPassword ? (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M3 3l18 18" />
                  <path d="M10.6 6.2A11.8 11.8 0 0 1 12 6c6.4 0 9.8 6 9.8 6a18 18 0 0 1-3.1 3.9" />
                  <path d="M6.2 6.9C3.6 8.7 2.2 12 2.2 12s3.4 6 9.8 6c1.2 0 2.3-.2 3.3-.5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M2.2 12S5.6 6 12 6s9.8 6 9.8 6-3.4 6-9.8 6-9.8-6-9.8-6Z" />
                  <circle cx="12" cy="12" r="2.5" />
                </svg>
              )}
            </button>
          </div>

          <Turnstile
            key={captchaResetKey}
            siteKey={turnstileSiteKey}
            resetKey={captchaResetKey}
            onToken={setCaptchaToken}
            onReset={handleCaptchaReset}
            onError={handleCaptchaError}
          />

          {message && <div className="auth-message error">{message}</div>}

          <button className="btn primary full auth-submit" disabled={busy} onClick={() => void submit()}>
            {busy ? 'Entrando…' : 'Entrar  →'}
          </button>
        </div>
      </div>
    </div>
  )
}

function UserManagement({
  onClose,
  currentUserId,
}: {
  onClose: () => void
  currentUserId: string
}) {
  const [users, setUsers] = useState<ManagedUser[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [addUserOpen, setAddUserOpen] = useState(false)
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [resetOpen, setResetOpen] = useState<string | null>(null)
  const [resetValues, setResetValues] = useState<Record<string, string>>({})
  const [userMenuOpen, setUserMenuOpen] = useState<string | null>(null)
  const [editUsernameOpen, setEditUsernameOpen] = useState<string | null>(null)
  const [editUsernameValues, setEditUsernameValues] = useState<Record<string, string>>({})

  const loadUsers = useCallback(async () => {
    setLoading(true)
    try {
      setUsers(await fetchManagedUsers())
      setMessage(null)
    } catch (cause: unknown) {
      setMessage(cause instanceof Error ? cause.message : 'Não foi possível carregar os usuários.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadUsers()
  }, [loadUsers])

  async function handleCreate() {
    const username = newUsername.trim().toLowerCase()

    if (!/^[\p{L}\p{N}._-]{3,30}$/u.test(username)) {
      setMessage('Informe um usuário válido.')
      return
    }

    if (newPassword.length < 12 || newPassword.length > 72) {
      setMessage('A senha deve ter entre 12 e 72 caracteres.')
      return
    }

    setBusy(true)
    setMessage(null)

    try {
      await createManagedUser(username, newPassword)
      setNewUsername('')
      setNewPassword('')
      setAddUserOpen(false)
      await loadUsers()
    } catch (cause: unknown) {
      setMessage(cause instanceof Error ? cause.message : 'Não foi possível criar o usuário.')
    } finally {
      setBusy(false)
    }
  }

  async function handleReset(user: ManagedUser) {
    const password = resetValues[user.id] ?? ''

    if (password.length < 12 || password.length > 72) {
      setMessage('A nova senha deve ter entre 12 e 72 caracteres.')
      return
    }

    setBusy(true)
    setMessage(null)

    try {
      await resetManagedUserPassword(user.id, password)
      setResetValues((current) => ({ ...current, [user.id]: '' }))
      setResetOpen(null)
      setMessage(`Senha de ${user.username} redefinida.`)
    } catch (cause: unknown) {
      setMessage(cause instanceof Error ? cause.message : 'Não foi possível redefinir a senha.')
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(user: ManagedUser) {
    if (user.id === currentUserId) return

    if (!window.confirm(`Remover o usuário "${user.username}"?`)) return

    setBusy(true)
    setMessage(null)

    try {
      await deleteManagedUser(user.id)
      await loadUsers()
    } catch (cause: unknown) {
      setMessage(cause instanceof Error ? cause.message : 'Não foi possível remover o usuário.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="system-page-view users-page">
      <div className="user-management">
        <div className="user-management-header">
          <div>
            <h2>Gestão de usuários</h2>
            <p>Adicionar, remover e redefinir senhas.</p>
          </div>
          <button className="icon-btn modal-close" onClick={onClose} aria-label="Fechar">×</button>
        </div>

        <button
          className="btn primary add-user-toggle"
          type="button"
          onClick={() => {
            setAddUserOpen((value) => !value)
            setMessage(null)
          }}
        >
          {addUserOpen ? 'Fechar cadastro' : 'Adicionar usuário'}
        </button>

        {addUserOpen && (
          <div className="user-create-box">
            <div className="user-create-grid">
              <input
                value={newUsername}
                onChange={(event) => setNewUsername(event.target.value)}
                placeholder="Usuário"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="username"
              />
              <input
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                type="password"
                placeholder="Senha inicial"
                autoComplete="new-password"
              />
              <button className="btn primary" disabled={busy} onClick={() => void handleCreate()}>
                Adicionar
              </button>
            </div>
          </div>
        )}

        {message && <div className="auth-message error">{message}</div>}

        <div className="user-list-title">Lista de usuários:</div>

        <div className="user-list">
          {loading ? (
            <div className="user-empty">Carregando usuários…</div>
          ) : users.map((user) => (
            <div className="user-row" key={user.id}>
              <div className="user-main">
                <div className="user-name">{user.username}</div>
                <div className="user-meta">
                  {user.role === 'admin' ? 'Administrador' : 'Usuário'}
                  {' • '}
                  Criado em {formatDate(user.created_at)}
                </div>
              </div>

              <div className="user-actions">
                {editUsernameOpen === user.id ? (
                  <div className="user-reset">
                    <input value={editUsernameValues[user.id] ?? user.username} onChange={(event) => setEditUsernameValues((current) => ({ ...current, [user.id]: event.target.value }))} placeholder="Nome de usuário" />
                    <button className="btn secondary" disabled={busy} onClick={async () => {
                      const value = (editUsernameValues[user.id] ?? user.username).trim().toLowerCase()
                      if (!/^[\p{L}\p{N}._-]{3,30}$/u.test(value)) { setMessage('Informe um usuário válido.'); return }
                      setBusy(true); setMessage(null)
                      try { await updateManagedUsername(user.id, value); setEditUsernameOpen(null); setEditUsernameValues((current) => { const next={...current}; delete next[user.id]; return next }); await loadUsers(); setMessage('Nome de usuário atualizado.') }
                      catch (cause: unknown) { setMessage(cause instanceof Error ? cause.message : 'Não foi possível editar o usuário.') }
                      finally { setBusy(false) }
                    }}>Salvar</button>
                    <button className="btn ghost" disabled={busy} onClick={() => setEditUsernameOpen(null)}>Cancelar</button>
                  </div>
                ) : resetOpen === user.id ? (
                  <div className="user-reset">
                    <input type="password" value={resetValues[user.id] ?? ''} onChange={(event) => setResetValues((current) => ({ ...current, [user.id]: event.target.value }))} placeholder="Nova senha" autoComplete="new-password" />
                    <button className="btn secondary" disabled={busy || !(resetValues[user.id] ?? '')} onClick={() => void handleReset(user)}>Salvar</button>
                    <button className="btn ghost" disabled={busy} onClick={() => { setResetOpen(null); setResetValues((current) => ({ ...current, [user.id]: '' })) }}>Cancelar</button>
                  </div>
                ) : (
                  <div className="user-row-menu">
                    <button type="button" className="supplier-more-btn" aria-label={`Ações de ${user.username}`} onClick={() => setUserMenuOpen((current) => current === user.id ? null : user.id)}>⋯</button>
                    {userMenuOpen === user.id && <div className="supplier-action-menu user-action-menu">
                      <button type="button" onClick={() => { setEditUsernameValues((current) => ({ ...current, [user.id]: user.username })); setEditUsernameOpen(user.id); setUserMenuOpen(null); setMessage(null) }}>Editar nome de usuário</button>
                      <button type="button" onClick={() => { setResetOpen(user.id); setUserMenuOpen(null); setMessage(null) }}>Redefinir senha</button>
                      <button type="button" className="danger-text" disabled={busy || user.id === currentUserId || user.role === 'admin'} onClick={() => { setUserMenuOpen(null); void handleDelete(user) }}>Remover</button>
                    </div>}
                  </div>
                )}
              </div>
            </div>
          ))}

          {!loading && !users.length && (
            <div className="user-empty">Nenhum usuário encontrado.</div>
          )}
        </div> 
      </div>
    </section>
  )
}

function toSupplierMap(suppliers: Array<{ cnpj: string; nome: string }>): Record<string, string> {
  return suppliers.reduce<Record<string, string>>((map, supplier) => {
    map[supplier.cnpj.replace(/\D/g, '')] = supplier.nome
    return map
  }, {})
}

function formatMoney(value: number): string {
  return value.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
}

function parseMoney(value: string): number | null {
  const text = value.trim().replace(/\s/g, '')
  if (!text) return null

  const normalized = text.includes(',')
    ? text.replace(/\./g, '').replace(',', '.')
    : text

  const number = Number(normalized)
  return Number.isFinite(number) ? number : null
}

function getAuthErrorMessage(cause: unknown): string {
  const message = cause instanceof Error ? cause.message.toLowerCase() : ''

  if (message.includes('invalid login credentials')) {
    return 'Usuário ou senha incorretos.'
  }

  if (message.includes('already exists') || message.includes('already registered')) {
    return 'Este usuário já existe. Entre com ele.'
  }

  if (message.includes('user not found')) {
    return 'Usuário ou senha incorretos.'
  }

  return cause instanceof Error ? cause.message : 'Não foi possível concluir o acesso.'
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
  }).format(new Date(value))
}

function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(value))
}

function playBeep() {
  try {
    const AudioContextClass = window.AudioContext ?? window.webkitAudioContext
    if (!AudioContextClass) return
    const context = new AudioContextClass()
    const oscillator = context.createOscillator()
    const gain = context.createGain()
    oscillator.frequency.value = 950
    gain.gain.value = 0.04
    oscillator.connect(gain)
    gain.connect(context.destination)
    oscillator.start()
    oscillator.stop(context.currentTime + 0.07)
    oscillator.addEventListener('ended', () => context.close().catch(() => undefined))
  } catch {
    // Audio feedback is optional.
  }
}

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext
  }

  interface BeforeInstallPromptEvent extends Event {
    prompt: () => Promise<void>
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>
  }
}
