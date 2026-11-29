import './ocr-lab.css'
import * as pdfjsLib from 'pdfjs-dist'
import { createWorker } from 'tesseract.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString()

type ExtractedFields = {
  numero: string
  cnpj: string
  razao: string
  valor: string
  chave: string
  emissao: string
  natureza: string
}

const root = document.querySelector<HTMLDivElement>('#ocr-lab')!
const blank: ExtractedFields = { numero:'', cnpj:'', razao:'', valor:'', chave:'', emissao:'', natureza:'' }
let fields: ExtractedFields = { ...blank }
let currentFile: File | null = null

root.innerHTML = `
  <main class="lab-shell">
    <header class="lab-header">
      <div class="lab-brand"><span class="brand-mark">NF</span><div><strong>NF Scanner</strong><small>LABORATÓRIO DE IMPORTAÇÃO</small></div></div>
      <span class="lab-badge">EXPERIMENTAL · LOCAL</span>
    </header>
    <section class="lab-intro">
      <div class="eyebrow">EXPERIMENTO OCR</div>
      <h1>Importar nota fiscal</h1>
      <p>Importe XML, PDF ou imagem. XML é interpretado diretamente; PDF tenta extrair texto antes de recorrer ao OCR; imagens e PDFs digitalizados são processados por OCR local no navegador.</p>
    </section>
    <section class="upload-card">
      <label class="drop-zone" id="drop-zone" for="file-input">
        <div class="upload-icon">↑</div>
        <strong>Arraste o arquivo para cá</strong>
        <span>ou clique para selecionar no computador</span>
        <small>XML, PDF, JPG, JPEG ou PNG · até 20 MB</small>
        <input id="file-input" type="file" accept=".xml,.pdf,.jpg,.jpeg,.png,application/pdf,image/*,text/xml" />
      </label>
      <div class="file-row" id="file-row" hidden><span class="file-icon">▤</span><div><strong id="file-name"></strong><small id="file-meta"></small></div><button id="remove-file" type="button" title="Remover arquivo">×</button></div>
      <div class="status" id="status"><span class="status-dot"></span><span>Selecione um documento para começar.</span></div>
    </section>
    <section class="review-card">
      <div class="review-heading"><div><h2>Conferência dos dados</h2><p>Os campos são editáveis. Nada será cadastrado ou enviado.</p></div><span class="review-tag">RASCUNHO LOCAL</span></div>
      <div class="fields-grid">
        <label>Número da NF<input data-field="numero" placeholder="Ex.: 12345" /></label>
        <label>CNPJ do emitente<input data-field="cnpj" placeholder="00.000.000/0000-00" /></label>
        <label class="wide">Razão social<input data-field="razao" placeholder="Nome da empresa emitente" /></label>
        <label>Valor total (R$)<input data-field="valor" placeholder="0,00" /></label>
        <label>Data de emissão<input data-field="emissao" placeholder="DD/MM/AAAA" /></label>
        <label class="wide">Chave de acesso<input data-field="chave" placeholder="44 dígitos" /></label>
        <label class="wide">Natureza da operação<input data-field="natureza" placeholder="Ex.: Venda de mercadoria" /></label>
      </div>
      <div class="review-actions"><button class="secondary" id="clear-fields">Limpar campos</button><button class="primary" id="review-btn" disabled>Conferência concluída <span>✓</span></button></div>
      <p class="privacy-note">🔒 Arquivos e dados permanecem no navegador. Esta versão não utiliza banco de dados.</p>
    </section>
    <footer>NF Scanner · OCR Lab · versão de teste descartável</footer>
  </main>
`

const fileInput = root.querySelector<HTMLInputElement>('#file-input')!
const dropZone = root.querySelector<HTMLLabelElement>('#drop-zone')!
const status = root.querySelector<HTMLDivElement>('#status')!
const fileRow = root.querySelector<HTMLDivElement>('#file-row')!
const reviewButton = root.querySelector<HTMLButtonElement>('#review-btn')!

function setStatus(message: string, kind = 'neutral') {
  status.className = 'status ' + kind
  status.querySelector('span:last-child')!.textContent = message
}

