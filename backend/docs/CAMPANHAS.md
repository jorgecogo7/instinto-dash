# Campanhas (v1)

The agency builds a draft per client, sends it for approval, and only the admin publishes.
Publishing **always creates everything PAUSED** on Meta or Google. Nothing spends money until
someone activates it in the platform's manager.

Clients never see this: the tab is hidden in client mode and on the public link, and every
route below uses `requireAdminAuth`, so a client token gets 403 and no token gets 401.

## Status flow

`draft` → `pending_approval` → `publishing` → `published` | `failed`

- Editing (PATCH) a `pending_approval` or `failed` draft sends it back to `draft`.
- `publish` requires `pending_approval` and `role === 'admin'`. The `publishing` lock is atomic,
  so two simultaneous clicks give 200 + 409.
- `published` cannot be edited or deleted.
- Every step is recorded in `log[]` with `at`, `by`, `role`, `action`, `detail`.

## Endpoints (base: `/api/campaigns/:clientId`, header `Authorization: Bearer <token>`)

| Method | Path | What it does |
|---|---|---|
| GET | `/` | Client summary (name, currency, linked accounts), `capabilities` (mode mock/real, what is missing for real publishing) and the list of drafts. `?check=1` also checks whether the Meta token has `ads_management`. |
| GET | `/drafts/:id` | Full draft plus `problems[]` (what is still missing before approval can be requested). |
| POST | `/drafts` | `{ platform: "meta"\|"google", name, notes?, spec }` |
| PATCH | `/drafts/:id` | Same body (partial). |
| DELETE | `/drafts/:id` | Not allowed for publishing/published drafts. |
| POST | `/drafts/:id/request-approval` | `{ note? }`. 422 with `problems[]` if invalid. |
| POST | `/drafts/:id/reject` | `{ note }`. Admin only. Goes back to draft. |
| POST | `/drafts/:id/publish` | Admin only. 200 `published`, 502 `failed`, 409 if real publishing is disabled or misconfigured. |
| POST | `/drafts/:id/append-ads` | Admin only. `{ adSetName, ads: [{ name, creative }] }`. Só em campanha `published`, só em conjunto que ela criou. Cria criativo + anúncio PAUSADOS. 422 com `problems[]` (inclui nome repetido), 409 se não estiver publicada, 502 se a Meta falhar (o que já foi criado vem em `partial`). |
| POST | `/adsets/:adSetId/append-ads` | Admin only. `{ referenceAdId?, ads: [{ name, creative }], urlTags?, dryRun? }`. Anúncios novos num conjunto da Meta que já existe, mesmo criado fora do módulo. Confere que o conjunto é da conta do cliente e que a referência é desse conjunto; herda Página, Instagram, botão e saudação do WhatsApp da referência. Cria só criativo + anúncio PAUSADOS, com melhorias de criativo desligadas. Nunca cria nem altera campanha ou conjunto. `dryRun: true` devolve a prévia sem criar. |
| POST | `/ads/:adId/whatsapp-message` | Admin only. `{ greeting?, iceBreakers: [...], dryRun? }`. Troca a mensagem padrão do WhatsApp (saudação e perguntas rápidas) de um anúncio que já existe. Confere que o anúncio é da conta do cliente, cria um criativo idêntico (melhorias de criativo desligadas) só com o modelo novo e aponta o MESMO anúncio para ele; status mantido. Exige a mesma quantidade de perguntas do modelo atual (máx. 80 caracteres cada). `dryRun: true` mostra antes e depois sem alterar. |
| POST | `/assets` | `{ name, dataUrl }` JPG/PNG up to 5 MB. Returns `{ id, size, mime }`. |
| GET | `/assets/:assetId` | The image bytes (admin only). |

Everything is scoped by `client_id`: a draft or asset from another client gives 404.

