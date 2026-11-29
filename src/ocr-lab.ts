import './ocr-lab.css'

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
      <p>Selecione um XML, PDF ou imagem. Nesta primeira etapa, o XML já é interpretado localmente; PDF e imagem ficam preparados para a próxima fase de OCR.</p>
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
  currentFile = file
  root.querySelector('#file-name')!.textContent = file.name
  root.querySelector('#file-meta')!.textContent = `${file.type || 'arquivo'} · ${(file.size / 1024 / 1024).toFixed(2)} MB`
  fileRow.hidden = false
  dropZone.hidden = true

  if (/\.xml$/i.test(file.name) || file.type.includes('xml')) {
    setStatus('Lendo XML localmente…')
    try {
      const text = await file.text()
      parseNFeXml(text)
    } catch {
      setStatus('Não foi possível ler o XML. Verifique se o arquivo está válido.', 'error')
    }
  } else if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
    setStatus('PDF selecionado. A extração de texto/OCR será implementada na próxima etapa.', 'warning')
  } else {
    setStatus('Imagem selecionada. O mecanismo OCR será implementado na próxima etapa.', 'warning')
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

void currentFile
