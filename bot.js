name: Coletor Automático Mercado Livre

on:
  schedule:
    - cron: '0 * * * *' # Executa automaticamente de hora em hora, 24h por dia
  workflow_dispatch:

jobs:
  sincronizar:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Clonar repositório
        uses: actions/checkout@v5

      - name: Configurar Node.js 24
        uses: actions/setup-node@v5
        with:
          node-version: '24'

      - name: Instalar navegador Chromium
        run: npm install playwright && npx playwright install --with-deps chromium

      - name: Rodar robô coletor 24/7
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_SERVICE_KEY: ${{ secrets.SUPABASE_SERVICE_KEY }}
          ML_MATT_WORD: ${{ secrets.ML_MATT_WORD }}
          ML_MATT_TOOL: ${{ secrets.ML_MATT_TOOL }}
        run: node bot.js

      # Se alguma fonte voltar vazia, o bot salva HTML + screenshot da página em ./debug.
      # Baixe o artefato "debug" na página da execução para ver o que o robô enxergou.
      - name: Salvar diagnóstico
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: debug
          path: debug/
          if-no-files-found: ignore
          retention-days: 7