### Meta `spec`
`objective` (mensagens, trafego, cadastros, vendas, alcance), `pixelId` (cadastros/vendas),
`specialAdCategory`, `budgetType` (daily | lifetime), `budget` (in the client's currency),
`startDate`, `endDate` (yyyy-mm-dd, São Paulo time), `audience { countries[], countryGroups[], cities[], ageMin,
ageMax, gender, interests[], advantage }`, `placements { mode: auto|manual, positions[] }`,
`creative { assetId, primaryText, headline, description, cta, link }`, `urlTags` (UTM string without a
leading `?`; stored on `link_data.url_tags`), `dsa { beneficiary, payor }`
(required if an EU country or a `countryGroups` value of europe/eu/eea is targeted).
`budgetMode: "abo"` (or a positive `budget` on every ad set) puts the daily/lifetime budget on
each ad set and omits it from the campaign. The default remains CBO: `budget` on the campaign.
`structureOnly: true` creates only the campaign and ad sets (all PAUSED), without images, creatives or ads.
Use it when the Page is not yet available. ABO also sends `is_adset_budget_sharing_enabled: false`.
`conversionEvent` (optional) is the pixel `custom_event_type` for `cadastros`/`vendas` (e.g. `COMPLETE_REGISTRATION`). The default remains `LEAD` for cadastros and `PURCHASE` for vendas.

Optional, for several ad sets and ads in one campaign:

- `creativeEnhancements`: `"opt_out"` asks Meta to turn off Advantage+ creative enhancements
  on every ad (`degrees_of_freedom_spec.creative_features_spec`, one `enroll_status: OPT_OUT`
  per feature). Omit it, or send `"default"`, to leave the API default. Aliases accepted on
  input: `advantageCreative: false`, `optOutAdvantageCreative: true`.
- `adSets[]`: each item is `{ name, budget?, audience?, placements?, ads[] }`. `budget` is required in ABO.
  - `name` is sent to Meta as the ad set name (required, unique in the campaign).
  - `audience` and `placements` are optional overrides. Missing fields inherit the campaign
    `audience` / `placements`. An empty `interests` list inherits the campaign interests;
    a non-empty list replaces them. `advantage: false` keeps Advantage+ audience off.
  - `ads[]`: `{ name, creative: { assetId, primaryText, headline, description, cta?, link? }, creativeEnhancements? }`.
    `name` is the ad name on Meta. Empty `link` / `cta` inherit `creative` at campaign level.
    Up to 25 ad sets and 25 ads per set.

Without `adSets`, publishing still creates one ad set named `<campaign> | Conjunto` and one
ad named `<campaign> | Anúncio`. With `adSets`, those suffixes are not added: the names in
the draft are the names Meta receives. The campaign name is always the draft `name`.

Publishing creates, all **PAUSED** (never ACTIVE): one image upload per distinct asset,
then the campaign (CBO, or ABO with no campaign budget), then each ad set, then each ad's creative and ad.
Instagram-only delivery is `placements.mode: "manual"` with only `instagram_*` positions.
Cities and interests are looked up by name on Meta; what isn't found shows up as a warning.
On a partial failure, what was already created stays paused. IDs are in `publish.ids` and
`publish.created` (`{ type, name, id }`), and on failure also in `publish.partialIds`.
**Retrying creates new objects**, so check the manager first.

Example shape (values are the draft; nothing here is hardcoded in the product):

```json
{
  "name": "[Rota] [Leads] [Landing Page]",
  "platform": "meta",
  "spec": {
    "objective": "cadastros",
    "pixelId": "1093864316811167",
    "budgetType": "daily",
    "budget": 50,
    "startDate": "2026-11-05",
    "creativeEnhancements": "opt_out",
    "audience": { "countries": ["BR"], "cities": ["São Paulo"], "ageMin": 25, "ageMax": 50, "gender": "all", "advantage": false },
    "placements": { "mode": "manual", "positions": ["instagram_feed", "instagram_stories", "instagram_reels"] },
    "creative": { "link": "https://rotadeliveryads.com.br", "cta": "LEARN_MORE" },
    "adSets": [
      {
        "name": "00 [Insta] [H/M] [25-50] [Donos de Restaurante] [Cidades]",
        "audience": { "interests": ["Restaurant management"] },
        "ads": [
          { "name": "04.11.2026 AD01", "creative": { "assetId": "<id da imagem>", "primaryText": "...", "headline": "...", "description": "..." } }
        ]
      }
    ]
  }
}
```

Save with `POST /drafts` or `PATCH /drafts/:id`, then `POST /drafts/:id/request-approval`,
then `POST /drafts/:id/publish` (admin). The response `publish.created` lists every
paused campaign, ad set, creative and ad.

### Google `spec` (Search only in v1)
`budget` (daily), `startDate`, `endDate`, `bidding` (maximize_clicks | maximize_conversions |
manual_cpc), `cpcBid`, `country`, `cities[]`, `language`, `searchPartners`,
`keywords[]` (plain text = broad, `"frase"` = phrase, `[exata]` = exact; objects `{text, match}`
are accepted too), `negatives[]`, `finalUrl`, `headlines[]` (3 to 15, max 30 chars),
`descriptions[]` (2 to 4, max 90 chars), `path1`, `path2`.

Publishing is a single atomic `googleAds:mutate` (budget, campaign, criteria, ad group,
keywords, RSA). It either creates everything or nothing.

## Vídeo, localização e público (PR de vídeo e localização)

**Vídeo nos anúncios (opção B: envio pelo Sistema).** Cada anúncio é imagem OU vídeo (`creative.assetId` ou `creative.videoId`, nunca os dois).
O vídeo é enviado antes, pela aba Campanhas, para a biblioteca da conta de anúncios do cliente (subir vídeo não cria campanha nem gasta verba).

| Método | Caminho | O que faz |
|---|---|---|
| POST | `/video-uploads` | `{ name, size, mime }`. Aceita só `.mp4` e `.mov` (até 512 MB). Devolve `{ uploadId, chunkSize }` (4 MB). Em modo de teste nada sai do servidor. |
| POST | `/video-uploads/:uploadId/chunk?offset=N` | Um pedaço em binário (até 6 MB), em ordem. O Sistema repassa à Meta (`advideos`: start, transfer, finish) assim que junta os bytes que ela pede. |
| POST | `/video-uploads/:uploadId/finish` | Fecha o envio e grava o registro em `campaign_videos` (tabela criada sozinha). Devolve o vídeo com `warnings[]` e `status`. |
| DELETE | `/video-uploads/:uploadId` | Cancela o envio. |
| GET | `/videos`, `/videos/:id` | Lista e situação (`processing`, `ready`, `error`). A consulta pergunta à Meta e guarda o resultado. |

- O arquivo não fica no banco nem no disco. Só o registro (nome, tamanho, ID do vídeo na Meta, conta de anúncios, codec, duração, avisos).
- O Sistema lê o MP4/MOV em fluxo (`lib/videoProbe.js`, sem ffmpeg) e avisa em português: HEVC (padrão do iPhone), vídeo longo (acima de 60 s, e "longo demais" acima de 90 s), resolução abaixo de 1080 e proporção fora de 9:16, 4:5 e 1:1. Os avisos não bloqueiam.
- Ao publicar: o vídeo precisa ser da conta de anúncios do cliente e a Meta precisa tê-lo processado (espera até 2 min; se não ficar pronto, falha antes de criar qualquer coisa). A miniatura que a Meta gera é baixada e enviada como imagem da conta (`image_hash`), porque a Meta recusa URL do CDN dela em `video_data`.
- O criativo usa `object_story_spec.video_data` (`video_id`, `image_hash`, `message`, `title`, `link_description`, botão obrigatório: WhatsApp nas campanhas de mensagens, senão o botão do anúncio ou "Saiba mais"). O UTM (`urlTags`) vai em `url_tags` do criativo. Advantage+ criativo continua desligado (`creativeEnhancements: "opt_out"`).
- Tudo continua PAUSADO.

**Público sem expansão.** Com `audience.advantage: false` (padrão) cada conjunto sai com `targeting_automation.advantage_audience: 0` e `targeting_relaxation_types: { lookalike: 0, custom_audience: 0 }`. Idade e cidades ficam como limites rígidos e "alcançar mais pessoas" fica desligado. Se a Meta recusar o campo de expansão para algum objetivo, o conjunto (que ainda não existia) é criado de novo sem ele, com aviso, mantendo `advantage_audience: 0`.

**Cidades por nome, com estado.** `audience.cities` aceita `"Santo André, SP"`, `"Santo André, São Paulo"` ou `"São Caetano do Sul, SP #2420395"` (com a chave que a busca mostra). O Sistema busca na Meta (até 25 resultados, país do conjunto) e não pega mais o primeiro: o nome precisa bater exato e ser único (no estado, se informado). Se for ambíguo ou parcial, a publicação para antes de criar qualquer coisa e lista as opções com a chave. `GET /locations?q=&country=BR&region=SP` devolve as opções para a tela escolher (botão "Buscar" ao lado das cidades). O resultado de cada cidade aparece nos avisos da publicação.

**Tipo de localização.** `audience.locationTypes` (`home`, `recent`, `travel_in`; padrão `["home","recent"]`, o mesmo padrão de antes). Sempre é enviado em `geo_locations.location_types`. Pode ser trocado por conjunto.

**Mensagem pré-preenchida do WhatsApp por anúncio** (objetivo `mensagens`). `creative.whatsappMessage` (até 500 caracteres) é o texto que já vem escrito no campo de mensagem quando a pessoa abre o WhatsApp, por exemplo "Olá, gostaria de saber mais sobre o iPhone 14". `creative.whatsappGreeting` (até 300) é a saudação automática que aparece antes dela. Os dois podem ficar na campanha (valem para todos) e cada anúncio pode ter os seus. Vão no criativo, em `object_story_spec.link_data.page_welcome_message` (imagem) ou `video_data.page_welcome_message` (vídeo): um JSON dentro de texto, no formato do editor visual da Meta (`type: VISUAL_EDITOR`, `version: 2`, `landing_screen_type: welcome_message`, `text_format.customer_action_type: autofill_message`, `message.text` = saudação, `message.autofill_message.content` = mensagem). Sem saudação própria o Sistema usa "Olá! Como podemos ajudar?" e avisa. Sem mensagem, nada é enviado e vale o padrão da Meta.

**Conjunto sem anúncio.** Um conjunto pode ter `ads: []`: nasce pausado só com a estrutura. Se nenhum conjunto tem anúncio, a Página do Facebook nem é exigida.

**Anúncios novos em campanha já publicada.** `POST /drafts/:id/append-ads` (admin). Não mexe em campanha nem em conjunto: cria só criativo e anúncio, PAUSADOS, no conjunto escolhido (tem que estar em `publish.created`). Para não duplicar: (1) o nome não pode repetir o de nenhum anúncio da campanha (publicado ou adicionado antes); (2) na Meta, o Sistema lista os anúncios do conjunto e recusa nomes que já existem lá, sem criar nada; (3) o rascunho é travado (`publishing`) durante o envio, então dois cliques não rodam juntos. Cada envio fica em `appendedAds`, `publish.created` e no histórico. Se a Meta falhar no meio, o que já foi criado fica anotado (pausado) e o nome conta como usado: confira no Gerenciador antes de tentar de novo com outro nome. Na tela, aparece em "Adicionar anúncios a esta campanha", com o mesmo formulário de anúncio (imagem ou vídeo).

**Posicionamento Explorar removido.** `instagram_explore` saiu das opções e é descartado de rascunhos antigos; a Meta nunca recebe `explore`.

## Modes

- `USE_MOCK_DATA=true`: publishing is simulated. IDs are `SIMULADO-...`, and
  `publish.requests` shows the exact calls that would be made (without the token).
- Real: needs `USE_MOCK_DATA=false` **and** `CAMPAIGNS_PUBLISH_ENABLED=true`, plus credentials.
  Otherwise publish returns 409 listing what is missing.

## Deploy

No new environment variable and no database migration. Drafts stay JSON in
`campaign_drafts.data`. Production (`api.instintodigital.com.br`) needs a redeploy
of this Node app on hPanel. The dashboard (`index.html`, `dash.instintodigital.com.br`)
needs a redeploy too, or the new form will not show; the API already accepts `adSets`
before the UI is updated. Publishing still requires the existing
`USE_MOCK_DATA=false` and `CAMPAIGNS_PUBLISH_ENABLED=true`. Do not turn objects ACTIVE
from this module.

## For future traffic-management agents

The endpoints are already the API an agent would use: create/edit drafts and request
approval. `publish` and `reject` check `req.user.role === 'admin'`. An agent token with
its own role (for example `agent`, restricted to one `clientId`) needs a change in
`middleware/adminAuth.js`, and it can never publish without a human.
