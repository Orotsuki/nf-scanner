# Experimento de OCR — NF Scanner

Esta branch é uma área de testes para desenvolver importação e leitura automática de notas fiscais sem alterar a versão de produção (`main`).

## Objetivo

Testar um fluxo de importação de documentos e extração assistida de dados:

1. Selecionar arquivo XML, PDF, JPG ou PNG.
2. Priorizar leitura estruturada do XML da NF-e.
3. Em PDF digital, tentar extrair texto antes de aplicar OCR.
4. Em PDF escaneado ou imagem, aplicar OCR.
5. Extrair os campos e apresentar uma tela de conferência/editável.
6. Só cadastrar após confirmação do usuário.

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
