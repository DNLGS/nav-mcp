# nav-mcp

Servidor MCP para automação de navegador com Playwright.

## Instalação

Use Node.js 22 ou superior. Copie o pacote `.tgz` para a pasta de instalação e rode os comandos nessa pasta.

```powershell
npm install ./nav-mcp-1.1.0.tgz
npx --no-install playwright install chromium
```

Configure o cliente MCP para usar transporte `stdio`, comando `node` e um argumento com o caminho absoluto de `node_modules/teste-playwright/dist/mcp/index.js` dentro da pasta de instalação. O pacote também fornece o executável local `teste-playwright-mcp`.

Para recriar o pacote a partir do projeto, rode `npm ci`, `npm run build` e `npm pack --pack-destination dist`. Renomeie o arquivo gerado `teste-playwright-1.1.0.tgz` para `nav-mcp-1.1.0.tgz` ao distribuir. Para trabalhar diretamente no código-fonte, use `npm run --silent start` na pasta do projeto.

## Navegação e ações

1. Chame `create-session`, abra uma aba com `new-page` e navegue com `go-to`.
2. Use `get-page-snapshot` para identificar os controles. Em `click`, `fill`, `select-option` ou `set-checked`, use `selector: { by: "ref", snapshotId, ref }` com o ID do snapshot e a referência do elemento, por exemplo `e7`. Os seletores por rótulo ou por papel e nome continuam disponíveis.
3. Verifique o resultado com um novo snapshot ou com `get-page-info`. Se o site abrir outra aba, use `list-pages` para obter o ID dela. Se a referência ficar inválida, tire outro snapshot. Confira se um envio já foi concluído antes de tentar novamente.

## Anexar arquivos

Coloque os arquivos que deseja anexar na pasta `uploads/`, relativa ao diretório de trabalho do servidor. Em uma instalação, configure `NAV_MCP_UPLOAD_DIR` com o caminho absoluto de uma pasta dedicada, de preferência fora do repositório. Passe apenas o nome do arquivo em `fileNames`, por exemplo `["curriculo.pdf"]`. A ferramenta aceita um ou mais arquivos conforme o campo do site.

Use `upload-files` com um seletor do campo de arquivo. Se tiver apenas um botão que abre a janela de seleção, passe `via: "chooser"` e selecione esse botão. Depois, confira o resultado na página. Alguns sites enviam o arquivo assim que ele é anexado, então libere somente os arquivos que quer enviar ao site escolhido.

## Gravar um login

Configure `AES_KEY` com uma chave aleatória de 32 bytes em hexadecimal (64 caracteres). O servidor aceita a variável no ambiente do processo ou no arquivo `.env` local. Use a mesma chave para ler perfis já gravados.

Ao instalar em um cliente MCP, configure também `NAV_MCP_PROFILE_DIR` com o caminho absoluto da pasta de perfis. Isso mantém a localização dos perfis quando o diretório de trabalho do cliente muda. O padrão é `.playwright-profiles/` no diretório de trabalho do servidor. Use a pasta e a chave existentes para continuar usando perfis já gravados.

1. A IA chama `start-auth-recording` com `profileId`, `category`, `label` e a URL do aplicativo. Por exemplo, use `crm-vendas` como ID, `CRM` como categoria e `Conta de vendas` como rótulo.
2. Na janela separada, faça login manualmente, incluindo MFA se necessário. Confirme que conseguiu abrir o aplicativo, volte à aba **Gravador de login** e clique em **Salvar sessão**. Use **Cancelar** ou feche a janela para desistir. A gravação expira em dez minutos.
3. A IA consulta `get-auth-recording` com o `recordingId`. Após o status `saved`, o perfil aparece em `list-auth-profiles` com ID, categoria, rótulo e origem. Perfis ilegíveis aparecem em `unavailableProfileIds`. Para renovar o mesmo perfil, repita a gravação com `replace: true` e confirme na janela.

Os arquivos da pasta local `.playwright-profiles/` usam AES-256-GCM. O gravador salva cookies aplicáveis ao aplicativo e o armazenamento local e IndexedDB de sua origem. Sites que dependem de `sessionStorage` ou de outras origens podem exigir um novo login.

## Usar duas contas

Para abrir duas contas do mesmo site em paralelo, chame `create-session` uma vez por conta. Por exemplo, use `{ headless: true, sessionId: "vendas", profile: "crm-vendas" }` e `{ headless: true, sessionId: "suporte", profile: "crm-suporte" }`.

Cada sessão tem seu navegador e suas abas. Use `list-sessions` para conferir a associação entre sessão e perfil. Passe o `sessionId` em cada chamada de aba, inclusive dentro de cada item de `go-to.requests`. Sem `sessionId`, as ferramentas usam a sessão padrão. Sessões inativas expiram após cinco minutos.
