# Histórico de mudanças do cliente (agentes)

O histórico de cada cliente guarda o que mudou na conta: data e hora de Brasília (`America/Sao_Paulo`), autor, plataforma, tipo e descrição. A aba **Histórico** do painel (só a agência) mostra as mesmas entradas. O login do cliente e o link `/?share=` não recebem este histórico.

Quem grava:

- O próprio Sistema, quando altera Meta, Google, Tag Manager ou o status do cliente. O autor fica **Sistema**.
- Um agente externo, pelo endpoint abaixo. O autor é o nome enviado no corpo (por exemplo, `Gestor Arvis`).

O slug é o id do cliente, o mesmo que aparece na URL do painel.

## Token

Crie no hPanel, no app Node.js de `api.instintodigital.com.br`, a variável de ambiente **`SID_AGENT_LOG_TOKEN`**. O valor é um segredo longo, gerado por você. Não cole o valor neste repositório.

Se a variável não existir (ou estiver vazia), `GET` e `POST` respondem **503** com a mensagem de que `SID_AGENT_LOG_TOKEN` não está configurada. Depois de criar a variável, reinicie o app Node.js.

O token vai só no cabeçalho `Authorization: Bearer`. Não funciona na URL.

## Ler

```bash
curl -sS "https://api.instintodigital.com.br/api/agentes/clientes/SLUG-DO-CLIENTE/historico" \
  -H "Authorization: Bearer $SID_AGENT_LOG_TOKEN"
```

A resposta traz `entries` da mais recente para a mais antiga. Cada item tem `at` (UTC), `atBrasilia`, `author`, `platform`, `platformLabel`, `type`, `typeLabel` e `description`.

`?limit=50` limita a lista (1 a 500, padrão 200).

## Gravar

A hora é a do servidor. Um campo `at` enviado no corpo é ignorado.

```bash
curl -sS -X POST "https://api.instintodigital.com.br/api/agentes/clientes/SLUG-DO-CLIENTE/historico" \
  -H "Authorization: Bearer $SID_AGENT_LOG_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"author":"Gestor Arvis","platform":"meta","type":"orcamento","description":"Orçamento diário da campanha X alterado de R$ 50 para R$ 80."}'
```

### Plataforma (`platform`)

| Valor | Significado |
| --- | --- |
| `meta` | Meta Ads |
| `google` | Google Ads |
| `gtm` | Google Tag Manager |
| `outro` | Instagram, status do cliente ou qualquer outra coisa |

Também aceita `Meta`, `Google Ads`, `Tag Manager`.

### Tipo (`type`)

| Valor | Significado |
| --- | --- |
| `orcamento` | Orçamento |
| `campanha` | Campanha |
| `publico` | Público |
| `criativo` | Criativo |
| `palavra-chave` | Palavra-chave |
| `configuracao` | Configuração |
| `outro` | Outro |

`author` (2 a 80 caracteres) e `description` (até 2000 caracteres) são obrigatórios. Não inclua o token na descrição.

## Erros

| HTTP | Quando |
| --- | --- |
| 503 | `SID_AGENT_LOG_TOKEN` ausente, ou o banco não respondeu |
| 401 | Cabeçalho ausente ou token diferente |
| 404 | Não existe cliente com esse slug |
| 400 | Plataforma, tipo, autor ou descrição inválidos |

O painel da agência lê o mesmo histórico em `GET /api/accounts/:id/historico`, com o login da agência. Esse endereço não aceita o token de agente.
