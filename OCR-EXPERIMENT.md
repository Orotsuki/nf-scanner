# Experimento de OCR — NF Scanner

Esta branch é uma área de testes para desenvolver importação e leitura automática de notas fiscais sem alterar a versão de produção (`main`).

## Objetivo

Testar um fluxo de importação de documentos e extração assistida de dados:

1. Selecionar arquivo XML, PDF, JPG ou PNG.
2. Priorizar leitura estruturada do XML da NF-e.
3. Em PDF digital, extrair texto incorporado usando PDF.js.
4. Se o PDF não tiver texto útil, renderizar as páginas e aplicar OCR com Tesseract.js (português).
5. Em imagem, aplicar OCR com Tesseract.js (português).
6. Extrair campos e apresentar uma tela de conferência editável.
7. Não cadastrar nem enviar dados nesta versão experimental.

## Implementação atual

- XML: leitura estruturada básica no navegador.
- PDF digital: extração de texto com agrupamento por coordenadas visuais (linhas/Y e ordem X), para preservar a estrutura do DANFE; analisa até 5 páginas. Parser de campos ainda heurístico e em avaliação.
- PDF escaneado: OCR de até 5 páginas, renderizadas para imagem.
- JPG/PNG: OCR direto.
- OCR em português; os arquivos de idioma podem ser baixados pelo mecanismo durante a primeira execução, portanto é necessária conexão à internet nessa etapa.
- Campos extraídos são editáveis e permanecem somente na tela local.
- A extração por texto/OCR usa heurísticas iniciais e deve ser validada com documentos reais variados; não é considerada confiável para cadastro automático.

## Isolamento

- Não conectar ao Supabase de produção.
- Não gravar nem alterar dados reais de NFs.
- Não alterar a branch `main`.
- Usar dados locais e arquivos de teste.
- Não publicar automaticamente esta branch no GitHub Pages de produção.

## Campos iniciais para extração

- Número da NF
- CNPJ do emitente
- Razão social
- Valor total
- Chave de acesso
- Data de emissão
- Natureza da operação

## Critério de avaliação

Avaliar precisão, facilidade de correção dos campos, tempo de processamento e comportamento com XML, PDF digital, PDF escaneado e imagem.

Esta branch pode ser descartada integralmente caso o experimento não seja aprovado.