function setField(key: keyof ExtractedFields, value: string) {
  fields[key] = value
  const input = root.querySelector<HTMLInputElement>(`[data-field="${key}"]`)
  if (input) input.value = value
  reviewButton.disabled = !Object.values(fields).some(v => v.trim())
}

function clearAll() {
  fields = { ...blank }
  currentFile = null
  fileInput.value = ''
  root.querySelectorAll<HTMLInputElement>('[data-field]').forEach(input => input.value = '')
  fileRow.hidden = true
  dropZone.hidden = false
  reviewButton.disabled = true
  setStatus('Selecione um documento para começar.')
}

root.querySelectorAll<HTMLInputElement>('[data-field]').forEach(input => {
  input.addEventListener('input', () => {
    const key = input.dataset.field as keyof ExtractedFields
    fields[key] = input.value
    reviewButton.disabled = !Object.values(fields).some(v => v.trim())
  })
})

root.querySelector('#clear-fields')!.addEventListener('click', clearAll)
root.querySelector('#remove-file')!.addEventListener('click', clearAll)
root.querySelector('#review-btn')!.addEventListener('click', () => {
  setStatus('Conferência marcada. O cadastro ainda não existe nesta versão experimental.', 'success')
})

fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) void processFile(fileInput.files[0])
})

dropZone.addEventListener('dragover', event => {
  event.preventDefault()
  dropZone.classList.add('dragging')
})
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragging'))
dropZone.addEventListener('drop', event => {
  event.preventDefault()
  dropZone.classList.remove('dragging')
  const file = (event as DragEvent).dataTransfer?.files?.[0]
  if (file) void processFile(file)
})

async function processFile(file: File) {
  const allowed = /\.(xml|pdf|jpg|jpeg|png)$/i.test(file.name)
  if (!allowed) {
    setStatus('Formato não suportado. Use XML, PDF, JPG ou PNG.', 'error')
    return
  }
  if (file.size > 20 * 1024 * 1024) {
    setStatus('Arquivo acima do limite de 20 MB.', 'error')
    return
  }
  fields = { ...blank }
  root.querySelectorAll<HTMLInputElement>('[data-field]').forEach(input => input.value = '')
  currentFile = file
  root.querySelector('#file-name')!.textContent = file.name
  root.querySelector('#file-meta')!.textContent = `${file.type || 'arquivo'} · ${(file.size / 1024 / 1024).toFixed(2)} MB`
  fileRow.hidden = false
  dropZone.hidden = true

  try {
    if (/\.xml$/i.test(file.name) || file.type.includes('xml')) {
      setStatus('Lendo XML localmente…')
      parseNFeXml(await file.text())
    } else if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
      await processPdf(file)
    } else {
      await processImage(file)
    }
  } catch (err) {
    console.error(err)
    setStatus('Falha no processamento. Tente outro arquivo ou verifique se ele está íntegro.', 'error')
  }
}

function parseNFeXml(xmlText: string) {
  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'application/xml')
  if (doc.querySelector('parsererror')) {
    setStatus('XML inválido ou não reconhecido.', 'error')
    return
  }
  const get = (tag: string) => doc.getElementsByTagName(tag)[0]?.textContent?.trim() || ''
  const chave = get('chNFe') || (get('Id').replace(/^NFe/, ''))
  setField('numero', get('nNF'))
  setField('cnpj', get('CNPJ'))
  setField('razao', get('xNome'))
  setField('valor', get('vNF'))
  setField('chave', chave)
  setField('emissao', get('dhEmi') || get('dEmi'))
  setField('natureza', get('natOp'))
  const populated = Object.values(fields).filter(v => v.trim()).length
  setStatus(`XML processado. ${populated} campo(s) preenchido(s); confira os dados antes de prosseguir.`, 'success')
}

