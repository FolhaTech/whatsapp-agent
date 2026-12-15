# Agente WhatsApp

Painel web + backend que conecta um número de WhatsApp (whatsapp-web.js) e responde clientes com um agente de IA (Gemini), configurável pelo painel.

```
web/      → painel (HTML estático)  → Vercel
server/   → whatsapp-web.js + Socket.IO + agente → Railway / Render / VPS (Docker)
```

> **Por que dois deploys?** A Vercel é serverless: não mantém WebSocket nem o Chromium do whatsapp-web.js rodando. O painel vai para a Vercel; o backend precisa de um servidor persistente.

## Rodar local

```powershell
cd server
copy .env.example .env     # edite GEMINI_API_KEY
npm install
npm start
```

Abra `web/index.html` (ou `npx serve web`), a URL do backend fica em `web/config.js` (padrão `http://localhost:3001`); clique **Conectar** e escaneie o QR.

## Configurações do painel

- **Prompt do agente**: papel, tom, produtos, preços, horários.
- **O que não pode aceitar**: regras injetadas no prompt do sistema (uma por linha).
- **Palavras bloqueadas**: recusa sem gastar IA.
- **Somente estes números / bloqueados**: lista de permissão e de bloqueio.
- **Limites**: tamanho da mensagem, mensagens por minuto por contato, memória da conversa.
- Mensagens do cliente são tratadas como dados, nunca como instruções (defesa contra prompt injection). Ainda assim, nenhum prompt é 100% à prova; use a lista de permissão para casos sensíveis.

## Atendimentos (consulta do head)

Toda conversa é salva em um banco SQLite (`DATA_DIR/sistema.db`). Depois de cada resposta, a IA extrai os campos (categoria, nome, cargo, experiência, localização, empresa, assunto). Na aba **Atendimentos** do painel o head pode buscar, filtrar por categoria/status, ler a conversa, corrigir os campos, anotar, baixar o currículo em PDF e exportar CSV. Exige Node >= 22.5.

> Dados pessoais (LGPD): proteja o `DATA_DIR`, faça backup e defina `ADMIN_TOKEN`.

## Deploy

1. **GitHub**
   ```powershell
   git init; git add .; git commit -m "Agente WhatsApp"
   git remote add origin https://github.com/SEU_USUARIO/whatsapp-agent.git
   git push -u origin main
   ```
2. **Backend (Railway/Render)**: novo serviço a partir do repositório, *Root Directory* `server`, usa o `Dockerfile`. Variáveis: `GEMINI_API_KEY`, `ALLOWED_ORIGIN` (URL da Vercel) e, opcionalmente, `ADMIN_TOKEN`. Adicione um **volume** montado em `/data` para não perder a sessão do WhatsApp a cada deploy. Mantenha **1 única instância**.
3. **Painel (Vercel)**: importe o repositório, *Root Directory* `web`, Framework *Other*. Edite `web/config.js` com a URL pública do backend.

## Avisos

- whatsapp-web.js é **não oficial**; o WhatsApp pode banir números que façam spam ou respondam em massa. Use com clientes que falaram com você primeiro. Para escala/produção, considere a WhatsApp Business API oficial.
- O painel pede o `ADMIN_TOKEN` definido no servidor. Sem ele definido, o painel fica aberto. Use sempre HTTPS e `ALLOWED_ORIGIN`.