async function processPdf(file: File) {
  setStatus('Lendo texto incorporado no PDF…')
  const data = new Uint8Array(await file.arrayBuffer())
  const pdf = await pdfjsLib.getDocument({ data }).promise
  let text = ''
  const pageCount = Math.min(pdf.numPages, 5)
  for (let i = 1; i <= pageCount; i++) {
    const page = await pdf.getPage(i)
    const content = await page.getTextContent()
    text += content.items.map(item => 'str' in item ? item.str : '').join(' ') + '\n'
  }
  if (text.replace(/\s/g, '').length > 80) {
    parseDocumentText(text, `Texto extraído de PDF (${pageCount} página(s) analisada(s)).`)
    return
  }
  setStatus('PDF sem texto útil. Iniciando OCR das páginas…', 'warning')
  const worker = await createWorker('por')
  try {
    let ocrText = ''
    for (let i = 1; i <= pageCount; i++) {
      setStatus(`OCR do PDF: página ${i} de ${pageCount}…`, 'warning')
      const page = await pdf.getPage(i)
      const viewport = page.getViewport({ scale: 1.8 })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      const ctx = canvas.getContext('2d')
      if (!ctx) continue
      await page.render({ canvas, canvasContext: ctx, viewport } as any).promise
      const result = await worker.recognize(canvas)
      ocrText += result.data.text + '\n'
      canvas.width = 0; canvas.height = 0
    }
    parseDocumentText(ocrText, `OCR aplicado em ${pageCount} página(s) do PDF.`)
  } finally {
    await worker.terminate()
  }
}

async function processImage(file: File) {
  setStatus('Carregando mecanismo OCR em português…', 'warning')
  const worker = await createWorker('por')
  try {
    setStatus('Reconhecendo texto da imagem…', 'warning')
    const result = await worker.recognize(file)
    parseDocumentText(result.data.text, 'OCR aplicado à imagem.')
  } finally {
    await worker.terminate()
  }
}

function parseDocumentText(text: string, sourceMessage: string) {
  const normalized = text.replace(/\r/g, '\n')
  const keyMatch = normalized.match(/(?:\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4}\s?\d{4})|\b\d{44}\b/)
  const cnpjMatch = normalized.match(/\b\d{2}[.\s]?\d{3}[.\s]?\d{3}[\/\s]?\d{4}[-\s]?\d{2}\b/)
  const numberMatch = normalized.match(/(?:N[úu]mero\s*(?:da\s*)?NF(?:-e)?|N[úu]mero\s*[:#]?|NF-e\s*[:#]?)\s*([0-9]{1,12})/i)
  const valueMatch = normalized.match(/(?:Valor\s*(?:total\s*)?(?:da\s*nota)?|Total\s*(?:da\s*NF)?|VALOR TOTAL)\s*[:R$\s]*([0-9.]+,[0-9]{2})/i)
  const dateMatch = normalized.match(/(?:Data\s*(?:de\s*)?emiss[aã]o|Emiss[aã]o|Data\s*[:])\s*[:\s]*(\d{2}[\/.-]\d{2}[\/.-]\d{4})/i)
  const companyMatch = normalized.match(/(?:RAZ[ÃA]O\s*SOCIAL|NOME\s*\/\s*RAZ[ÃA]O\s*SOCIAL|EMITENTE)\s*[:\n]?\s*([^\n]{3,100})/i)
  const natureMatch = normalized.match(/(?:NATUREZA\s*DA\s*OPERA[ÇC][ÃA]O)\s*[:\n]?\s*([^\n]{3,100})/i)
  const clean = (v?: string) => (v || '').replace(/\s+/g, ' ').trim()
  const key = keyMatch?.[0]?.replace(/\D/g, '') || ''
  setField('chave', key)
  setField('cnpj', cnpjMatch?.[0]?.replace(/\D/g, '') || '')
  setField('numero', clean(numberMatch?.[1]))
  setField('razao', clean(companyMatch?.[1]))
  setField('valor', clean(valueMatch?.[1]))
  setField('emissao', clean(dateMatch?.[1]))
  setField('natureza', clean(natureMatch?.[1]))
  const count = Object.values(fields).filter(v => v.trim()).length
  setStatus(`${sourceMessage} ${count} campo(s) identificado(s); revise e corrija manualmente.`, count ? 'success' : 'warning')
}

void currentFile
